// สร้าง worker/script-source.js จาก apps-script/Code.gs เพื่อให้ Worker ส่งโค้ดล่าสุดไปอัปเดต Apps Script เองได้
// ทุกครั้งที่แก้ Code.gs ให้รัน: npm run script:build   (test/script-source.test.js ตรวจว่าไฟล์นี้ตรงกับ Code.gs เสมอ)
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

const root = new URL('../', import.meta.url);

export function buildScriptSource() {
  const source = readFileSync(new URL('apps-script/Code.gs', root), 'utf8');
  const adapter = Number(/var ADAPTER = (\d+);/.exec(source)[1]);
  const hash = createHash('sha256').update(source).digest('hex').slice(0, 16);
  return `// สร้างอัตโนมัติจาก apps-script/Code.gs ด้วย \`npm run script:build\` ห้ามแก้ด้วยมือ
export const SCRIPT_ADAPTER = ${adapter};
export const SCRIPT_HASH = '${hash}';
export const SCRIPT_SOURCE = ${JSON.stringify(source)};
`;
}

if (process.argv[1] && new URL(import.meta.url).pathname === process.argv[1]) {
  writeFileSync(new URL('worker/script-source.js', root), buildScriptSource());
  console.log('wrote worker/script-source.js');
}
