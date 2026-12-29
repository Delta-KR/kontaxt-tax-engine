import { deflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { extractPdfText, PDF_TEXT_LIMITS, PdfPasswordError, PdfTextLimitError } from '../pdf-text.server';

// Minimal PDF writer for hostile fixtures: correct xref offsets, Helvetica text.
function buildPdf({ pages, metadata, sharedPages = 0 }: { pages: Buffer[]; metadata?: Buffer; sharedPages?: number }): Buffer {
  const objects: Buffer[] = [];
  const add = (body: Buffer | string) => objects.push(typeof body === 'string' ? Buffer.from(body, 'latin1') : body) && objects.length;
  const stream = (dict: string, data: Buffer) =>
    Buffer.concat([Buffer.from(`<< ${dict} /Length ${data.length} >>\nstream\n`, 'latin1'), data, Buffer.from('\nendstream', 'latin1')]);
  const catalog = add('');
  const pagesId = add('');
  const font = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  const page = (contentId: number) =>
    add(`<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 612 792] /Contents ${contentId} 0 R /Resources << /Font << /F1 ${font} 0 R >> >> >>`);
  // sharedPages > 0: every page points at the first content stream (CPU amplification).
  const shared = sharedPages > 0 ? add(stream('/Filter /FlateDecode', deflateSync(pages[0]))) : 0;
  const kids = shared
    ? Array.from({ length: sharedPages }, () => page(shared))
    : pages.map((content) => page(add(stream('/Filter /FlateDecode', deflateSync(content)))));
  const metadataId = metadata ? add(stream('/Type /Metadata /Subtype /XML /Filter /FlateDecode', deflateSync(metadata))) : 0;
  objects[catalog - 1] = Buffer.from(`<< /Type /Catalog /Pages ${pagesId} 0 R${metadataId ? ` /Metadata ${metadataId} 0 R` : ''} >>`, 'latin1');
  objects[pagesId - 1] = Buffer.from(`<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] /Count ${kids.length} >>`, 'latin1');
  const chunks: Buffer[] = [Buffer.from('%PDF-1.4\n', 'latin1')];
  const offsets: number[] = [];
  let length = chunks[0].length;
  objects.forEach((body, i) => {
    offsets.push(length);
    const chunk = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`, 'latin1'), body, Buffer.from('\nendobj\n', 'latin1')]);
    chunks.push(chunk);
    length += chunk.length;
  });
  const xref = [`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`, ...offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`)].join('');
  chunks.push(Buffer.from(`${xref}trailer\n<< /Size ${objects.length + 1} /Root ${catalog} 0 R >>\nstartxref\n${length}\n%%EOF\n`, 'latin1'));
  return Buffer.concat(chunks);
}
const textPage = (line: string) => Buffer.from(`BT /F1 12 Tf 72 720 Td (${line}) Tj ET`, 'latin1');

describe('extractPdfText', () => {
  it('joins pages the way pdf-parse did', async () => {
    const data = buildPdf({ pages: [textPage('first page'), textPage('second page')] });
    expect(await extractPdfText(data)).toBe('\n\nfirst page\n\nsecond page');
  });

  // ~160k entities in XMP metadata held pdf-parse for 9 s
  // (quadratic _resolveEntities). Metadata is no longer read.
  it('ignores an XMP entity bomb in the document metadata', async () => {
    const xmp = Buffer.from(`<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description>${'&'.repeat(400_000)}</rdf:Description></rdf:RDF></x:xmpmeta>`, 'latin1');
    const started = performance.now();
    const text = await extractPdfText(buildPdf({ pages: [textPage('ledger')], metadata: xmp }));
    expect(text).toContain('ledger');
    expect(performance.now() - started).toBeLessThan(5_000);
  }, 20_000);

  it('keeps a decompression bomb inside the worker and inside the deadline', async () => {
    // ~192 MB of operators compressed to a few hundred KB.
    const bomb = Buffer.concat([Buffer.from('BT /F1 12 Tf 72 720 Td (x) Tj ET\n', 'latin1'), Buffer.alloc(192 * 1024 * 1024, 0x20)]);
    const data = buildPdf({ pages: [bomb] });
    expect(data.length).toBeLessThan(1024 * 1024);
    const started = performance.now();
    const outcome = await extractPdfText(data, { ...PDF_TEXT_LIMITS, maxHeapMb: 96, maxRssGrowthBytes: 320 * 1024 * 1024, timeoutMs: 10_000 })
      .then((text) => text, (error: unknown) => error);
    if (outcome instanceof Error) expect(outcome).toBeInstanceOf(PdfTextLimitError);
    else expect(outcome).toContain('x');
    expect(performance.now() - started).toBeLessThan(11_000);
  }, 30_000);

  // one 32 MB stream shared by 50 pages was re-inflated per page (11 s).
  it('stops CPU amplification across pages at the wall-clock deadline', async () => {
    const heavy = Buffer.concat([Buffer.from('BT /F1 12 Tf 72 720 Td (x) Tj ET\n', 'latin1'), Buffer.alloc(64 * 1024 * 1024, 0x20)]);
    const data = buildPdf({ pages: [heavy], sharedPages: 200 });
    const started = performance.now();
    const outcome = await extractPdfText(data, { ...PDF_TEXT_LIMITS, timeoutMs: 1_500 }).catch((error: unknown) => error);
    expect(outcome).toMatchObject({ reason: 'timeout' });
    expect(performance.now() - started).toBeLessThan(3_000);
  }, 30_000);

  it('rejects documents over the page cap before reading any page', async () => {
    const data = buildPdf({ pages: [textPage('a'), textPage('b'), textPage('c')] });
    const outcome = await extractPdfText(data, { ...PDF_TEXT_LIMITS, maxPages: 2 }).catch((error: unknown) => error);
    expect(outcome).toBeInstanceOf(PdfTextLimitError);
    expect(outcome).toMatchObject({ reason: 'pages', detail: { numPages: 3 } });
  });

  it('enforces the wall-clock deadline and keeps the main thread free', async () => {
    const data = buildPdf({ pages: [textPage('slow')] });
    const outcome = await extractPdfText(data, { ...PDF_TEXT_LIMITS, timeoutMs: 1 }).catch((error: unknown) => error);
    expect(outcome).toMatchObject({ reason: 'timeout' });
  });

  it('turns unreadable input into an error, not a hang', async () => {
    await expect(extractPdfText(Buffer.from('not a pdf'))).rejects.toThrow();
  });

  // Same heavy shared-stream document as the CPU amplification case: it keeps a worker
  // busy until its deadline.
  const slowPdf = () =>
    buildPdf({ pages: [Buffer.concat([Buffer.from('BT /F1 12 Tf 72 720 Td (x) Tj ET\n', 'latin1'), Buffer.alloc(64 * 1024 * 1024, 0x20)])], sharedPages: 200 });

  it('fails a caller with busy when no worker slot frees up in time', async () => {
    const limits = { ...PDF_TEXT_LIMITS, maxConcurrent: 1, timeoutMs: 1_500 };
    const running = extractPdfText(slowPdf(), limits).catch((error: unknown) => error);
    const waiting = extractPdfText(buildPdf({ pages: [textPage('queued')] }), { ...limits, timeoutMs: 300 }).catch((error: unknown) => error);
    expect(await waiting).toMatchObject({ reason: 'busy' });
    expect(await running).toMatchObject({ reason: 'timeout' });
  }, 30_000);

  it('starts a waiting caller once the running worker has exited', async () => {
    const limits = { ...PDF_TEXT_LIMITS, maxConcurrent: 1 };
    const [first, second] = await Promise.all([
      extractPdfText(buildPdf({ pages: [textPage('first')] }), limits),
      extractPdfText(buildPdf({ pages: [textPage('second')] }), limits),
    ]);
    expect(first).toBe('\n\nfirst');
    expect(second).toBe('\n\nsecond');
  });
});

describe('extractPdfText password protection', () => {
  // One blank page encrypted with pypdf (RC4-128, synthetic user password).
  const LOCKED_PDF = 'JVBERi0xLjMKJeLjz9MKMSAwIG9iago8PAovUHJvZHVjZXIgPGY1M2E3Y2M4NWI+Cj4+CmVuZG9iagoyIDAgb2JqCjw8Ci9UeXBlIC9QYWdlcwovQ291bnQgMQovS2lkcyBbIDQgMCBSIF0KPj4KZW5kb2JqCjMgMCBvYmoKPDwKL1R5cGUgL0NhdGFsb2cKL1BhZ2VzIDIgMCBSCj4+CmVuZG9iago0IDAgb2JqCjw8Ci9UeXBlIC9QYWdlCi9SZXNvdXJjZXMgPDwKPj4KL01lZGlhQm94IFsgMC4wIDAuMCAyMDAgMjAwIF0KL1BhcmVudCAyIDAgUgo+PgplbmRvYmoKNSAwIG9iago8PAovViAyCi9SIDMKL0xlbmd0aCAxMjgKL1AgNDI5NDk2NzI5MgovRmlsdGVyIC9TdGFuZGFyZAovTyA8NmUzZThjNjdmZTY2NjlkYjc4OWM3ZWFkZDViMzgzMzg0NDhiNWNkZmVhNmFiNDcxOTI4NDI1ODJlYjI5ZTNmNT4KL1UgPGIyNWNjMGFiZjFmNDZjMWM3NzE0Mzc0NmVkNzg1M2I4MjhiZjRlNWU0ZTc1OGE0MTY0MDA0ZTU2ZmZmYTAxMDg+Cj4+CmVuZG9iagp4cmVmCjAgNgowMDAwMDAwMDAwIDY1NTM1IGYgCjAwMDAwMDAwMTUgMDAwMDAgbiAKMDAwMDAwMDA1OSAwMDAwMCBuIAowMDAwMDAwMTE4IDAwMDAwIG4gCjAwMDAwMDAxNjcgMDAwMDAgbiAKMDAwMDAwMDI2MSAwMDAwMCBuIAp0cmFpbGVyCjw8Ci9TaXplIDYKL1Jvb3QgMyAwIFIKL0luZm8gMSAwIFIKL0lEIFsgPDM1Mzk2MzMyMzA2MjYyNjE2NTYzMzgzMjY1MzE2MjM1NjMzNjMzNjM2MTYyNjU2NjM1NjE2NjYxNjU2NjMxMzE+IDwzNTM5NjMzMjMwNjI2MjYxNjU2MzM4MzI2NTMxNjIzNTYzMzYzMzYzNjE2MjY1NjYzNTYxNjY2MTY1NjYzMTMxPiBdCi9FbmNyeXB0IDUgMCBSCj4+CnN0YXJ0eHJlZgo0NzYKJSVFT0YK';

  it('reports a locked PDF apart from a damaged one', async () => {
    await expect(extractPdfText(Buffer.from(LOCKED_PDF, 'base64'))).rejects.toBeInstanceOf(PdfPasswordError);
    await expect(extractPdfText(Buffer.from('not a pdf'))).rejects.not.toBeInstanceOf(PdfPasswordError);
  });
});
