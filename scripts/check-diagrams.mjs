// ตรวจว่าแผนภาพ Mermaid ใน docs/ เขียนถูก ถ้าผิดบน GitHub จะขึ้นเป็นกล่องแดง
// ใช้: npm i --no-save mermaid@11 jsdom@26 && npm run docs:check
import { readFileSync, readdirSync } from 'node:fs';

let JSDOM;
try {
  ({ JSDOM } = await import('jsdom'));
} catch {
  console.error('ต้องติดตั้งก่อน: npm i --no-save mermaid@11 jsdom@26');
  process.exit(2);
}

// Mermaid ต้องการเบราว์เซอร์จำลองก่อนโหลด จึงสร้างก่อนแล้วค่อย import
const dom = new JSDOM('<!doctype html><html><body></body></html>', { pretendToBeVisual: true });
for (const key of ['window', 'document', 'navigator']) {
  try { globalThis[key] = dom.window[key]; } catch { Object.defineProperty(globalThis, key, { value: dom.window[key], configurable: true }); }
}
for (const key of ['DOMParser', 'Element', 'HTMLElement', 'SVGElement', 'Node']) globalThis[key] = dom.window[key];

let mermaid;
try {
  ({ default: mermaid } = await import('mermaid'));
} catch {
  console.error('ต้องติดตั้งก่อน: npm i --no-save mermaid@11 jsdom@26');
  process.exit(2);
}
mermaid.initialize({ startOnLoad: false });

const dir = new URL('../docs/', import.meta.url);
let bad = 0, total = 0;
for (const name of readdirSync(dir).filter((f) => f.endsWith('.md'))) {
  const blocks = [...readFileSync(new URL(name, dir), 'utf8').matchAll(/```mermaid\n([\s\S]*?)```/g)].map((m) => m[1]);
  for (const [i, source] of blocks.entries()) {
    total++;
    try { await mermaid.parse(source); } catch (err) {
      bad++;
      console.error(`FAIL docs/${name} diagram ${i + 1} (${source.split('\n')[0]})\n  ${String(err.message || err).split('\n').slice(0, 3).join('\n  ')}`);
    }
  }
}
console.log(`${total - bad}/${total} diagrams valid`);
process.exit(bad ? 1 : 0);
