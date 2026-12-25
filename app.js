// ทดสอบ Worker คู่กับ Code.gs ตัวจริง โดยจำลองเฉพาะบริการของ Google
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHmac, randomUUID } from 'node:crypto';
import vm from 'node:vm';
import worker from '../worker/index.js';

const source = readFileSync(new URL('../apps-script/Code.gs', import.meta.url), 'utf8');
const env = { APPS_SCRIPT_URL: 'https://script.example/exec' };
let google, beforeCommit;

function fakeGoogle() {
  const props = new Map(), cache = new Map(), sheets = new Map();
  const sheet = () => {
    const cells = [];
    const range = (row, col, n = 1, width = 1) => ({
      getValues: () => Array.from({ length: n }, (_, i) => Array.from({ length: width }, (_, j) => cells[row - 1 + i]?.[col - 1 + j] ?? '')),
      setValues(values) { values.forEach((r, i) => r.forEach((v, j) => { (cells[row - 1 + i] ||= [])[col - 1 + j] = v; })); return this; },
      setNumberFormat() { return this; }, setNumberFormats() { return this; }, setFontWeight() { return this; }, setFormula() { return this; }
    });
    return { cells, getRange: (a, ...rest) => (typeof a === 'string' ? range(1, 1) : range(a, ...rest)), getLastRow: () => cells.length,
      getMaxRows: () => 1000, insertRowsAfter() {}, setFrozenRows() {} };
  };
  const book = {
    getId: () => 'book', setSpreadsheetTimeZone() {}, getSheetByName: (name) => sheets.get(name) || null,
    insertSheet: (name) => sheets.set(name, sheet()).get(name)
  };
  const context = vm.createContext({
    console: { log() {}, error: console.error },
    SpreadsheetApp: { getActiveSpreadsheet: () => book, openById: () => book, flush() {} },
    PropertiesService: { getScriptProperties: () => ({
      getProperty: (k) => props.get(k) ?? null, setProperty: (k, v) => props.set(k, String(v)),
      deleteProperty: (k) => props.delete(k), getProperties: () => Object.fromEntries(props) }) },
    CacheService: { getScriptCache: () => ({ get: (k) => cache.get(k) ?? null, put: (k, v) => cache.set(k, v), remove: (k) => cache.delete(k) }) },
    LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock() {} }) },
    ContentService: { MimeType: {}, createTextOutput: (s) => ({ setMimeType: () => s }) },
    Utilities: { getUuid: randomUUID, formatDate: (d) => d.toISOString().slice(0, 10),
      computeHmacSha256Signature: (v, k) => createHmac('sha256', k).update(v).digest(), base64Encode: (b) => Buffer.from(b).toString('base64') }
  });
  vm.runInContext(source, context);
  return { context, props, sheets, rows: (name) => sheets.get(name).cells.slice(1) };
}

beforeEach(() => {
  google = fakeGoogle();
  google.context.setup();
  env.API_SECRET = google.props.get('apiSecret');
  beforeCommit = null;
  globalThis.fetch = async (url, options) => {
    const body = JSON.parse(options.body);
    if (body.op === 'commit' && body.ops.some((o) => o.sheet === 'txns') && beforeCommit) {
      const hook = beforeCommit;
      beforeCommit = null;
      await hook();
    }
    return new Response(google.context.doPost({ postData: { contents: options.body } }));
  };
});

