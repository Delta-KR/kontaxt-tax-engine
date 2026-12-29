// No 'server-only' import: scripts/parser-real-export-qa.ts runs the parser registry under
// tsx, outside Next, and that package throws there. node:worker_threads already keeps this
// module out of client bundles.
import { Worker } from 'node:worker_threads';

// Upbit PDF 텍스트 추출. pdf-parse 1.1.4 가 쓰던 pdf.js 1.10.100 과 같은 텍스트 조립을
// 그대로 쓰되, 두 가지를 바꿨다 (2026-10-29 보안 점검).
// 1) pdf-parse 래퍼는 항상 getMetadata() 를 돌린다. XMP 엔티티 해석이 제곱 시간이라
//    6 KB PDF 가 함수를 9초 붙잡았고 7 KB 면 몇 분이 된다. 거래 행에는 메타데이터가
//    필요 없어 읽지 않는다.
// 2) 스트림 해제·페이지 수에 상한이 없어 136 KB 파일이 442 MB 까지 메모리를 썼다.
//    그래서 별도 스레드에서 추출하고, 시간·메모리 예산을 넘으면 스레드를 끝낸다.
// 메인 스레드의 이벤트 루프는 비어 있으므로 같은 인스턴스의 다른 요청은 계속 처리된다.

export interface PdfTextLimits {
  maxPages: number;
  maxChars: number;
  timeoutMs: number;
  maxHeapMb: number;
  maxRssGrowthBytes: number;
  /** 한 인스턴스에서 동시에 도는 추출 스레드 수. 자리가 없으면 timeoutMs 동안 기다린다. */
  maxConcurrent: number;
}

// 정상 업비트 거래내역 PDF 는 원장 상한(1만 행) 기준 수백 쪽, 텍스트 수백 KB 다.
export const PDF_TEXT_LIMITS: PdfTextLimits = {
  maxPages: 1_500,
  maxChars: 8 * 1024 * 1024,
  timeoutMs: 20_000,
  maxHeapMb: 384,
  maxRssGrowthBytes: 768 * 1024 * 1024,
  maxConcurrent: 2,
};

export class PdfTextLimitError extends Error {
  constructor(
    readonly reason: 'timeout' | 'memory' | 'pages' | 'chars' | 'busy',
    readonly detail: { numPages?: number } = {},
  ) {
    super(`pdf text limit: ${reason}`);
    this.name = 'PdfTextLimitError';
  }
}

// 업비트·빗썸·코빗 공식 증명서 PDF 는 비밀번호가 걸려 있다. 손상된 파일과 구분해 안내한다.
export class PdfPasswordError extends Error {
  constructor() {
    super('pdf text extraction failed: password required');
    this.name = 'PdfPasswordError';
  }
}

// pdf-parse 의 render_page 와 페이지 결합(`${text}\n\n${pageText}`)을 그대로 옮겼다.
// 출력이 바뀌면 업비트 행 파서가 깨지므로 lib/parsers/__tests__/pdf-text.test.ts 가
// 실제 시나리오 PDF 로 pdf-parse 결과와 같은지 검사한다. next.config.mjs 의
// outputFileTracingIncludes 가 이 경로의 pdf.js 파일을 함수 번들에 넣는다.
// eval 스레드 코드는 전역 스크립트로 실행된다. pdf.js 는 전역 PDFJS 를 직접 쓰므로
// 같은 이름의 전역 바인딩을 만들지 않도록 전부 함수 안에 둔다.
const WORKER_SOURCE = `(function () {
const { parentPort, workerData } = require('node:worker_threads');
const pdfjsLib = require('pdf-parse/lib/pdf.js/v1.10.100/build/pdf.js');
pdfjsLib.disableWorker = true;
// Errors only: warnings such as 'Indexing all PDF objects' would print from this thread
// straight to the function log for every malformed upload.
pdfjsLib.verbosity = 0;
async function extract() {
  const doc = await pdfjsLib.getDocument(workerData.data);
  try {
    if (doc.numPages > workerData.maxPages) return { error: 'pages', numPages: doc.numPages };
    let text = '';
    for (let i = 1; i <= doc.numPages; i++) {
      let pageText = '';
      try {
        const page = await doc.getPage(i);
        const content = await page.getTextContent({ normalizeWhitespace: false, disableCombineTextItems: false });
        let lastY;
        for (const item of content.items) {
          if (lastY == item.transform[5] || !lastY) pageText += item.str;
          else pageText += '\\n' + item.str;
          lastY = item.transform[5];
        }
      } catch (e) {
        pageText = '';
      }
      text = text + '\\n\\n' + pageText;
      if (text.length > workerData.maxChars) return { error: 'chars' };
    }
    return { text };
  } finally {
    doc.destroy();
  }
}
extract().then(
  (result) => parentPort.postMessage(result),
  (e) => parentPort.postMessage(e && e.name === 'PasswordException' ? { error: 'password' } : { error: 'parse', message: String((e && e.message) || e).slice(0, 200) }),
);
})();
`;

