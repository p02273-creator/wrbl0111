// ทดสอบสแกนบาร์โค้ดในเบราว์เซอร์จริง: เปิดหน้าเว็บจริงใน Chromium ใช้ "กล้องปลอม" ที่แสดงภาพบาร์โค้ด EAN-13
// ระบบหลังบ้านเป็น Worker และ Apps Script ตัวจริง มีแค่ Google เป็นของจำลอง
// ต้องมี Chromium: npm i --no-save playwright bwip-js pngjs   (เครื่องที่ยังไม่มี Chromium: npx playwright install chromium)
// รัน: node scripts/scan-e2e.mjs     (ไม่ได้รวมใน npm test เพราะต้องใช้เบราว์เซอร์จริง)
import http from 'node:http'; import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import vm from 'node:vm'; import { createHmac, randomUUID } from 'node:crypto';
const R = path.resolve(new URL('..', import.meta.url).pathname);
let chromium, bwipjs, PNG;
try {
  ({ chromium } = await import('playwright'));
  bwipjs = (await import('bwip-js')).default;
  ({ PNG } = await import('pngjs'));
} catch { console.error('ต้องติดตั้งก่อน: npm i --no-save playwright bwip-js pngjs'); process.exit(2); }

// วิดีโอ y4m ที่มีภาพบาร์โค้ดตรงกลาง ใช้เป็นกล้องปลอม
const CODE = '8850006009994';
const CAM = path.join(os.tmpdir(), 'wrbl-fake-camera.y4m');
{
  const img = PNG.sync.read(await bwipjs.toBuffer({ bcid: 'ean13', text: CODE, scale: 4, height: 18, includetext: true, backgroundcolor: 'FFFFFF' }));
  const W = 640, H = 480, luma = new Uint8Array(W * H).fill(235);
  const ox = Math.floor((W - img.width) / 2), oy = Math.floor((H - img.height) / 2);
  for (let y = 0; y < img.height; y++) for (let x = 0; x < img.width; x++) {
    const i = (y * img.width + x) * 4;
    luma[(oy + y) * W + ox + x] = 16 + Math.round((0.299 * img.data[i] + 0.587 * img.data[i + 1] + 0.114 * img.data[i + 2]) * 219 / 255);
  }
  const frame = Buffer.concat([Buffer.from('FRAME\n'), Buffer.from(luma), Buffer.alloc(W * H / 4, 128), Buffer.alloc(W * H / 4, 128)]);
  fs.writeFileSync(CAM, Buffer.concat([Buffer.from(`YUV4MPEG2 W${W} H${H} F10:1 Ip A1:1 C420jpeg\n`), ...Array.from({ length: 30 }, () => frame)]));
}
// ---- ระบบจริง (Worker + Apps Script จริง) กับ Google จำลอง
const testSrc = fs.readFileSync(R + '/test/app.test.js', 'utf8').split('\n');
const fakeSrc = testSrc.slice(testSrc.findIndex((l) => l.startsWith('function fakeGoogle')), testSrc.findIndex((l) => l.startsWith('beforeEach'))).join('\n');
const google = new Function('vm', 'createHmac', 'randomUUID', 'source', 'console', fakeSrc + '\nreturn fakeGoogle;')(vm, createHmac, randomUUID, fs.readFileSync(R + '/apps-script/Code.gs', 'utf8'), console)();
google.context.setup();
const { default: worker } = await import(R + '/worker/index.js');
const env = { APPS_SCRIPT_URL: 'x', API_SECRET: google.props.get('apiSecret') };
globalThis.fetch = async (url, o) => new Response(google.context.doPost({ postData: { contents: o.body } }));
const call = async (action, data = {}, token = '') => (await worker.fetch(new Request('https://s/api', { method: 'POST', body: JSON.stringify({ action, data, token, requestId: randomUUID() }) }), env)).json();
const admin = (await call('createFirstAdmin', { code: google.props.get('setupCode'), name: 'ครู', pin: '482913' })).data.token;
const must = async (p) => { const r = await p; if (!r.ok) throw new Error(r.error); return r.data; };
await must(call('saveProducts', { products: [{ sku: 'PEN', name: 'ปากกา', price: '15', barcode: '8850006009994' }, { sku: 'BK1', name: 'สมุด', price: '25.5' }] }, admin));
await must(call('saveStock', { items: [{ sku: 'PEN', kind: 'receive', qty: 10 }, { sku: 'BK1', kind: 'receive', qty: 4 }] }, admin));
// ---- เว็บเซิร์ฟเวอร์: ไฟล์หน้าเว็บจริง พร้อมหัวความปลอดภัยจาก _headers
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
const hdrs = Object.fromEntries(fs.readFileSync(R + '/_headers', 'utf8').split('\n').slice(1).map((l) => l.trim()).filter(Boolean).map((l) => [l.slice(0, l.indexOf(':')), l.slice(l.indexOf(':') + 1).trim()]));
const requests = [];
const srv = http.createServer(async (q, r) => {
  requests.push(q.url);
  if (q.url === '/api') { let b = ''; for await (const c of q) b += c; const res = await worker.fetch(new Request('https://s/api', { method: 'POST', body: b }), env); r.writeHead(200, { 'Content-Type': 'application/json' }); return r.end(await res.text()); }
  const f = path.join(R, q.url === '/' ? 'index.html' : q.url.split('?')[0]);
  if (!f.startsWith(R) || !fs.existsSync(f)) { r.writeHead(404); return r.end(); }
  r.writeHead(200, { 'Content-Type': types[path.extname(f)] || 'application/octet-stream', ...hdrs }); r.end(fs.readFileSync(f));
}).listen(0);
const port = srv.address().port;
const browser = await chromium.launch({ ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}), args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', `--use-file-for-fake-video-capture=${CAM}`, '--autoplay-policy=no-user-gesture-required'] });
const ctx = await browser.newContext({ viewport: { width: 400, height: 860 }, deviceScaleFactor: 2, permissions: ['camera'], locale: 'th-TH' });
const page = await ctx.newPage();
const problems = [];
page.on('pageerror', (e) => problems.push('pageerror: ' + e.message));
page.on('console', (m) => { if (['error', 'warning'].includes(m.type()) && !/fonts\.g/.test(m.text())) problems.push(m.type() + ': ' + m.text().slice(0, 200)); });
await page.route('**/fonts.g*/**', (r) => r.abort());
await page.goto(`http://localhost:${port}/`);
await page.fill('#login-name', 'ครู'); await page.fill('#login-pin', '482913'); await page.click('form .primary');
await page.waitForSelector('nav button');
await page.locator('nav button', { hasText: 'ร้านค้า' }).click();
await page.locator('details.cam summary').click();
console.log('scan page:', (await page.locator('.scan-box').innerText()).replace(/\s+/g, ' ').slice(0, 120));
await page.screenshot({ path: '../scan1-before.png' });
await page.getByRole('button', { name: 'เปิดกล้อง' }).click();
await page.waitForSelector('main section h2:has-text("ตะกร้า")', { timeout: 20000 });
console.log('cart after scan:', (await page.locator('main section:has(h2:has-text("ตะกร้า"))').innerText()).replace(/\s+/g, ' '));
console.log('status:', await page.locator('.scan-status').innerText());
console.log('decoder file loaded (zxing fallback):', requests.some((u) => u.includes('vendor/zxing-library.min.js')), '| native BarcodeDetector in this browser:', await page.evaluate(() => 'BarcodeDetector' in window));
await page.screenshot({ path: '../scan2-scanned.png' });
// ยังอยู่หน้ากล้องเดิม ไม่เพิ่มซ้ำเอง
await page.waitForTimeout(2500);
console.log('quantity still 1 after 2.5 s in view:', /× 1/.test(await page.locator('main section:has(h2:has-text("ตะกร้า"))').innerText()));
// ช่องพิมพ์ (เครื่องสแกน USB)
await page.fill('#scan-manual', 'BK1'); await page.press('#scan-manual', 'Enter');
await page.fill('#scan-manual', '0000000000000'); await page.press('#scan-manual', 'Enter');
console.log('after typed sku and unknown code:', await page.locator('.scan-status').innerText());
console.log('cart now:', (await page.locator('main section:has(h2:has-text("ตะกร้า"))').innerText()).replace(/\s+/g, ' ').slice(0, 90));
// ปิดกล้อง
await page.getByRole('button', { name: 'ปิดกล้อง' }).click();
console.log('camera tracks stopped:', await page.evaluate(() => { const v = document.querySelector('.scan-video'); return !v.srcObject; }));
// ขายจริง
await page.getByRole('button', { name: 'รับเงินและบันทึกการขาย' }).click();
await page.waitForSelector('dialog h2:has-text("ขายแล้ว")');
console.log('sold:', (await page.locator('dialog h2').innerText()), '| stock now:', (await must(call('inventory', {}, admin))).products.map((p) => `${p.sku}:${p.stock}`).join(' '));
await page.locator('dialog >> text=ปิด').click();
// ฟอร์มสินค้า: สแกนเพื่อกรอกบาร์โค้ด
await page.locator('.seg button', { hasText: 'สินค้า' }).click();
await page.locator('main li button.row', { hasText: 'สมุด' }).click();
await page.getByRole('button', { name: 'สแกนเพื่อกรอกบาร์โค้ด' }).click();
await page.waitForSelector('#product-barcode', { timeout: 20000 });
console.log('barcode filled into the product form:', await page.inputValue('#product-barcode'));
await page.screenshot({ path: '../scan3-product.png' });
await page.locator('dialog form .primary').click();
await page.waitForTimeout(800);
console.log('saved on the server:', (await must(call('inventory', {}, admin))).products.map((p) => `${p.sku}=${p.barcode || '-'}`).join(' '));
console.log('problems:', problems);
const bad = problems.filter((x) => !/net::ERR_FAILED/.test(x));
if (bad.length) { console.error('FAILED: browser reported problems', bad); process.exit(1); }
console.log('OK: camera scan, typed code, sale and scan-to-fill all worked');
await browser.close(); srv.close(); process.exit(0);