async function api(action, data = {}, token = '', requestId = randomUUID(), ip = '203.0.113.1') {
  const request = new Request('https://site.example/api', { method: 'POST', headers: { 'CF-Connecting-IP': ip }, body: JSON.stringify({ action, data, token, requestId }) });
  return (await worker.fetch(request, env)).json();
}
async function ok(...args) {
  const res = await api(...args);
  assert.equal(res.ok, true, res.error);
  return res.data;
}
async function start() {
  const admin = (await ok('createFirstAdmin', { code: google.props.get('setupCode'), name: 'ครู', pin: '482913' })).token;
  await ok('saveUser', { name: 'เจ้าหน้าที่', pin: '739104', role: 'staff' }, admin);
  const staff = (await ok('login', { name: 'เจ้าหน้าที่', pin: '739104' })).token;
  await ok('addMembers', { members: [{ name: 'สมมติ หนึ่ง', room: 'ป.5/1' }] }, admin);
  const txn = (type, amount, token = staff, id) => api('addTxn', { type, amount, memberId: 'M001' }, token, id);
  return { admin, staff, txn };
}

test('balances, receipt numbers and void by reversing entry', async () => {
  const { admin, txn } = await start();
  const first = (await txn('deposit', '100.10')).data;
  const second = (await txn('withdraw', '0.20')).data;
  assert.equal(Number(second.no.slice(-4)), Number(first.no.slice(-4)) + 1);
  assert.equal(second.savingsAfter, 9990);
  await ok('voidTxn', { no: second.no, reason: 'ผิด' }, admin);
  const state = await ok('load', {}, admin);
  assert.equal(state.cash, 10010);
  assert.equal(state.members[0].savings, 10010);
  assert.equal(google.rows('รายการเงิน').length, 3);
  assert.equal((await api('voidTxn', { no: second.no, reason: 'ซ้ำ' }, admin)).ok, false);
});

test('over-withdrawal and over-refund are blocked', async () => {
  const { txn } = await start();
  await txn('deposit', '50');
  assert.equal((await txn('withdraw', '50.01')).ok, false);
  assert.equal((await txn('refundShare', '1')).ok, false);
  assert.equal(google.rows('รายการเงิน').length, 1);
});

test('closed day refuses entries until a teacher reopens', async () => {
  const { admin, staff, txn } = await start();
  await txn('deposit', '20');
  await ok('closeDay', { counted: '20' }, staff);
  assert.equal((await txn('deposit', '1')).ok, false);
  assert.equal((await api('reopenDay', {}, staff)).ok, false);
  await ok('reopenDay', {}, admin);
  assert.equal((await txn('deposit', '1')).ok, true);
});

test('a repeated request ID saves once', async () => {
  const { staff, txn } = await start();
  const id = randomUUID();
  const [a, b] = [await txn('deposit', '10', staff, id), await txn('deposit', '10', staff, id)];
  assert.equal(a.data.no, b.data.no);
  assert.equal(google.rows('รายการเงิน').length, 1);
});

test('a write that lands between check and save is checked again', async () => {
  const { txn } = await start();
  await txn('deposit', '100');
  beforeCommit = () => txn('withdraw', '80');
  assert.equal((await txn('withdraw', '80')).ok, false);
  assert.equal(google.rows('รายการเงิน').length, 2);
});

test('staff cannot use teacher actions and nothing is returned without login', async () => {
  const { staff } = await start();
  for (const action of ['voidTxn', 'reopenDay', 'addMembers', 'updateMember', 'listUsers', 'saveUser', 'deleteUser']) {
    assert.equal((await api(action, {}, staff)).ok, false, action);
  }
  for (const token of ['', 'x.y', staff.slice(0, -4) + 'AAAA']) {
    const res = await api('load', {}, token);
    assert.equal(res.code, 'LOGIN');
    assert.equal(res.data, undefined);
  }
  await ok('logout', {}, staff);
  assert.equal((await api('load', {}, staff)).code, 'LOGIN');
});

test('five wrong PINs lock the account', async () => {
  await start();
  for (let i = 0; i < 5; i++) assert.equal((await api('login', { name: 'ครู', pin: '000001' })).ok, false);
  assert.match((await api('login', { name: 'ครู', pin: '482913' })).error, /15 นาที/);
});

test('the Sheet adapter refuses a wrong secret', async () => {
  const reply = JSON.parse(google.context.doPost({ postData: { contents: JSON.stringify({ op: 'read', secret: 'wrong' }) } }));
  assert.deepEqual(reply, { ok: false, error: 'secret' });
});