// 한 인스턴스는 여러 요청을 함께 처리한다. 스레드마다 힙 maxHeapMb 와 힙 밖의 압축 해제
// 버퍼를 쓰므로 동시에 도는 스레드 수를 묶어 인스턴스 메모리를 넘지 않게 한다. 자리는
// 스레드가 실제로 끝난 뒤(exit)에 돌려준다. 기다리다 timeoutMs 가 지나면 'busy' 로 끝낸다.
let runningWorkers = 0;
const waitingForWorker: Array<{ maxConcurrent: number; start: () => void }> = [];

function releaseWorkerSlot(): void {
  runningWorkers--;
  const index = waitingForWorker.findIndex((waiter) => runningWorkers < waiter.maxConcurrent);
  if (index >= 0) waitingForWorker.splice(index, 1)[0].start();
}

function acquireWorkerSlot(limits: PdfTextLimits): Promise<void> {
  if (runningWorkers < limits.maxConcurrent) {
    runningWorkers++;
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    const waiter = {
      maxConcurrent: limits.maxConcurrent,
      start: () => {
        clearTimeout(timer);
        runningWorkers++;
        resolve();
      },
    };
    const timer = setTimeout(() => {
      const index = waitingForWorker.indexOf(waiter);
      if (index >= 0) waitingForWorker.splice(index, 1);
      reject(new PdfTextLimitError('busy'));
    }, limits.timeoutMs);
    waitingForWorker.push(waiter);
  });
}

export async function extractPdfText(data: Uint8Array, limits: PdfTextLimits = PDF_TEXT_LIMITS): Promise<string> {
  await acquireWorkerSlot(limits);
  let worker: Worker;
  try {
    // 호출자 버퍼는 그대로 두고 복사본을 스레드로 넘긴다.
    const copy = new Uint8Array(data);
    worker = new Worker(WORKER_SOURCE, {
      eval: true,
      workerData: { data: copy, maxPages: limits.maxPages, maxChars: limits.maxChars },
      transferList: [copy.buffer],
      resourceLimits: { maxOldGenerationSizeMb: limits.maxHeapMb, maxYoungGenerationSizeMb: 64 },
    });
  } catch (error) {
    releaseWorkerSlot();
    throw error;
  }
  worker.once('exit', releaseWorkerSlot);
  return awaitWorker(worker, limits);
}

function awaitWorker(worker: Worker, limits: PdfTextLimits): Promise<string> {
  const baselineRss = process.memoryUsage().rss;

  return new Promise<string>((resolve, reject) => {
    let settled = false;
    const finish = (outcome: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      clearInterval(memoryWatch);
      void worker.terminate();
      outcome();
    };
    const deadline = setTimeout(() => finish(() => reject(new PdfTextLimitError('timeout'))), limits.timeoutMs);
    const memoryWatch = setInterval(() => {
      if (process.memoryUsage().rss - baselineRss > limits.maxRssGrowthBytes) {
        finish(() => reject(new PdfTextLimitError('memory')));
      }
    }, 100);
    worker.once('message', (message: { text?: string; error?: string; numPages?: number; message?: string }) => {
      finish(() => {
        if (typeof message.text === 'string') resolve(message.text);
        else if (message.error === 'pages') reject(new PdfTextLimitError('pages', { numPages: message.numPages }));
        else if (message.error === 'chars') reject(new PdfTextLimitError('chars'));
        else if (message.error === 'password') reject(new PdfPasswordError());
        else reject(new Error(`pdf text extraction failed: ${message.message ?? 'unknown'}`));
      });
    });
    // Keep the error listener for the worker's whole life: an 'error' that arrives after the
    // promise settled (for example while terminate() runs) would otherwise be uncaught.
    worker.on('error', (error) => {
      finish(() => reject((error as { code?: string }).code === 'ERR_WORKER_OUT_OF_MEMORY' ? new PdfTextLimitError('memory') : error));
    });
    worker.on('messageerror', () => finish(() => reject(new Error('pdf text worker sent an unreadable message'))));
    worker.once('exit', (code) => finish(() => reject(new Error(`pdf text worker exited (${code})`))));
  });
}
