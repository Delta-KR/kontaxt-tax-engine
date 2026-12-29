import { Font } from '@react-pdf/renderer';
import path from 'node:path';
import fs from 'node:fs';

let registered = false;

export function ensureFontRegistered(): void {
  if (registered) return;
  // fontkit 의 woff2 해제가 Node 24 에서 실패해 압축하지 않은 ttf 를 쓴다.
  const fontPath = path.join(
    process.cwd(),
    'node_modules/pretendard/dist/public/variable/PretendardVariable.ttf',
  );

  if (!fs.existsSync(fontPath)) {
    throw new Error(
      `[font-config] Pretendard ttf not found at ${fontPath} ` +
        `(cwd=${process.cwd()}). npm install 을 먼저 실행한다.`,
    );
  }

  Font.register({
    family: 'Pretendard',
    src: fontPath,
  });
  registered = true;
}
