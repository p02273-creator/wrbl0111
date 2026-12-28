// ตรรกะของตัวสแกน (ตัวกันอ่านซ้ำ ลูปอ่าน ข้อความผิดพลาด) ทดสอบได้โดยไม่ต้องมีกล้อง ส่วนกล้องจริงดูที่ docs และการทดสอบในเบราว์เซอร์
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const load = () => {
  const window = { isSecureContext: true };
  new Function('window', 'navigator', 'document', readFileSync(new URL('../scanner.js', import.meta.url), 'utf8'))(window, {}, {});
  return window.WRBLScan;
};

test('the same barcode is not read again while it stays in front of the camera, but is after it leaves', () => {
  const { _makeGate } = load();
  let t = 0;
  const gate = _makeGate(1500, () => t);
  assert.equal(gate('8850006009999'), true);
  for (t = 100; t < 3000; t += 100) assert.equal(gate('8850006009999'), false, 'still in view at ' + t);
  t = 3000 + 1600; // เลื่อนออกไปเกิน 1.5 วินาที แล้วกลับมา
  assert.equal(gate('8850006009999'), true);
  t += 50;
  assert.equal(gate('1234567890128'), true);
  assert.equal(gate('8850006009999'), true);
});

test('the read loop passes new codes on, trims them, ignores blanks, keeps going after an error, and stops on request', async () => {
  const { _runLoop, _makeGate } = load();
  const timers = [];
  const setTimer = (fn) => { timers.push(fn); return timers.length; };
  const frames = [[' 111 ', ''], ['111'], [], 'boom', ['222', '111']];
  const seen = [], errors = [];
  let reads = 0;
  const loop = _runLoop({
    readCodes: async () => { const f = frames[reads++]; if (f === 'boom') throw new Error('detector failed'); return f || []; },
    onCode: (c) => seen.push(c), gate: _makeGate(1500, () => 0), onError: (e) => errors.push(e.message),
    setTimer, clearTimer: () => {}
  });
  for (let i = 0; i < 5; i++) await timers.shift()();
  assert.deepEqual(seen, ['111', '222', '111']);
  assert.deepEqual(errors, ['detector failed']);
  loop.stop();
  const before = reads;
  if (timers.length) await timers.shift()();
  assert.equal(reads, before);
});

test('camera problems are explained in Thai, and an insecure page gets a clear message', async () => {
  const { explain, start } = load();
  assert.match(explain({ name: 'NotAllowedError' }), /ไม่ได้รับอนุญาต/);
  assert.match(explain({ name: 'NotFoundError' }), /ไม่พบกล้อง/);
  assert.match(explain({ name: 'NotReadableError' }), /แอปอื่น/);
  assert.match(explain({ name: 'Weird', message: 'x' }), /เปิดกล้องไม่สำเร็จ: x/);
  await assert.rejects(() => start({}, () => {}), /https/);
});

test('the supported formats include the common shop barcodes', () => {
  const { FORMATS } = load();
  for (const f of ['ean_13', 'ean_8', 'upc_a', 'code_128']) assert.ok(FORMATS.includes(f), f);
});

test('the bottom menu holds any number of tabs in one row, and the camera is allowed only for this site', () => {
  const css = readFileSync(new URL('../style.css', import.meta.url), 'utf8');
  const nav = css.split('\n').find((l) => l.startsWith('nav {'));
  assert.match(nav, /grid-auto-flow: column/);
  assert.doesNotMatch(nav, /repeat\(4/);
  assert.match(readFileSync(new URL('../_headers', import.meta.url), 'utf8'), /Permissions-Policy: camera=\(self\)/);
});

test('the bundled decoder keeps its license, and only the camera page loads it', () => {
  assert.match(readFileSync(new URL('../vendor/LICENSE-zxing.txt', import.meta.url), 'utf8'), /Apache License/);
  assert.ok(readFileSync(new URL('../vendor/zxing-library.min.js', import.meta.url)).length > 100000);
  assert.match(readFileSync(new URL('../scanner.js', import.meta.url), 'utf8'), /vendor\/zxing-library\.min\.js/);
  assert.ok(!/zxing/i.test(readFileSync(new URL('../index.html', import.meta.url), 'utf8')), 'the decoder must be loaded on demand, not on every page');
});