test('a stranger who knows the username cannot lock the teacher out', async () => {
  await start();
  for (let i = 0; i < 6; i++) await api('login', { name: 'ครู', pin: '000001' }, '', randomUUID(), '198.51.100.9');
  assert.match((await api('login', { name: 'ครู', pin: '000001' }, '', randomUUID(), '198.51.100.9')).error, /15 นาที/);
  assert.equal((await api('login', { name: 'ครู', pin: '482913' }, '', randomUUID(), '203.0.113.50')).ok, true);
});

test('wrong PINs from many machines still lock the name', async () => {
  await start();
  for (let i = 0; i < 30; i++) await api('login', { name: 'ครู', pin: '000001' }, '', randomUUID(), `192.0.2.${i}`);
  assert.match((await api('login', { name: 'ครู', pin: '482913' }, '', randomUUID(), '203.0.113.77')).error, /15 นาที/);
});

test('many correct logins do not lock anyone', async () => {
  await start();
  for (let i = 0; i < 40; i++) assert.equal((await api('login', { name: 'ครู', pin: '482913' })).ok, true);
});

test('a member sees only their own data and nothing else', async () => {
  const { admin, staff, txn } = await start();
  await ok('addMembers', { members: [{ name: 'สมมติ สอง', room: 'ป.5/2' }] }, admin);
  await txn('deposit', '100');
  await api('addTxn', { type: 'deposit', amount: '777', memberId: 'M002', note: 'ลับ' }, staff);
  assert.equal((await api('saveMemberLogin', { id: 'M001', pin: '615273' }, staff)).ok, false);
  await ok('saveMemberLogin', { id: 'M001', pin: '615273' }, admin);
  await ok('saveMemberLogin', { id: 'M002', pin: '847261' }, admin);
  const one = (await ok('login', { name: 'M001', pin: '615273' })).token;

  const home = await ok('load', {}, one);
  assert.equal(home.user.role, 'member');
  assert.equal(home.member.id, 'M001');
  assert.equal(home.member.savings, 10000);
  assert.ok(home.txns.length && home.txns.every((t) => t.memberId === 'M001'));
  const json = JSON.stringify(home);
  for (const secret of ['M002', 'สมมติ สอง', '77700', 'ลับ']) assert.ok(!json.includes(secret), secret);
  assert.deepEqual(Object.keys(home).sort(), ['member', 'today', 'txns', 'user']);

  // ทุกคำสั่งอื่นต้องถูกปฏิเสธ รวมถึงการขอประวัติของสมาชิกอีกคน
  const allowed = new Set(['login', 'createFirstAdmin', 'logout', 'load']);
  const actions = ['addTxn', 'closeDay', 'report', 'memberHistory', 'voidTxn', 'reopenDay', 'addMembers',
    'updateMember', 'listUsers', 'saveUser', 'deleteUser', 'saveMemberLogin'];
  for (const action of actions) {
    assert.ok(!allowed.has(action));
    const res = await api(action, { id: 'M002', memberId: 'M002', month: '2026-12', type: 'deposit', amount: '1', name: 'x', pin: '615273' }, one);
    assert.equal(res.ok, false, action);
  }
  assert.equal((await api('memberHistory', { id: 'M002' }, one)).ok, false);
  assert.equal(google.rows('รายการเงิน').length, 2);

  // ตั้ง PIN ใหม่ให้สมาชิก เซสชันเดิมใช้ไม่ได้ และเจ้าหน้าที่เขียนทับบัญชีสมาชิกไม่ได้
  await ok('saveMemberLogin', { id: 'M001', pin: '905817' }, admin);
  assert.equal((await api('load', {}, one)).ok, false);
  assert.equal((await api('saveUser', { name: 'M001', pin: '739104', role: 'staff' }, admin)).ok, false);
});
