// วาดแผนภาพ Mermaid ใน docs/*.md เป็นรูป PNG (docs/img) แล้วใส่รูปไว้เหนือโค้ดแผนภาพในเอกสาร
// เหตุผล: เว็บ GitHub วาด Mermaid ให้เอง แต่แอป GitHub บนมือถือแสดงเป็นโค้ดดิบ รูป PNG แสดงได้ทุกที่
//
// ใช้: npm run docs:images   (ต้องมี Chromium และแพ็กเกจ playwright กับ mermaid ติดตั้งด้วย npm i --no-save playwright@1 mermaid@11)
// เขียนแผนภาพใหม่: ใส่บรรทัดแรกในบล็อก  %% name: ชื่อ-สั้น-ๆ  แล้วรันคำสั่งนี้ มันสร้างรูป ห่อบล็อกด้วย <details> และอัปเดต docs/img/manifest.json
// test/docs.test.js ตรวจว่าแผนภาพทุกอันมีรูปที่ตรงกับโค้ดปัจจุบัน (เทียบค่าแฮช) ถ้าแก้แผนภาพแล้วลืมรันคำสั่งนี้ test จะไม่ผ่าน
import { readFileSync, writeFileSync, readdirSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const docsDir = new URL('../docs/', import.meta.url);
const imgDir = new URL('img/', docsDir);

export const normalize = (source) => source.replace(/\s+$/g, '').replace(/^\n+/, '');
export const hashOf = (source) => createHash('sha256').update(normalize(source)).digest('hex').slice(0, 16);
export const nameOf = (source) => (/^%%\s*name:\s*([a-z0-9-]+)\s*$/m.exec(source) || [])[1];

const WRAPPED = /<!-- diagram:[\w-]+ -->\n!\[[^\]]*\]\([^)]*\)\n\n<details>[^\n]*\n\n(```mermaid\n[\s\S]*?```)\n\n<\/details>\n<!-- \/diagram -->/g;

/** คืนข้อความที่ถอดตัวห่อรูปออก เหลือบล็อก mermaid เปล่า ๆ */
export const unwrap = (text) => text.replace(WRAPPED, '$1');

export const wrap = (name, source, file) =>
  `<!-- diagram:${name} -->\n![${name.replace(/-/g, ' ')}](img/${file}-${name}.png)\n\n<details><summary>Diagram source (Mermaid; GitHub's website also draws it)</summary>\n\n\`\`\`mermaid\n${normalize(source)}\n\`\`\`\n\n</details>\n<!-- /diagram -->`;

export const blocksOf = (text) => [...unwrap(text).matchAll(/```mermaid\n([\s\S]*?)```/g)].map((m) => m[1]);

async function loadDeps() {
  const require = createRequire(import.meta.url);
  const find = (name, envVar) => {
    const candidates = [process.env[envVar], name].filter(Boolean);
    for (const c of candidates) { try { return require.resolve(c); } catch { /* ลองตัวถัดไป */ } }
    return null;
  };
  const pw = find('playwright', 'PLAYWRIGHT_MODULE') || find('playwright-core', 'PLAYWRIGHT_MODULE');
  const mm = find('mermaid/dist/mermaid.min.js', 'MERMAID_DIST');
  if (!pw || !mm) {
    console.error('ต้องมี playwright และ mermaid ก่อน เช่น: npm i --no-save playwright@1 mermaid@11 (หรือกำหนด PLAYWRIGHT_MODULE และ MERMAID_DIST)');
    process.exit(2);
  }
  return { chromium: require(pw).chromium, mermaidPath: mm };
}

async function main() {
  const { chromium, mermaidPath } = await loadDeps();
  mkdirSync(imgDir, { recursive: true });
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  const page = await browser.newPage({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2 });
  await page.setContent('<!doctype html><html><body style="margin:0;background:#fff"><div id="stage" style="display:inline-block;padding:24px;background:#fff"></div></body></html>');
  await page.addScriptTag({ path: mermaidPath });
  await page.evaluate(() => window.mermaid.initialize({
    startOnLoad: false, theme: 'default', securityLevel: 'strict',
    themeVariables: { fontFamily: '"DejaVu Sans", Loma, Garuda, Umpush, sans-serif', fontSize: '16px' },
    flowchart: { htmlLabels: true, useMaxWidth: false, nodeSpacing: 40, rankSpacing: 50 }, sequence: { useMaxWidth: false }, er: { useMaxWidth: false }, state: { useMaxWidth: false }
  }));

  const manifest = {};
  const wanted = new Set();
  for (const file of readdirSync(docsDir).filter((f) => f.endsWith('.md')).sort()) {
    const path = new URL(file, docsDir);
    const base = file.replace(/\.md$/, '');
    let text = unwrap(readFileSync(path, 'utf8'));
    const blocks = blocksOf(text);
    let index = 0;
    for (const source of blocks) {
      const name = nameOf(source);
      if (!name) throw new Error(`docs/${file}: a diagram has no "%% name: ..." line (first line of the block), diagram ${++index}`);
      index++;
      const png = `${base}-${name}.png`;
      if (wanted.has(png)) throw new Error(`docs/${file}: duplicate diagram name "${name}"`);
      wanted.add(png);
      const svg = await page.evaluate(async ([id, src]) => {
        const out = await window.mermaid.render(id, src);
        document.getElementById('stage').innerHTML = out.svg;
        return true;
      }, [`d${base}${index}`.replace(/[^\w]/g, ''), normalize(source)]);
      if (!svg) throw new Error('render failed');
      await page.evaluate(() => document.fonts.ready);
      await page.locator('#stage').screenshot({ path: new URL(png, imgDir).pathname, type: 'png' });
      manifest[`${base}/${name}`] = hashOf(source);
      console.log(`drew docs/img/${png}`);
      text = text.replace('```mermaid\n' + source + '```', () => wrap(name, source, base));
    }
    writeFileSync(path, text);
  }
  await browser.close();
  for (const f of readdirSync(imgDir)) if (f.endsWith('.png') && !wanted.has(f)) { rmSync(new URL(f, imgDir)); console.log('removed unused ' + f); }
  writeFileSync(new URL('manifest.json', imgDir), JSON.stringify(manifest, null, 2) + '\n');
  console.log(`${Object.keys(manifest).length} diagrams drawn`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
export { existsSync };
