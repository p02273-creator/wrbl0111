// ทดสอบ Worker คู่กับ Code.gs ตัวจริง โดยจำลองเฉพาะบริการของ Google
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHmac, randomUUID } from 'node:crypto';
import { fakeGoogle } from './fake-google.js';
import worker from '../worker/index.js';
import { DatabaseSync } from 'node:sqlite';
import { Hub } from '../worker/db-hub.js';
import { nodeSql } from '../worker/sqlite-store.js';
import { SCHEMA, schemaHash } from '../worker/schema.js';

const source = readFileSync(new URL('../apps-script/Code.gs', import.meta.url), 'utf8');
const env = { APPS_SCRIPT_URL: 'https://script.example/exec' };
let google, beforeCommit;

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
  assert.equal(state.cash.shop, 10010);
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
  await ok('closeDay', { counted: '20', box: 'shop' }, staff);
  assert.equal((await txn('deposit', '1')).ok, false);
  assert.equal((await api('reopenDay', { box: 'shop' }, staff)).ok, false);
  await ok('reopenDay', { box: 'shop' }, admin);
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

test('permission groups: a group grants only what it lists, and edits apply at once', async () => {
  const { admin, txn } = await start();
  const made = await ok('saveGroup', { name: 'ผู้ขาย', perms: ['txn.deposit'] }, admin);
  const gid = made.groups[0].id;
  assert.ok(made.catalog.some((p) => p.key === 'txn.deposit'));
  await ok('saveUser', { name: 'seller', pin: '264813' }, admin);
  await ok('setPermissions', { name: 'seller', groupId: gid, perms: [] }, admin);
  const seller = (await ok('login', { name: 'seller', pin: '264813' })).token;

  assert.equal((await txn('deposit', '100', seller)).ok, true);
  for (const type of ['withdraw', 'buyShare', 'income', 'opening']) assert.equal((await txn(type, '1', seller)).ok, false, type);
  for (const action of ['voidTxn', 'closeDay', 'reopenDay', 'report', 'addMembers', 'updateMember', 'listUsers', 'saveUser',
    'deleteUser', 'saveMemberLogin', 'createMemberAccounts', 'setPermissions', 'listGroups', 'saveGroup', 'deleteGroup']) {
    assert.equal((await api(action, { month: '2026-12', name: 'x', pin: '264813', id: 'M001' }, seller)).ok, false, action);
  }
  const view = await ok('load', {}, seller);
  assert.equal(view.cash, null);
  assert.deepEqual(view.closings, []);
  assert.deepEqual(view.user.perms, ['txn.deposit']);

  // แก้กลุ่ม มีผลทันทีโดยไม่ต้องเข้าสู่ระบบใหม่
  await ok('saveGroup', { id: gid, name: 'ผู้ขาย', perms: ['txn.deposit', 'txn.withdraw'] }, admin);
  assert.equal((await txn('withdraw', '10', seller)).ok, true);
  // ลบกลุ่มที่ยังมีคนอยู่ไม่ได้
  assert.equal((await api('deleteGroup', { id: gid }, admin)).ok, false);
  await ok('setPermissions', { name: 'seller', groupId: '', perms: [] }, admin);
  assert.equal((await txn('deposit', '1', seller)).ok, false);
  assert.equal((await api('load', {}, seller)).ok, true);
  await ok('deleteGroup', { id: gid }, admin);
  assert.equal((await ok('listGroups', {}, admin)).groups.length, 0);
});

test('individual permissions work without a group', async () => {
  const { admin } = await start();
  await ok('saveUser', { name: 'checker', pin: '573918' }, admin);
  const checker = (await ok('login', { name: 'checker', pin: '573918' })).token;
  assert.equal((await api('report', { month: '2026-12' }, checker)).ok, false);
  await ok('setPermissions', { name: 'checker', groupId: '', perms: ['report.view'] }, admin);
  assert.equal((await api('report', { month: '2026-12' }, checker)).ok, true);
  assert.equal((await api('setPermissions', { name: 'checker', perms: ['report.view'] }, admin)).ok, true);
  assert.equal((await api('setPermissions', { name: 'ครู', perms: [] }, admin)).ok, false);
  assert.equal((await api('setPermissions', { name: 'checker', perms: ['made.up'] }, admin)).ok, true);
  assert.equal((await api('report', { month: '2026-12' }, checker)).ok, false);
});

test('a user manager who is not an admin cannot raise their own power', async () => {
  const { admin } = await start();
  await ok('saveUser', { name: 'helper', pin: '846372' }, admin);
  await ok('setPermissions', { name: 'helper', groupId: '', perms: ['users.manage'] }, admin);
  const helper = (await ok('login', { name: 'helper', pin: '846372' })).token;
  assert.equal((await api('saveUser', { name: 'boss', pin: '918273', role: 'admin' }, helper)).ok, false);
  assert.equal((await api('saveUser', { name: 'ครู', pin: '918273' }, helper)).ok, false);
  assert.equal((await api('setPermissions', { name: 'helper', perms: ['users.manage', 'txn.void'] }, helper)).ok, false);
  assert.equal((await api('saveGroup', { name: 'ใหญ่', perms: ['users.manage'] }, helper)).ok, false);
  assert.equal((await api('saveUser', { name: 'clerk', pin: '918273', perms: ['txn.deposit'] }, helper)).ok, true);
  const made = await ok('saveGroup', { name: 'เสริม', perms: ['report.view'] }, admin);
  assert.equal((await api('setPermissions', { name: 'clerk', groupId: made.groups[0].id, perms: ['txn.deposit'] }, helper)).ok, true);
});

test('every member gets an own account with a one-time PIN, and can change it', async () => {
  const { admin, staff } = await start();
  await ok('addMembers', { members: [{ name: 'สมมติ สอง', room: 'ป.5/2' }, { name: 'สมมติ สาม', room: 'ป.5/3' }] }, admin);
  assert.equal((await api('createMemberAccounts', {}, staff)).ok, false);
  const id = randomUUID();
  const made = await ok('createMemberAccounts', {}, admin, id);
  assert.equal(made.accounts.length, 3);
  assert.deepEqual(made.accounts.map((a) => a.id), ['M001', 'M002', 'M003']);
  assert.ok(made.accounts.every((a) => /^\d{6}$/.test(a.pin)));
  assert.equal(new Set(made.accounts.map((a) => a.pin)).size, 3);
  // ส่งซ้ำด้วยรหัสคำขอเดิม ต้องไม่เห็น PIN อีก
  const again = await ok('createMemberAccounts', {}, admin, id);
  assert.deepEqual(again, { count: 3, repeated: true });
  assert.equal((await api('createMemberAccounts', {}, admin)).ok, false);

  const [one, two] = made.accounts;
  const t1 = (await ok('login', { name: one.id, pin: one.pin })).token;
  const home = await ok('load', {}, t1);
  assert.equal(home.member.id, 'M001');
  assert.equal(home.user.mustChange, true);
  assert.equal((await api('memberHistory', { id: 'M002' }, t1)).ok, false);
  assert.equal((await api('memberHistory', { id: 'M001' }, t1)).ok, true);
  assert.equal((await api('listUsers', {}, t1)).ok, false);

  assert.equal((await api('changePin', { current: '111112', pin: '654321' }, t1)).ok, false);
  assert.equal((await api('changePin', { current: one.pin, pin: one.pin }, t1)).ok, false);
  await ok('changePin', { current: one.pin, pin: '654218' }, t1);
  assert.equal((await api('load', {}, t1)).code, 'LOGIN');
  assert.equal((await api('login', { name: one.id, pin: one.pin })).ok, false);
  const fresh = (await ok('login', { name: one.id, pin: '654218' })).token;
  assert.equal((await ok('load', {}, fresh)).user.mustChange, false);
  assert.equal((await ok('login', { name: two.id, pin: two.pin })).name, 'M002');
});

test('a member account can also be given staff permissions, and keeps them after a PIN reset', async () => {
  const { admin } = await start();
  await ok('createMemberAccounts', {}, admin);
  const g = (await ok('saveGroup', { name: 'ผู้ขาย', perms: ['txn.deposit', 'members.view'] }, admin)).groups[0].id;
  await ok('setPermissions', { name: 'M001', groupId: g, perms: [] }, admin);
  await ok('saveMemberLogin', { id: 'M001', pin: '482916' }, admin);
  const seller = (await ok('login', { name: 'M001', pin: '482916' })).token;
  const view = await ok('load', {}, seller);
  assert.equal(view.user.role, 'member');
  assert.deepEqual([...view.user.perms].sort(), ['members.view', 'txn.deposit']);
  assert.equal((await api('addTxn', { type: 'deposit', amount: '5', memberId: 'M001' }, seller)).ok, true);
  assert.equal((await api('addTxn', { type: 'withdraw', amount: '1', memberId: 'M001' }, seller)).ok, false);
});

// สร้างผู้ใช้ที่มีสิทธิ์ตามรายการที่ระบุ แล้วคืนโทเคนกับฟังก์ชันเปลี่ยนสิทธิ์
async function userWith(admin, name, perms) {
  await ok('saveUser', { name, pin: '264813' }, admin);
  const set = (list) => ok('setPermissions', { name, groupId: '', perms: list }, admin);
  await set(perms);
  return { token: (await ok('login', { name, pin: '264813' })).token, set };
}

test('what a screen shows depends on its own permission', async () => {
  const { admin, staff, txn } = await start();
  await txn('deposit', '100');
  const v = await userWith(admin, 'viewer', ['txn.viewToday']);
  let view = await ok('load', {}, v.token);
  assert.equal(view.todayTxns.length, 1);
  assert.equal(view.cash, null);
  assert.deepEqual(view.members, []);
  assert.deepEqual(view.closings, []);
  await v.set([]);
  assert.deepEqual((await ok('load', {}, v.token)).user.perms, []);

  await v.set(['cash.view']);
  view = await ok('load', {}, v.token);
  assert.deepEqual(view.cash, { shop: 10000, shares: 0 });
  assert.equal(view.todayTxns.length, 0);

  await ok('closeDay', { counted: '99', note: 'ทอนผิด', box: 'shop' }, staff);
  assert.deepEqual((await ok('load', {}, v.token)).closed, { shop: { date: (await ok('load', {}, admin)).today, closed: true, box: 'shop' }, shares: null });
  await v.set(['closings.view']);
  view = await ok('load', {}, v.token);
  assert.equal(view.closed.shop.counted, 9900);
  assert.equal(view.closed.shares, null);
  assert.equal(view.closings.length, 1);
  assert.equal(view.cash, null);
});

test('closing the day brings the cash figure with it', async () => {
  const { admin } = await start();
  const c = await userWith(admin, 'closer', ['day.close']);
  const view = await ok('load', {}, c.token);
  assert.deepEqual(view.cash, { shop: 0, shares: 0 });
  assert.deepEqual(view.user.perms.sort(), ['cash.view', 'closings.view', 'day.close']);
  assert.equal((await api('report', { month: '2026-12' }, c.token)).ok, false);
  const r = await userWith(admin, 'reader', ['report.view']);
  assert.equal((await api('report', { month: '2026-12' }, r.token)).ok, true);
  assert.equal((await api('closeDay', { counted: '0', box: 'shop' }, r.token)).ok, false);
});

test('member permissions are separate: view, history, add, edit', async () => {
  const { admin, txn } = await start();
  await txn('deposit', '100');
  const u = await userWith(admin, 'lister', ['members.view']);
  assert.equal((await ok('load', {}, u.token)).members.length, 1);
  assert.equal((await api('memberHistory', { id: 'M001' }, u.token)).ok, false);
  await u.set(['members.history']);
  assert.equal((await api('memberHistory', { id: 'M001' }, u.token)).ok, true);
  assert.equal((await ok('load', {}, u.token)).members.length, 0);
  await u.set(['members.add']);
  assert.equal((await api('addMembers', { members: [{ name: 'ใหม่', room: 'ป.4/1' }] }, u.token)).ok, true);
  assert.equal((await api('updateMember', { id: 'M001', name: 'แก้', room: 'ป.5/1', active: true }, u.token)).ok, false);
  await u.set(['members.edit']);
  assert.equal((await api('updateMember', { id: 'M001', name: 'แก้', room: 'ป.5/1', active: true }, u.token)).ok, true);
  assert.equal((await api('addMembers', { members: [{ name: 'อีกคน', room: 'ป.4/1' }] }, u.token)).ok, false);
});

test('a member can only see what their own permissions allow', async () => {
  const { admin, txn } = await start();
  const made = await ok('createMemberAccounts', {}, admin);
  await txn('deposit', '100');
  let { token } = await ok('login', { name: 'M001', pin: made.accounts[0].pin });
  let home = await ok('load', {}, token);
  assert.equal(home.member.savings, 10000);
  assert.equal(home.txns.length, 1);
  assert.deepEqual(home.user.perms.sort(), ['self.balance', 'self.history', 'self.pin']);

  const set = (perms) => ok('setPermissions', { name: 'M001', groupId: '', perms }, admin);
  await set(['self.history']);
  home = await ok('load', {}, token);
  assert.equal(home.member.savings, undefined);
  assert.equal(home.txns.length, 1);
  assert.equal((await api('memberHistory', { id: 'M001' }, token)).ok, true);
  await set(['self.balance']);
  home = await ok('load', {}, token);
  assert.equal(home.member.savings, 10000);
  assert.deepEqual(home.txns, []);
  assert.equal((await api('memberHistory', { id: 'M001' }, token)).ok, false);
  await set([]);
  home = await ok('load', {}, token);
  assert.deepEqual(Object.keys(home.member).sort(), ['id', 'name', 'room']);

  // เปลี่ยน PIN ครั้งแรกทำได้เสมอ หลังจากนั้นต้องมีสิทธิ์
  await ok('changePin', { current: made.accounts[0].pin, pin: '654218' }, token);
  token = (await ok('login', { name: 'M001', pin: '654218' })).token;
  assert.equal((await api('changePin', { current: '654218', pin: '812643' }, token)).ok, false);
  await set(['self.pin']);
  assert.equal((await api('changePin', { current: '654218', pin: '812643' }, token)).ok, true);
});

test('the catalog lists every permission once, in groups', async () => {
  const { admin } = await start();
  const { catalog } = await ok('listGroups', {}, admin);
  const keys = catalog.map((p) => p.key);
  assert.equal(new Set(keys).size, keys.length);
  for (const k of ['txn.viewToday', 'cash.view', 'closings.view', 'members.history', 'members.add', 'members.edit', 'report.view', 'self.balance', 'self.history', 'self.pin', 'users.manage']) assert.ok(keys.includes(k), k);
  assert.ok(catalog.every((p) => p.label && p.area));
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const LOG = 'บันทึกทุกคำขอ';

test('every transaction gets its own server-made UUID', async () => {
  const { admin, txn } = await start();
  const id = randomUUID();
  const a = (await txn('deposit', '10', undefined, id)).data;
  const again = (await txn('deposit', '10', undefined, id)).data;
  const b = (await txn('deposit', '20')).data;
  const v = await ok('voidTxn', { no: b.no, reason: 'ผิด' }, admin);
  for (const t of [a, b, v]) assert.match(t.uid, UUID);
  assert.equal(a.uid, again.uid);
  assert.equal(new Set([a.uid, b.uid, v.uid]).size, 3);
  // รหัสที่เบราว์เซอร์ส่งมาไม่มีผล
  const forged = (await api('addTxn', { type: 'deposit', amount: '1', memberId: 'M001', uid: 'fake-id' }, (await ok('login', { name: 'เจ้าหน้าที่', pin: '739104' })).token)).data;
  assert.match(forged.uid, UUID);
  assert.equal(google.rows('รายการเงิน').map((r) => r[14]).filter((u) => UUID.test(u)).length, 4);
  assert.equal(google.rows('รายการเงิน').length, 4);
  assert.ok((await ok('load', {}, admin)).todayTxns.every((t) => UUID.test(t.uid)));
});

test('every request is logged, including reads, refusals and failed logins', async () => {
  const { admin, staff, txn } = await start();
  const sent = google.rows(LOG).length;
  await api('login', { name: 'ไม่มีคนนี้', pin: '123456' });
  await api('login', { name: 'ครู', pin: '000001' });
  const dep = (await txn('deposit', '50')).data;
  await ok('load', {}, staff);
  await api('voidTxn', { no: dep.no, reason: 'x' }, staff);
  await ok('saveGroup', { name: 'ใหม่', perms: ['txn.deposit'] }, admin);
  await api('load', {}, 'bad.token');
  await api('nonsense', {}, admin);
  const rows = google.rows(LOG).slice(sent);
  const by = (action, outcome) => rows.filter((r) => r[6] === action && (!outcome || r[7] === outcome));
  assert.equal(by('login', 'ถูกปฏิเสธ').length, 2);
  assert.equal(by('login', 'ถูกปฏิเสธ')[0][3], 'ไม่มีคนนี้');
  assert.equal(by('addTxn', 'สำเร็จ').length, 1);
  assert.equal(by('addTxn')[0][10], dep.uid);
  assert.equal(by('addTxn')[0][3], 'เจ้าหน้าที่');
  assert.equal(by('load', 'สำเร็จ').length, 1);
  assert.equal(by('voidTxn', 'ไม่มีสิทธิ์').length, 1);
  assert.equal(by('saveGroup', 'สำเร็จ').length, 1);
  assert.match(by('saveGroup')[0][8], /txn\.deposit/);
  assert.equal(by('load', 'ต้องเข้าสู่ระบบ').length, 1);
  assert.equal(by('nonsense', 'ถูกปฏิเสธ').length, 1);
  assert.ok(rows.every((r) => UUID.test(r[0]) && r[1] && r[2] && r[5] === '203.0.113.1' && r[11]));
  assert.equal(new Set(rows.map((r) => r[0])).size, rows.length);
});

test('the log never contains PINs, tokens or the secret', async () => {
  const { admin } = await start();
  await ok('saveUser', { name: 'คนใหม่', pin: '918273' }, admin);
  await ok('createMemberAccounts', {}, admin);
  await api('login', { name: 'ครู', pin: '482913' });
  await api('changePin', { current: '482913', pin: '705913' }, admin);
  const text = JSON.stringify(google.rows(LOG));
  for (const secret of ['482913', '739104', '918273', '705913', env.API_SECRET, admin]) assert.ok(!text.includes(secret), secret.slice(0, 6));
});

test('a repeated request is logged as a repeat and a write is logged with its data', async () => {
  const { staff, txn } = await start();
  const id = randomUUID();
  await txn('deposit', '10', staff, id);
  await txn('deposit', '10', staff, id);
  const rows = google.rows(LOG).filter((r) => r[6] === 'addTxn');
  assert.deepEqual(rows.map((r) => r[7]), ['สำเร็จ', 'ซ้ำ (ใช้ผลเดิม)']);
  assert.equal(google.rows('รายการเงิน').length, 1);
});

test('editing or deleting log rows is detected', async () => {
  const { admin } = await start();
  await ok('load', {}, admin);
  await ok('load', {}, admin);
  const check = () => ok('verifyLog', {}, admin);
  const first = await check();
  assert.equal(first.ok, true);
  assert.ok(first.total >= 6);
  const cells = google.sheets.get(LOG).cells;
  const original = cells[3][7];
  cells[3][7] = 'แก้ไขแล้ว';
  assert.deepEqual({ ok: (await check()).ok, badRow: (await check()).badRow }, { ok: false, badRow: 4 });
  cells[3][7] = original;
  assert.equal((await check()).ok, true);
  cells.splice(2, 1);
  assert.equal((await check()).ok, false);
});

test('only people with log permission can read the log', async () => {
  const { admin, staff } = await start();
  assert.equal((await api('activityLog', {}, staff)).ok, false);
  assert.equal((await api('verifyLog', {}, staff)).ok, false);
  const auditor = await userWith(admin, 'auditor', ['log.view']);
  const log = await ok('activityLog', { limit: 5 }, auditor.token);
  assert.ok(log.rows.length === 5 && log.total > 5);
  assert.match(log.rows[0].id, UUID);
  assert.ok(log.rows[0].date >= log.rows[1].date);
  assert.equal((await ok('verifyLog', {}, auditor.token)).ok, true);
  assert.equal((await api('report', { month: '2026-12' }, auditor.token)).ok, false);
});

test('old transactions without an ID can be given one', async () => {
  const { txn } = await start();
  await txn('deposit', '10');
  google.sheets.get('รายการเงิน').cells[1][14] = '';
  assert.equal(google.context.backfillTxnIds(), 1);
  assert.match(google.rows('รายการเงิน')[0][14], UUID);
  assert.equal(google.context.backfillTxnIds(), 0);
});

test('an old Apps Script keeps working: no UUID column and no log rows are sent to it', async () => {
  const { staff, txn } = await start();
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    const res = await realFetch(url, options);
    const body = JSON.parse(options.body);
    if (body.op !== 'read') return res;
    const reply = JSON.parse(await res.text());
    delete reply.data.adapter;
    return new Response(JSON.stringify(reply));
  };
  const loggedBefore = google.rows(LOG).length;
  const made = (await txn('deposit', '10', staff)).data;
  assert.equal(made.uid, '');
  assert.deepEqual(google.rows('รายการเงิน').at(-1).slice(14), ['', '']); // ตัวเชื่อมเติมช่องว่างให้ครบความกว้างแผ่น แต่ไม่เขียนคอลัมน์ใหม่ (รหัสรายการและช่องทางชำระ) ให้สคริปต์รุ่นเก่า
  assert.equal(google.rows(LOG).length, loggedBefore);
  await ok('load', {}, staff);
  assert.equal(google.rows(LOG).length, loggedBefore);
});

test('the log sheet is created on its own if setup was not run again', async () => {
  const { staff, txn } = await start();
  google.sheets.delete(LOG);
  assert.equal((await txn('deposit', '10', staff)).ok, true);
  assert.equal(google.rows(LOG).length, 1);
  assert.equal(google.rows(LOG)[0][6], 'addTxn');
  assert.equal((await ok('verifyLog', {}, (await ok('login', { name: 'ครู', pin: '482913' })).token)).ok, true);
});


// เรียก Apps Script ตรง ๆ เหมือนที่ Worker เรียก
const script = (body) => JSON.parse(google.context.doPost({ postData: { contents: JSON.stringify({ ...body, secret: env.API_SECRET }) } }));
const NOTES = { name: 'บันทึกย่อย', head: ['รหัส', 'เรื่อง', 'จำนวน'], numeric: [3] };

test('the Worker defines the sheets and the script follows without a code change', async () => {
  const { admin } = await start();
  assert.equal(google.props.get('schemaHash'), await schemaHash());
  const before = await schemaHash();
  SCHEMA.notes = { ...NOTES };
  SCHEMA.members.head.push('อีเมลผู้ปกครอง');
  try {
    assert.notEqual(await schemaHash(), before);
    await ok('load', {}, admin);
    assert.equal(google.props.get('schemaHash'), await schemaHash());
    assert.deepEqual(google.sheets.get('บันทึกย่อย').cells[0], NOTES.head);
    assert.equal(google.sheets.get('สมาชิก').cells[0][5], 'อีเมลผู้ปกครอง');
    assert.ok(google.props.get('schema:notes'));
    assert.equal(script({ op: 'info' }).data.adapter, 8);
    // ใช้แผ่นใหม่ได้ทันที
    assert.equal(script({ op: 'commit', ops: [{ op: 'append', sheet: 'notes', rows: [['n1', 'ซื้อปากกา', 20]] }] }).ok, true);
    assert.equal(script({ op: 'query', sheet: 'notes' }).data.total, 1);
    // อ่านเสร็จแล้วไม่ส่งแผนผังซ้ำ
    let sent = 0;
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url, o) => { if (JSON.parse(o.body).op === 'migrate') sent++; return realFetch(url, o); };
    await ok('load', {}, admin);
    globalThis.fetch = realFetch;
    assert.equal(sent, 0);
  } finally {
    delete SCHEMA.notes;
    SCHEMA.members.head.pop();
  }
});

test('the script only accepts safe schema changes', async () => {
  await start();
  const key = (k, def) => script({ op: 'migrate', sheets: { [k]: def } });
  assert.deepEqual(key('notes', NOTES).data.changed, ['notes']);
  assert.deepEqual(key('notes', NOTES).data.changed, []);
  const grown = key('notes', { ...NOTES, head: [...NOTES.head, 'ผู้บันทึก'] });
  assert.deepEqual(grown.data.changed, ['notes']);
  assert.equal(google.sheets.get('บันทึกย่อย').cells[0][3], 'ผู้บันทึก');
  // เปลี่ยนหรือสลับคอลัมน์เดิม ถูกข้าม
  assert.match(key('notes', { ...NOTES, head: ['รหัส', 'จำนวน', 'เรื่อง'] }).data.warnings[0], /ข้ามไป/);
  assert.match(key('txns', { ...SCHEMA.txns, appendOnly: false }).data.warnings[0], /ข้ามไป/);
  assert.match(key('other', { ...NOTES }).data.warnings[0], /ซ้ำ/);
  assert.equal(script({ op: 'migrate', sheets: { 'bad key': NOTES } }).ok, false);
  assert.equal(script({ op: 'migrate', sheets: { x: { ...NOTES, name: 'a/b' } } }).ok, false);
  assert.equal(script({ op: 'migrate', sheets: { y: { ...NOTES, name: 'ใหม่', head: ['a', 'a'] } } }).ok, false);
});

test('queries filter, sort and limit by header name or column number', async () => {
  const { txn } = await start();
  await txn('deposit', '10'); await txn('deposit', '60'); await txn('withdraw', '5'); await txn('deposit', '100');
  const q = (body) => script({ op: 'query', sheet: 'txns', ...body });
  assert.equal(q({ where: [['ประเภท', '=', 'ฝากเงิน']] }).data.total, 3);
  assert.equal(q({ where: [['ประเภท', '!=', 'ฝากเงิน']] }).data.total, 1);
  assert.equal(q({ where: [['จำนวนเงิน', '>=', 60]] }).data.total, 2);
  assert.equal(q({ where: [['จำนวนเงิน', '<', 20], [4, '=', 'ฝากเงิน']] }).data.total, 1);
  assert.equal(q({ where: [['ประเภท', 'in', ['ถอนเงิน', 'ฝากเงิน']]] }).data.total, 4);
  assert.equal(q({ where: [['เลขที่', 'prefix', '2569-000']] }).data.total, 4);
  const top = q({ order: 'desc', limit: 2 }).data;
  assert.deepEqual(top.rows.map((r) => r.row), [5, 4]);
  assert.equal(top.total, 4);
  assert.equal(top.head[6], 'จำนวนเงิน');
  assert.equal(q({ where: [['ไม่มีคอลัมน์นี้', '=', 1]] }).ok, false);
  assert.equal(q({ where: [['ประเภท', 'like', 'x']] }).ok, false);
  assert.equal(script({ op: 'query', sheet: 'nothere' }).ok, false);
  // อ่านพร้อมกันกับการอ่านปกติ
  const read = script({ op: 'read', extra: { big: { sheet: 'txns', where: [['จำนวนเงิน', '>', 50]] } }, props: { users: 'user:' } });
  assert.equal(read.data.extra.big.total, 2);
  assert.equal(read.data.props.users.length, 2);
  assert.ok(!JSON.stringify(read.data.props).includes(env.API_SECRET));
  assert.equal(script({ op: 'read', props: { all: 'a' } }).data.props.all.length, 0);
});

test('updates hit exactly one row, and money entries can never be changed', async () => {
  const { txn } = await start();
  await txn('deposit', '10');
  script({ op: 'migrate', sheets: { notes: NOTES } });
  const notes = () => google.rows('บันทึกย่อย');
  assert.equal(script({ op: 'commit', ops: [{ op: 'append', sheet: 'notes', rows: [['n1', 'ก', 1], ['n2', 'ข', 2], ['n3', 'ข', 3]] }] }).ok, true);
  const up = (where, values) => script({ op: 'commit', ops: [{ op: 'update', sheet: 'notes', where, values }] });
  assert.equal(up([['รหัส', '=', 'n2']], { จำนวน: 20, เรื่อง: 'แก้แล้ว' }).ok, true);
  assert.deepEqual(notes()[1], ['n2', 'แก้แล้ว', 20]);
  assert.equal(up([['เรื่อง', '=', 'ข']], { จำนวน: 30 }).ok, true);
  assert.equal(notes()[2][2], 30);
  assert.equal(up([['รหัส', '=', 'n9']], { จำนวน: 1 }).ok, false);
  assert.equal(up([['รหัส', '>=', 'n1']], { จำนวน: 1 }).ok, false);
  assert.equal(up([['รหัส', '=', 'n1']], { ไม่มี: 1 }).ok, false);
  // ทั้งชุดสำเร็จหรือไม่ก็ไม่เขียนอะไรเลย
  const bad = script({ op: 'commit', ops: [{ op: 'append', sheet: 'notes', rows: [['n4', 'ค', 4]] }, { op: 'update', sheet: 'notes', where: [['รหัส', '=', 'n9']], values: { จำนวน: 1 } }] });
  assert.equal(bad.ok, false);
  assert.equal(notes().length, 3);
  // รายการเงิน บันทึก และแผ่นที่มีลายเซ็น แก้ไม่ได้ไม่ว่าทางใด
  for (const op of [
    { op: 'update', sheet: 'txns', where: [['เลขที่', '=', '2569-0001']], values: { จำนวนเงิน: 1 } },
    { op: 'set', sheet: 'txns', row: 2, col: 7, values: [1] },
    { op: 'update', sheet: 'activity', where: [], values: { ผลลัพธ์: 'x' } },
    { op: 'set', sheet: 'audit', row: 2, col: 1, values: ['x'] }
  ]) assert.equal(script({ op: 'commit', ops: [op] }).ok, false, JSON.stringify(op).slice(0, 40));
  assert.equal(google.rows('รายการเงิน')[0][6], 10);
});

test('secrets and system settings cannot be changed through the generic commands', async () => {
  await start();
  for (const op of [
    { op: 'setProp', key: 'apiSecret', value: 'x' }, { op: 'setProp', key: 'sheetId', value: 'x' }, { op: 'setProp', key: 'schemaHash', value: 'x' },
    { op: 'setProp', key: 'setupCode', value: 'x' }, { op: 'setProp', key: 'schema:txns', value: '{}' },
    { op: 'delProp', key: 'apiSecret' }, { op: 'delProp', key: 'schema:txns' }
  ]) assert.equal(script({ op: 'commit', ops: [op] }).ok, false, op.key);
  assert.equal(script({ op: 'commit', ops: [{ op: 'append', sheet: 'notexist', rows: [[1]] }] }).ok, false);
  assert.equal(script({ op: 'commit', ops: [{ op: 'append', sheet: 'members', rows: [[1, 2, 3, 4, 5, 6, 7, 8]] }] }).ok, false);
  assert.equal(script({ op: 'commit', ops: [{ op: 'eval', code: 'x' }] }).ok, false);
  assert.ok(google.props.get('apiSecret') === env.API_SECRET);
  assert.equal(script({ op: 'commit', ops: [{ op: 'delProp', key: 'setupCode' }] }).ok, true);
});

test('a Worker talking to an older script does not send the schema', async () => {
  const { admin } = await start();
  const seen = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, o) => {
    const body = JSON.parse(o.body);
    seen.push(body.op);
    const res = await realFetch(url, o);
    if (body.op !== 'read') return res;
    const reply = JSON.parse(await res.text());
    reply.data.adapter = 3;
    reply.data.schemaHash = 'old';
    return new Response(JSON.stringify(reply));
  };
  await ok('load', {}, admin);
  const log = await ok('activityLog', {}, admin);
  globalThis.fetch = realFetch;
  assert.ok(!seen.includes('migrate'));
  assert.ok(seen.includes('logTail'));
  assert.ok(log.rows.length > 0);
});


test('readable change messages live in the one log, with its IDs, and the old sheet is no longer written', async () => {
  const { admin, staff, txn } = await start();
  assert.equal(google.sheets.get('ประวัติการใช้งาน'), undefined);
  const dep = (await txn('deposit', '50')).data;
  const v = await ok('voidTxn', { no: dep.no, reason: 'ใส่ผิด' }, admin);
  await ok('saveGroup', { name: 'ผู้ขาย', perms: ['txn.deposit'] }, admin);
  await ok('closeDay', { counted: '0', box: 'shop' }, staff);
  const rows = google.rows(LOG);
  const row = (action) => rows.filter((r) => r[6] === action).at(-1);
  assert.match(row('voidTxn')[12], new RegExp(`ยกเลิกรายการ: ${dep.no} / ใส่ผิด`));
  assert.equal(row('voidTxn')[10], v.uid);
  assert.match(row('saveGroup')[12], /ตั้งกลุ่มสิทธิ์: ผู้ขาย/);
  assert.match(row('closeDay')[12], /ปิดยอดเงินร้านค้า: ผลต่าง/);
  assert.match(row('login')[12], /เข้าสู่ระบบ/);
  assert.ok(rows.every((r) => UUID.test(r[0])));
  assert.equal((await ok('verifyLog', {}, admin)).ok, true);
});

test('with an older script the readable messages still go to the old sheet', async () => {
  const { admin } = await start();
  google.context.SpreadsheetApp.getActiveSpreadsheet().insertSheet('ประวัติการใช้งาน').getRange(1, 1, 1, 5).setValues([['วันที่', 'เวลา', 'ผู้ใช้', 'การกระทำ', 'รายละเอียด']]);
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    const res = await realFetch(url, options);
    if (JSON.parse(options.body).op !== 'read') return res;
    const reply = JSON.parse(await res.text());
    reply.data.adapter = 2;
    return new Response(JSON.stringify(reply));
  };
  await ok('saveGroup', { name: 'เก่า', perms: ['report.view'] }, admin);
  globalThis.fetch = realFetch;
  const old = google.rows('ประวัติการใช้งาน');
  assert.equal(old.length, 1);
  assert.deepEqual([old[0][2], old[0][3], old[0][4]], ['ครู', 'ตั้งกลุ่มสิทธิ์', 'เก่า']);
  assert.equal(google.rows(LOG).filter((r) => r[6] === 'saveGroup').length, 0);
});

test('setup does not recreate the archived sheet, and an existing one is left alone', async () => {
  const book = google.context.SpreadsheetApp.getActiveSpreadsheet();
  book.insertSheet('ประวัติการใช้งาน').getRange(1, 1, 1, 5).setValues([['วันที่', 'เวลา', 'ผู้ใช้', 'การกระทำ', 'รายละเอียด']]);
  google.context.setup();
  assert.deepEqual(google.sheets.get('ประวัติการใช้งาน').cells[0], ['วันที่', 'เวลา', 'ผู้ใช้', 'การกระทำ', 'รายละเอียด']);
  google.sheets.delete('ประวัติการใช้งาน');
  google.context.setup();
  assert.equal(google.sheets.get('ประวัติการใช้งาน'), undefined);
});

/* ---------- API สำหรับระบบภายนอก (/v1) ---------- */

async function v1(method, path, body, key, ip = '198.51.100.7') {
  const headers = { 'CF-Connecting-IP': ip };
  if (key) headers.Authorization = 'Bearer ' + key;
  const res = await worker.fetch(new Request('https://site.example' + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), env);
  return { status: res.status, ...(await res.json()) };
}
const rid = () => randomUUID();
async function shop() {
  const base = await start();
  const key = (await ok('createApiKey', { name: 'ร้านค้า', scopes: ['inventory.read', 'products.write', 'stock.write', 'sales.write'] }, base.admin)).key;
  await v1('POST', '/v1/products', { requestId: rid(), products: [{ sku: 'PEN', name: 'ปากกา', price: '15' }, { sku: 'BK1', name: 'สมุด', price: 25.5, unit: 'เล่ม' }] }, key);
  await v1('POST', '/v1/stock', { requestId: rid(), items: [{ sku: 'PEN', kind: 'receive', qty: 10 }, { sku: 'BK1', kind: 'receive', qty: 4 }] }, key);
  const stockOf = async (sku) => (await v1('GET', '/v1/inventory?sku=' + sku, undefined, key)).data.products[0].stock;
  return { ...base, key, stockOf };
}
const SALES = 'รายการเงิน';

test('only an admin can manage API keys, and the key is shown once and stored as a hash', async () => {
  const { admin, staff } = await start();
  assert.equal((await api('createApiKey', { name: 'x', scopes: ['inventory.read'] }, staff)).ok, false);
  const helper = await userWith(admin, 'mgr', ['users.manage']);
  assert.equal((await api('createApiKey', { name: 'x', scopes: ['inventory.read'] }, helper.token)).ok, false);
  assert.equal((await api('listApiKeys', {}, helper.token)).ok, false);
  const id = rid();
  const made = await ok('createApiKey', { name: 'เครื่องสแกน', scopes: ['inventory.read', 'bogus'] }, admin, id);
  assert.match(made.key, /^wrbl_[0-9a-f]{8}_[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(made.keys[0].scopes, ['inventory.read']);
  const secret = made.key.slice(14);
  const stored = [...google.props].filter(([k]) => k.startsWith('key:')).map(([, v]) => v).join('');
  assert.ok(!stored.includes(secret) && stored.includes('"hash"'));
  const again = await ok('createApiKey', { name: 'เครื่องสแกน', scopes: ['inventory.read', 'bogus'] }, admin, id);
  assert.deepEqual(again, { id: made.id, name: 'เครื่องสแกน', repeated: true });
  const list = await ok('listApiKeys', {}, admin);
  assert.ok(!JSON.stringify(list).includes(secret) && !JSON.stringify(list).includes('"hash"'));
  assert.equal(list.keys.length, 1);
  assert.ok(list.scopes.every((s) => s.key && s.label && s.area));
  assert.equal((await api('createApiKey', { name: 'เครื่องสแกน', scopes: ['inventory.read'] }, admin)).ok, false);
  assert.equal((await api('createApiKey', { name: 'อื่น', scopes: ['bogus'] }, admin)).ok, false);
  assert.ok(!JSON.stringify(google.rows(LOG)).includes(secret));
});

test('keys are checked on every call: missing, wrong, disabled, deleted, wrong scope', async () => {
  const { admin } = await start();
  const made = await ok('createApiKey', { name: 'อ่านอย่างเดียว', scopes: ['inventory.read'] }, admin);
  const key = made.key;
  assert.equal((await v1('GET', '/v1/inventory')).status, 401);
  assert.equal((await v1('GET', '/v1/inventory', undefined, 'wrbl_zzzzzzzz_' + 'a'.repeat(43))).status, 401);
  assert.equal((await v1('GET', '/v1/inventory', undefined, key.slice(0, -1) + (key.endsWith('A') ? 'B' : 'A'))).status, 401);
  assert.equal((await v1('GET', '/v1/inventory', undefined, key)).status, 200);
  assert.equal((await v1('POST', '/v1/products', { requestId: rid(), products: [{ sku: 'A', name: 'a', price: 1 }] }, key)).status, 403);
  assert.equal((await v1('GET', '/v1/nothing', undefined, key)).status, 404);
  await ok('updateApiKey', { id: made.id, disabled: true }, admin);
  assert.equal((await v1('GET', '/v1/inventory', undefined, key)).status, 401);
  await ok('updateApiKey', { id: made.id, disabled: false, scopes: ['inventory.read', 'products.write'] }, admin);
  assert.equal((await v1('POST', '/v1/products', { requestId: rid(), products: [{ sku: 'A', name: 'a', price: 1 }] }, key)).status, 200);
  await ok('deleteApiKey', { id: made.id }, admin);
  assert.equal((await v1('GET', '/v1/inventory', undefined, key)).status, 401);
  const rows = google.rows(LOG).filter((r) => r[4] === 'api');
  assert.ok(rows.some((r) => r[3] === 'key:อ่านอย่างเดียว' && r[7] === 'สำเร็จ'));
  assert.ok(rows.some((r) => r[7] === 'ต้องเข้าสู่ระบบ') && rows.some((r) => r[7] === 'ไม่มีสิทธิ์'));
  assert.ok(!JSON.stringify(google.rows(LOG)).includes(key.slice(14)));
});

test('products: create, change price, validate everything first, and a repeat saves once', async () => {
  const { key } = await shop();
  const sheet = () => google.rows('สินค้า');
  assert.equal(sheet().length, 2);
  assert.deepEqual(sheet()[1].slice(0, 5), ['BK1', 'สมุด', 25.5, 'เล่ม', 'ใช้งาน']);
  const id = rid();
  const first = await v1('POST', '/v1/products', { requestId: id, products: [{ sku: 'PEN', price: '16' }, { sku: 'NEW', name: 'ยางลบ', price: 5 }, { sku: 'BK1' }] }, key);
  assert.deepEqual(first.data, { created: 1, updated: 1, unchanged: 1 });
  assert.equal(sheet().length, 3);
  assert.equal(sheet()[0][2], 16);
  assert.equal(sheet()[0][1], 'ปากกา');
  assert.deepEqual(await v1('POST', '/v1/products', { requestId: id, products: [{ sku: 'ZZZ', name: 'z', price: 1 }] }, key).then((r) => r.data), first.data);
  assert.equal(sheet().length, 3);
  const bad = async (body) => { const before = JSON.stringify(sheet()); const r = await v1('POST', '/v1/products', { requestId: rid(), ...body }, key); assert.equal(r.status, 400, JSON.stringify(body)); assert.equal(JSON.stringify(sheet()), before); return r.error; };
  assert.match(await bad({ products: [{ sku: 'OK1', name: 'ดี', price: 5 }, { sku: 'bad sku!', name: 'x', price: 5 }] }), /รายการที่ 2/);
  await bad({ products: [{ sku: 'X', name: 'x', price: 'abc' }] });
  await bad({ products: [{ sku: 'X', name: 'x', price: 0 }] });
  await bad({ products: [{ sku: 'X', price: 5 }] });
  await bad({ products: [{ sku: 'D', name: 'a', price: 1 }, { sku: 'D', name: 'b', price: 2 }] });
  await bad({ products: [] });
  await bad({ products: Array.from({ length: 201 }, (_, i) => ({ sku: 'S' + i, name: 'n', price: 1 })) });
  assert.equal((await v1('POST', '/v1/products', { products: [{ sku: 'X', name: 'x', price: 1 }] }, key)).status, 400);
  const off = await v1('POST', '/v1/products', { requestId: rid(), products: [{ sku: 'NEW', active: false }] }, key);
  assert.equal(off.data.updated, 1);
  assert.equal(sheet()[2][4], 'ปิด');
  const inv = (await v1('GET', '/v1/inventory', undefined, key)).data;
  assert.equal(inv.count, 3);
  assert.deepEqual(inv.products.find((p) => p.sku === 'PEN'), { sku: 'PEN', name: 'ปากกา', price: 16, unit: 'ชิ้น', active: true, reorder: 0, barcode: '', stock: 10, low: false });
  assert.match(google.rows(LOG).filter((r) => r[6] === 'POST /v1/products' && r[7] === 'สำเร็จ')[1][12], /PEN ฿?15\.00 บาท → 16\.00 บาท|PEN 15\.00 บาท → 16\.00 บาท/);
});

test('stock: receive, count, adjust are all movements, and stock can never go below zero', async () => {
  const { key, stockOf } = await shop();
  const send = (items) => v1('POST', '/v1/stock', { requestId: rid(), items }, key);
  assert.equal(await stockOf('PEN'), 10);
  const counted = await send([{ sku: 'PEN', kind: 'count', qty: 8 }]);
  assert.deepEqual(counted.data.items[0], { sku: 'PEN', kind: 'count', previous: 10, change: -2, stock: 8 });
  assert.equal((await send([{ sku: 'PEN', kind: 'count', qty: 8 }])).data.items[0].change, 0);
  assert.equal((await send([{ sku: 'PEN', kind: 'adjust', qty: -1, note: 'ชำรุด' }, { sku: 'BK1', kind: 'receive', qty: 6 }])).status, 200);
  assert.equal(await stockOf('PEN'), 7);
  assert.equal(await stockOf('BK1'), 10);
  const rows = google.rows('ความเคลื่อนไหวสต็อก').length;
  for (const bad of [
    [{ sku: 'PEN', kind: 'adjust', qty: -1 }],
    [{ sku: 'PEN', kind: 'adjust', qty: 0, note: 'x' }],
    [{ sku: 'PEN', kind: 'receive', qty: 0 }],
    [{ sku: 'PEN', kind: 'receive', qty: 1.5 }],
    [{ sku: 'PEN', kind: 'steal', qty: 1 }],
    [{ sku: 'NOPE', kind: 'receive', qty: 1 }],
    [{ sku: 'BK1', kind: 'receive', qty: 3 }, { sku: 'PEN', kind: 'adjust', qty: -8, note: 'มากเกิน' }]
  ]) assert.ok([400, 409].includes((await send(bad)).status), JSON.stringify(bad));
  assert.equal(google.rows('ความเคลื่อนไหวสต็อก').length, rows);
  assert.equal(await stockOf('BK1'), 10);
  // รายการเคลื่อนไหวแก้ไม่ได้
  assert.equal(script({ op: 'commit', ops: [{ op: 'set', sheet: 'stock', row: 2, col: 6, values: [999] }] }).ok, false);
});

test('sales: amount is worked out on the server, cash and stock move together', async () => {
  const { key, stockOf, admin } = await shop();
  const sale = (sales, id = rid()) => v1('POST', '/v1/sales', { requestId: id, sales }, key);
  const r = await sale([{ externalId: 'T-1', lines: [{ sku: 'PEN', qty: 2, price: 1, amount: 1 }, { sku: 'BK1', qty: 1 }], memberId: 'M001' }, { lines: [{ sku: 'PEN', qty: 1 }] }]);
  assert.equal(r.status, 200);
  assert.deepEqual(r.data.sales.map((s) => s.amount), [55.5, 15]);
  assert.deepEqual(r.data.sales.map((s) => s.no), ['2569-0001', '2569-0002']);
  assert.ok(r.data.sales.every((s) => UUID.test(s.uid)));
  assert.equal(await stockOf('PEN'), 7);
  assert.equal(await stockOf('BK1'), 3);
  const view = await ok('load', {}, admin);
  assert.equal(view.cash.shop, 7050);
  const txns = google.rows(SALES);
  assert.deepEqual([txns[0][3], txns[0][4], txns[0][5], txns[0][8], txns[0][9]], ['ขายสินค้า', 'M001', 'สมมติ หนึ่ง', 'key:ร้านค้า', 55.5]);
  assert.equal(txns[0][10], 0);
  const moves = google.rows('ความเคลื่อนไหวสต็อก').filter((m) => m[4] === 'ขาย');
  assert.deepEqual(moves.map((m) => [m[3], m[5], m[6]]), [['PEN', -2, 15], ['BK1', -1, 25.5], ['PEN', -1, 15]]);
  assert.equal(moves[0][7], r.data.sales[0].uid);
  const log = google.rows(LOG).filter((l) => l[6] === 'POST /v1/sales').at(-1);
  assert.equal(log[10], r.data.sales.map((s) => s.uid).join(','));
  assert.equal((await ok('verifyLog', {}, admin)).ok, true);
  // ส่งซ้ำด้วย requestId หรือ externalId เดิม ไม่ขายซ้ำ
  const rep = await sale([{ externalId: 'T-1', lines: [{ sku: 'PEN', qty: 2 }] }]);
  assert.deepEqual(rep.data.sales[0], { externalId: 'T-1', no: '2569-0001', uid: r.data.sales[0].uid, amount: 55.5, repeated: true });
  assert.equal(google.rows(SALES).length, 2);
  assert.equal(await stockOf('PEN'), 7);
  // ขายไม่ได้เมื่อไม่พอ รายการอื่นที่มาด้วยกันก็ไม่ถูกบันทึก
  const rows = google.rows(SALES).length;
  const over = await sale([{ lines: [{ sku: 'PEN', qty: 1 }] }, { lines: [{ sku: 'BK1', qty: 4 }] }]);
  assert.equal(over.status, 409);
  assert.match(over.error, /BK1/);
  assert.equal(google.rows(SALES).length, rows);
  assert.equal(await stockOf('PEN'), 7);
  assert.equal((await sale([{ lines: [{ sku: 'PEN', qty: 4 }] }, { lines: [{ sku: 'PEN', qty: 4 }] }])).status, 409);
  for (const bad of [
    [{ lines: [{ sku: 'NOPE', qty: 1 }] }], [{ lines: [{ sku: 'PEN', qty: 0 }] }], [{ lines: [{ sku: 'PEN', qty: 1.5 }] }],
    [{ lines: [] }], [{ lines: [{ sku: 'PEN', qty: 1 }], memberId: 'M999' }], [{ externalId: 'a b', lines: [{ sku: 'PEN', qty: 1 }] }],
    Array.from({ length: 51 }, () => ({ lines: [{ sku: 'PEN', qty: 1 }] }))
  ]) assert.equal((await sale(bad)).status, 400, JSON.stringify(bad).slice(0, 50));
  assert.equal(google.rows(SALES).length, rows);
  await v1('POST', '/v1/products', { requestId: rid(), products: [{ sku: 'PEN', active: false }] }, key);
  assert.match((await sale([{ lines: [{ sku: 'PEN', qty: 1 }] }])).error, /ปิดการขาย/);
});

test('sales are refused on a closed day, but a retry of an old sale still returns it', async () => {
  const { key, admin } = await shop();
  const sale = (extra) => v1('POST', '/v1/sales', { requestId: rid(), sales: [{ externalId: 'E1', lines: [{ sku: 'PEN', qty: 1 }], ...extra }] }, key);
  const first = await sale();
  await ok('closeDay', { counted: '15', box: 'shop' }, admin);
  assert.equal((await v1('POST', '/v1/sales', { requestId: rid(), sales: [{ externalId: 'E2', lines: [{ sku: 'PEN', qty: 1 }] }] }, key)).status, 409);
  assert.equal((await sale()).data.sales[0].uid, first.data.sales[0].uid);
  await ok('reopenDay', { box: 'shop' }, admin);
  assert.equal((await v1('POST', '/v1/sales', { requestId: rid(), sales: [{ externalId: 'E2', lines: [{ sku: 'PEN', qty: 1 }] }] }, key)).status, 200);
});

test('voiding a sale on the web puts the goods back, and the web cannot make a sale itself', async () => {
  const { key, stockOf, admin, staff } = await shop();
  const made = (await v1('POST', '/v1/sales', { requestId: rid(), sales: [{ lines: [{ sku: 'PEN', qty: 3 }, { sku: 'BK1', qty: 2 }] }] }, key)).data.sales[0];
  assert.equal(await stockOf('PEN'), 7);
  assert.equal((await api('voidTxn', { no: made.no, reason: 'x' }, staff)).ok, false);
  const v = await ok('voidTxn', { no: made.no, reason: 'ลูกค้าคืน' }, admin);
  assert.equal(v.cash, -9600);
  assert.equal(await stockOf('PEN'), 10);
  assert.equal(await stockOf('BK1'), 4);
  assert.deepEqual(google.rows('ความเคลื่อนไหวสต็อก').filter((m) => m[4] === 'ยกเลิกขาย').map((m) => [m[3], m[5], m[7]]), [['PEN', 3, 'void:' + made.uid], ['BK1', 2, 'void:' + made.uid]]);
  assert.equal((await api('voidTxn', { no: made.no, reason: 'ซ้ำ' }, admin)).ok, false);
  assert.equal(await stockOf('PEN'), 10);
  assert.equal((await ok('load', {}, admin)).cash.shop, 0);
  assert.equal((await api('addTxn', { type: 'sale', amount: '100' }, admin)).ok, false);
  const month = (await ok('report', { month: new Date().toISOString().slice(0, 7) }, admin));
  assert.ok(month.totals.some((t) => t.key === 'sale' && t.label === 'ขายสินค้า'));
});

test('two sales that race for the last item cannot both succeed', async () => {
  const { key, stockOf } = await shop();
  await v1('POST', '/v1/stock', { requestId: rid(), items: [{ sku: 'PEN', kind: 'count', qty: 1 }] }, key);
  const sale = (id) => v1('POST', '/v1/sales', { requestId: rid(), sales: [{ externalId: id, lines: [{ sku: 'PEN', qty: 1 }] }] }, key);
  beforeCommit = () => sale('other');
  const mine = await sale('mine');
  assert.equal(mine.status, 409);
  assert.equal(await stockOf('PEN'), 0);
  assert.equal(google.rows(SALES).length, 1);
  assert.equal(google.rows(SALES)[0][7], 'อ้างอิง other');
});

test('the API still works with an older script, and refuses cleanly with a very old one', async () => {
  const { key } = await shop();
  const withAdapter = async (n, work) => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url, o) => {
      const res = await realFetch(url, o);
      if (JSON.parse(o.body).op !== 'read') return res;
      const reply = JSON.parse(await res.text());
      reply.data.adapter = n;
      return new Response(JSON.stringify(reply));
    };
    try { return await work(); } finally { globalThis.fetch = realFetch; }
  };
  const v4 = await withAdapter(4, () => v1('GET', '/v1/inventory', undefined, key));
  assert.equal(v4.status, 200);
  assert.equal(v4.data.products.find((p) => p.sku === 'PEN').stock, 10);
  const v3 = await withAdapter(3, () => v1('GET', '/v1/inventory', undefined, key));
  assert.equal(v3.status, 503);
  assert.match(v3.error, /อัปเดต Apps Script/);
});

test('totals by group are calculated by the script, not stored', async () => {
  const { key } = await shop();
  const r = script({ op: 'query', sheet: 'stock', groupBy: 'รหัสสินค้า', sum: 'จำนวน' });
  assert.deepEqual(r.data.groups, { PEN: 10, BK1: 4 });
  assert.deepEqual(script({ op: 'query', sheet: 'stock', where: [['รหัสสินค้า', '=', 'PEN']], groupBy: 'ประเภท', sum: 6 }).data.groups, { 'รับเข้า': 10 });
  assert.equal(script({ op: 'query', sheet: 'stock', groupBy: 'ไม่มี', sum: 'จำนวน' }).ok, false);
  assert.ok(key);
});

/* ---------- เงินสองกล่อง: ร้านค้า และเงินหุ้น ---------- */


test('share money and shop money are two separate boxes', async () => {
  const { admin, staff, txn } = await start();
  await api('addTxn', { type: 'income', amount: '500', note: 'ขายของ' }, staff);
  await txn('buyShare', '100');
  await txn('buyShare', '50');
  let view = await ok('load', {}, admin);
  assert.deepEqual(view.cash, { shop: 50000, shares: 15000 });
  // คืนหุ้นได้ไม่เกินเงินในกล่องหุ้น แม้กล่องร้านค้าจะมีเงินพอ
  const refund = await txn('refundShare', '150.01');
  assert.equal(refund.ok, false);
  const tooMuch = await api('addTxn', { type: 'refundShare', amount: '200', memberId: 'M001' }, staff);
  assert.equal(tooMuch.ok, false);
  assert.match(tooMuch.error, /หุ้น/);
  // ถอนเงินฝากจ่ายจากกล่องร้านค้าเท่านั้น
  await txn('deposit', '20');
  assert.equal((await txn('withdraw', '20')).ok, true);
  view = await ok('load', {}, admin);
  assert.deepEqual(view.cash, { shop: 50000, shares: 15000 });
  const txns = view.todayTxns;
  assert.deepEqual(txns.filter((t) => t.label === 'ซื้อหุ้น').map((t) => t.box), ['shares', 'shares']);
  assert.deepEqual(txns.filter((t) => t.label === 'ฝากเงิน').map((t) => t.box), ['shop']);
});

test('an expense cannot be paid from share money, and a void stays in its own box', async () => {
  const { admin, staff, txn } = await start();
  await txn('buyShare', '100');
  const exp = await api('addTxn', { type: 'expense', amount: '10', note: 'ค่าถุง' }, staff);
  assert.equal(exp.ok, false);
  assert.match(exp.error, /เงินร้านค้า/);
  await api('addTxn', { type: 'income', amount: '30', note: 'ขายของ' }, staff);
  const share = (await ok('load', {}, admin)).todayTxns.find((t) => t.label === 'ซื้อหุ้น');
  const v = await ok('voidTxn', { no: share.no, reason: 'ผิด' }, admin);
  assert.equal(v.box, 'shares');
  assert.deepEqual((await ok('load', {}, admin)).cash, { shop: 3000, shares: 0 });
});

test('each box is counted and closed on its own', async () => {
  const { admin, staff, txn } = await start();
  await txn('buyShare', '100');
  await api('addTxn', { type: 'income', amount: '40', note: 'ขายของ' }, staff);
  assert.equal((await api('closeDay', { counted: '40' }, staff)).ok, false);
  assert.equal((await api('closeDay', { counted: '40', box: 'bank' }, staff)).ok, false);
  const shop = await ok('closeDay', { counted: '40', box: 'shop' }, staff);
  assert.equal(shop.box, 'shop');
  assert.equal(shop.expected, 4000);
  // ปิดกล่องร้านค้าแล้ว ยังซื้อหุ้นได้ แต่รับรายได้ไม่ได้
  assert.equal((await txn('buyShare', '10')).ok, true);
  const blocked = await api('addTxn', { type: 'income', amount: '1', note: 'x' }, staff);
  assert.equal(blocked.ok, false);
  assert.match(blocked.error, /ปิดยอดเงินร้านค้า/);
  const shares = await ok('closeDay', { counted: '109', note: 'ขาด 1 บาท', box: 'shares' }, staff);
  assert.equal(shares.expected, 11000);
  assert.equal(shares.diff, -100);
  assert.equal((await api('closeDay', { counted: '110', box: 'shares' }, staff)).ok, false);
  assert.equal((await txn('buyShare', '10')).ok, false);
  const view = await ok('load', {}, admin);
  assert.equal(view.closed.shop.box, 'shop');
  assert.equal(view.closed.shares.diff, -100);
  assert.deepEqual(view.closings.map((c) => c.box).sort(), ['shares', 'shop']);
  // เปิดวันทีละกล่อง
  assert.equal((await api('reopenDay', { box: 'shares' }, staff)).ok, false);
  await ok('reopenDay', { box: 'shares' }, admin);
  assert.equal((await txn('buyShare', '10')).ok, true);
  assert.equal((await ok('load', {}, admin)).closed.shop.box, 'shop');
  assert.equal((await api('reopenDay', { box: 'shares' }, admin)).ok, false);
  // ยกเลิกรายการต้องเปิดกล่องของรายการนั้น
  const income = (await ok('load', {}, admin)).todayTxns.find((t) => t.label === 'รายรับอื่น');
  assert.equal((await api('voidTxn', { no: income.no, reason: 'x' }, admin)).ok, false);
});

test('old closing rows without a box close both boxes', async () => {
  const { admin, txn } = await start();
  const today = (await ok('load', {}, admin)).today;
  assert.equal(script({ op: 'commit', ops: [{ op: 'append', sheet: 'closings', rows: [[today, '17:00', 0, 0, 0, '', 'เดิม', 'ปิดแล้ว']] }] }).ok, true);
  const view = await ok('load', {}, admin);
  assert.ok(view.closed.shop && view.closed.shares);
  assert.equal((await txn('buyShare', '10')).ok, false);
  assert.equal((await txn('deposit', '10')).ok, false);
  await ok('reopenDay', { box: 'shop' }, admin);
  assert.equal((await txn('deposit', '10')).ok, true);
  assert.equal((await txn('buyShare', '10')).ok, true);
});

test('starting cash can be set for each box, and the monthly report shows both', async () => {
  const { admin, staff } = await start();
  assert.equal((await api('addTxn', { type: 'openingShares', amount: '1000' }, staff)).ok, false);
  await ok('addTxn', { type: 'opening', amount: '300' }, admin);
  await ok('addTxn', { type: 'openingShares', amount: '1000' }, admin);
  assert.deepEqual((await ok('load', {}, admin)).cash, { shop: 30000, shares: 100000 });
  const month = (await ok('load', {}, admin)).today.slice(0, 7);
  const r = await ok('report', { month }, admin);
  assert.deepEqual(r.boxes.shop, { label: 'เงินร้านค้า', before: 0, after: 30000 });
  assert.deepEqual(r.boxes.shares, { label: 'เงินหุ้น', before: 0, after: 100000 });
  assert.equal(r.cashAfter, 130000);
  const types = (await ok('listGroups', {}, admin)).catalog.map((p) => p.key);
  assert.ok(types.includes('txn.openingShares'));
});

/* ---------- คืนหุ้นต้องมีอีกคนอนุมัติ ---------- */

async function refundSetup() {
  const base = await start();
  await base.txn('buyShare', '100');
  const approver = await userWith(base.admin, 'approver', ['refund.approve', 'txn.viewToday']);
  const other = await userWith(base.admin, 'other', ['refund.approve']);
  const ask = (amount, token = base.staff, extra = {}) => api('requestRefund', { memberId: 'M001', amount, note: 'ลาออก', ...extra }, token);
  return { ...base, approver, other, ask };
}

test('a share refund cannot be recorded directly, only requested and then approved by someone else', async () => {
  const { admin, staff, txn, approver, ask } = await refundSetup();
  assert.equal((await txn('refundShare', '40')).ok, false);
  assert.equal((await api('addTxn', { type: 'refundShare', amount: '40', memberId: 'M001' }, admin)).ok, false);
  const asked = await ok('requestRefund', { memberId: 'M001', amount: '40', note: 'ลาออก' }, staff);
  assert.equal(asked.status, 'รออนุมัติ');
  // ขอแล้ว เงินและหุ้นยังไม่เปลี่ยน
  let view = await ok('load', {}, admin);
  assert.deepEqual(view.cash, { shop: 0, shares: 10000 });
  assert.equal(view.members[0].shares, 10000);
  assert.equal(google.rows(SALES).length, 1);
  // คนขอ (แม้เป็นผู้ดูแลระบบ) อนุมัติเองไม่ได้
  const mine = await ok('requestRefund', { memberId: 'M001', amount: '10' }, admin);
  assert.match((await api('decideRefund', { id: mine.id, decision: 'approve' }, admin)).error, /คนเดียวกับผู้ขอ/);
  assert.equal((await api('decideRefund', { id: asked.id, decision: 'approve' }, staff)).ok, false);
  // คนที่ไม่ได้ขอและมีสิทธิ์ อนุมัติได้
  const done = await ok('decideRefund', { id: asked.id, decision: 'approve', note: 'ตรวจแล้ว' }, approver.token);
  assert.equal(done.label, 'คืนหุ้น');
  assert.equal(done.box, 'shares');
  assert.equal(done.by, 'approver');
  assert.match(done.note, /ขอโดย เจ้าหน้าที่ อนุมัติโดย approver/);
  assert.equal(done.request.status, 'อนุมัติแล้ว');
  view = await ok('load', {}, admin);
  assert.deepEqual(view.cash, { shop: 0, shares: 6000 });
  assert.equal(view.members[0].shares, 6000);
  assert.equal((await api('decideRefund', { id: asked.id, decision: 'approve' }, approver.token)).ok, false);
  assert.equal(google.rows(SALES).length, 2);
  const events = google.rows('คำขอคืนหุ้น').filter((r) => r[0] === asked.id).map((r) => [r[1], r[7]]);
  assert.deepEqual(events, [['ขอคืนหุ้น', 'เจ้าหน้าที่'], ['อนุมัติ', 'approver']]);
  assert.equal(google.rows('คำขอคืนหุ้น').find((r) => r[1] === 'อนุมัติ')[9], done.uid);
  assert.equal(script({ op: 'commit', ops: [{ op: 'set', sheet: 'refunds', row: 2, col: 2, values: ['อนุมัติ'] }] }).ok, false);
});

test('a refund request cannot ask for more shares than the member holds, counting requests already waiting', async () => {
  const { ask, staff } = await refundSetup();
  assert.equal((await ask('100.01')).ok, false);
  assert.equal((await ask('60')).ok, true);
  const second = await ask('50');
  assert.equal(second.ok, false);
  assert.match(second.error, /รออนุมัติอยู่/);
  assert.equal((await ask('40')).ok, true);
  assert.equal((await ask('0')).ok, false);
  assert.equal((await ask('5', staff, { memberId: 'M999' })).ok, false);
  assert.equal(google.rows('คำขอคืนหุ้น').length, 2);
});

test('approval re-checks the money and the day, and a rejection needs a reason', async () => {
  const { admin, staff, txn, approver, ask } = await refundSetup();
  const first = await ok('requestRefund', { memberId: 'M001', amount: '80' }, staff);
  // หลังขอ มีการยกเลิกการซื้อหุ้น ทำให้เงินในกล่องหุ้นไม่พอจ่าย
  const buyNo = (await ok('load', {}, admin)).todayTxns.find((t) => t.label === 'ซื้อหุ้น').no;
  await ok('voidTxn', { no: buyNo, reason: 'ผิด' }, admin);
  assert.equal((await api('decideRefund', { id: first.id, decision: 'approve' }, approver.token)).ok, false);
  assert.equal(refundStatus(first.id), 'ขอคืนหุ้น');
  await txn('buyShare', '100');
  await ok('closeDay', { counted: '100', box: 'shares' }, staff);
  assert.match((await api('decideRefund', { id: first.id, decision: 'approve' }, approver.token)).error, /ปิดยอดเงินหุ้น/);
  await ok('reopenDay', { box: 'shares' }, admin);
  assert.equal((await api('decideRefund', { id: first.id, decision: 'reject' }, approver.token)).ok, false);
  assert.equal((await api('decideRefund', { id: first.id, decision: 'maybe' }, approver.token)).ok, false);
  const no = await ok('decideRefund', { id: first.id, decision: 'reject', note: 'ยังไม่ครบกำหนด' }, approver.token);
  assert.equal(no.status, 'ไม่อนุมัติ');
  assert.equal(refundStatus(first.id), 'ไม่อนุมัติ');
  assert.equal((await api('decideRefund', { id: first.id, decision: 'approve' }, approver.token)).ok, false);
  assert.deepEqual((await ok('load', {}, admin)).cash, { shop: 0, shares: 10000 });
  assert.ok(ask);
});
const refundStatus = (id) => google.rows('คำขอคืนหุ้น').filter((r) => r[0] === id).at(-1)[1];

test('a request can be cancelled only by the person who made it, and each person sees the right list', async () => {
  const { admin, staff, approver, other, ask } = await refundSetup();
  const mine = (await ask('10')).data;
  const adminAsk = await ok('requestRefund', { memberId: 'M001', amount: '20' }, admin);
  assert.equal((await api('cancelRefund', { id: mine.id }, approver.token)).ok, false);
  assert.equal((await api('cancelRefund', { id: mine.id }, admin)).ok, false);
  assert.equal((await ok('load', {}, staff)).refunds.map((r) => r.id).join(), mine.id);
  assert.deepEqual((await ok('load', {}, approver.token)).refunds.map((r) => r.id).sort(), [mine.id, adminAsk.id].sort());
  assert.deepEqual((await ok('load', {}, other.token)).refunds.length, 2);
  assert.equal((await ok('cancelRefund', { id: mine.id }, staff)).status, 'ยกเลิกแล้ว');
  assert.equal((await api('cancelRefund', { id: mine.id }, staff)).ok, false);
  assert.equal((await api('decideRefund', { id: mine.id, decision: 'approve' }, approver.token)).ok, false);
  const view = await ok('load', {}, approver.token);
  assert.deepEqual(view.refunds.map((r) => [r.id, r.status]), [[adminAsk.id, 'รออนุมัติ'], [mine.id, 'ยกเลิกแล้ว']]);
  // คนที่ไม่เกี่ยวข้องไม่เห็นและทำไม่ได้
  const viewer = await userWith(admin, 'viewer', ['report.view']);
  assert.deepEqual((await ok('load', {}, viewer.token)).refunds, []);
  for (const action of ['requestRefund', 'cancelRefund', 'decideRefund']) assert.equal((await api(action, { id: mine.id, memberId: 'M001', amount: '1' }, viewer.token)).ok, false, action);
});

test('two approvers cannot both approve the same request, and a repeated tap approves once', async () => {
  const { staff, approver, other, ask } = await refundSetup();
  const req = (await ask('30')).data;
  const id = randomUUID();
  const first = await api('decideRefund', { id: req.id, decision: 'approve' }, approver.token, id);
  const again = await api('decideRefund', { id: req.id, decision: 'approve' }, approver.token, id);
  assert.equal(first.data.no, again.data.no);
  assert.equal((await api('decideRefund', { id: req.id, decision: 'approve' }, other.token)).ok, false);
  assert.equal(google.rows(SALES).filter((t) => t[3] === 'คืนหุ้น').length, 1);
  assert.ok(staff);
});

test('refund requests and decisions are in the request log with the people involved', async () => {
  const { approver, ask } = await refundSetup();
  const req = (await ask('25')).data;
  await ok('decideRefund', { id: req.id, decision: 'approve' }, approver.token);
  const rows = google.rows(LOG);
  assert.match(rows.find((r) => r[6] === 'requestRefund')[12], /ขอคืนหุ้น: M001 25\.00 บาท/);
  const decide = rows.find((r) => r[6] === 'decideRefund');
  assert.equal(decide[3], 'approver');
  assert.match(decide[12], /อนุมัติคืนหุ้น: M001 25\.00 บาท \/ ขอโดย เจ้าหน้าที่/);
  assert.match(decide[10], UUID);
});

/* ---------- ร้านค้าที่หน้าเว็บ ---------- */

async function webShop() {
  const base = await start();
  const key = (await ok('createApiKey', { name: 'ตั้งต้น', scopes: ['products.write', 'stock.write'] }, base.admin)).key;
  await v1('POST', '/v1/products', { requestId: rid(), products: [{ sku: 'PEN', name: 'ปากกา', price: '15' }, { sku: 'BK1', name: 'สมุด', price: '25.5' }] }, key);
  await v1('POST', '/v1/stock', { requestId: rid(), items: [{ sku: 'PEN', kind: 'receive', qty: 10 }, { sku: 'BK1', kind: 'receive', qty: 4 }] }, key);
  const seller = await userWith(base.admin, 'seller', ['shop.sell', 'shop.view']);
  const keeper = await userWith(base.admin, 'keeper', ['shop.stock', 'shop.products', 'shop.view']);
  return { ...base, seller, keeper };
}

test('shop permissions are separate: view, sell, stock, products', async () => {
  const { admin, staff, seller, keeper } = await webShop();
  const stockOf = async (token, sku) => (await ok('inventory', {}, token)).products.find((p) => p.sku === sku).stock;
  assert.equal((await api('inventory', {}, staff)).ok, false);
  const inv = await ok('inventory', {}, seller.token);
  assert.deepEqual(inv.products.map((p) => [p.sku, p.price, p.stock]), [['PEN', 15, 10], ['BK1', 25.5, 4]]);
  // คนขายขายได้ แต่รับของ แก้ราคา แก้สต็อกไม่ได้
  const sold = await ok('sellItems', { lines: [{ sku: 'PEN', qty: 2 }, { sku: 'BK1', qty: 1 }] }, seller.token);
  assert.equal(sold.sales[0].amount, 55.5);
  assert.match(sold.sales[0].uid, UUID);
  assert.equal(await stockOf(seller.token, 'PEN'), 8);
  assert.equal((await ok('load', {}, admin)).cash.shop, 5550);
  assert.equal(google.rows(SALES).at(-1)[8], 'seller');
  assert.equal((await api('saveStock', { items: [{ sku: 'PEN', kind: 'receive', qty: 5 }] }, seller.token)).ok, false);
  assert.equal((await api('saveProducts', { products: [{ sku: 'PEN', price: '1' }] }, seller.token)).ok, false);
  // คนดูแลสต็อกรับของและแก้ราคาได้ แต่ขายไม่ได้
  assert.equal((await api('sellItems', { lines: [{ sku: 'PEN', qty: 1 }] }, keeper.token)).ok, false);
  await ok('saveStock', { items: [{ sku: 'PEN', kind: 'receive', qty: 5 }, { sku: 'BK1', kind: 'count', qty: 2 }] }, keeper.token);
  assert.equal(await stockOf(keeper.token, 'PEN'), 13);
  assert.equal(await stockOf(keeper.token, 'BK1'), 2);
  await ok('saveProducts', { products: [{ sku: 'PEN', price: '20' }, { sku: 'NEW', name: 'ยางลบ', price: '5' }] }, keeper.token);
  assert.deepEqual((await ok('inventory', {}, seller.token)).products.map((p) => [p.sku, p.price]), [['PEN', 20], ['BK1', 25.5], ['NEW', 5]]);
  assert.equal((await ok('sellItems', { lines: [{ sku: 'PEN', qty: 1 }] }, seller.token)).sales[0].amount, 20);
  // บันทึกคำขอเก็บรหัสรายการของการขาย
  const log = google.rows(LOG).filter((r) => r[6] === 'sellItems' && r[7] === 'สำเร็จ');
  assert.equal(log.length, 2);
  assert.match(log[0][10], UUID);
});

test('web sales follow the same rules as the API: server price, stock, closed day, one save', async () => {
  const { admin, seller } = await webShop();
  const before = google.rows(SALES).length;
  assert.equal((await api('sellItems', { lines: [{ sku: 'PEN', qty: 11 }] }, seller.token)).ok, false);
  assert.equal((await api('sellItems', { lines: [{ sku: 'PEN', qty: 1, price: 0.01 }, { sku: 'NOPE', qty: 1 }] }, seller.token)).ok, false);
  assert.equal((await api('sellItems', { lines: [] }, seller.token)).ok, false);
  assert.equal((await api('sellItems', { lines: [{ sku: 'PEN', qty: 1 }], memberId: 'M999' }, seller.token)).ok, false);
  assert.equal(google.rows(SALES).length, before);
  const id = randomUUID();
  const one = await api('sellItems', { lines: [{ sku: 'PEN', qty: 1, price: 0.01, amount: 1 }], memberId: 'M001' }, seller.token, id);
  const same = await api('sellItems', { lines: [{ sku: 'PEN', qty: 1, price: 0.01, amount: 1 }], memberId: 'M001' }, seller.token, id);
  assert.equal(one.data.sales[0].amount, 15);
  assert.equal(same.data.sales[0].no, one.data.sales[0].no);
  assert.equal(google.rows(SALES).length, before + 1);
  assert.equal(google.rows(SALES).at(-1)[4], 'M001');
  await ok('closeDay', { counted: '15', box: 'shop' }, admin);
  assert.match((await api('sellItems', { lines: [{ sku: 'PEN', qty: 1 }] }, seller.token)).error, /ปิดยอดเงินร้านค้า/);
  // ปิดยอดกล่องร้านค้าแล้ว ยังขอคืนหุ้นและซื้อหุ้นได้ตามกล่องเงินหุ้น
  assert.equal((await api('addTxn', { type: 'buyShare', amount: '10', memberId: 'M001' }, admin)).ok, true);
});

test('a new schema column or sheet for the shop appears without touching the script', async () => {
  const { admin } = await webShop();
  assert.deepEqual(google.sheets.get('สินค้า').cells[0].slice(0, 3), ['รหัสสินค้า', 'ชื่อสินค้า', 'ราคา']);
  assert.ok(google.props.get('schema:products') && google.props.get('schema:stock') && google.props.get('schema:refunds'));
  assert.equal((await ok('verifyLog', {}, admin)).ok, true);
});


/* ---------- บันทึก: รายละเอียดดิบ และรายละเอียดอ่านง่าย แยกคอลัมน์ ---------- */

test('the log keeps raw request data and a human-readable message in separate columns', async () => {
  const { admin, staff, txn } = await start();
  const head = google.sheets.get(LOG).cells[0];
  assert.deepEqual([head[8], head[11], head[12]], ['รายละเอียด', 'ลายเซ็นต่อเนื่อง', 'รายละเอียดอ่านง่าย']);
  const dep = (await txn('deposit', '50')).data;
  await ok('voidTxn', { no: dep.no, reason: 'ใส่ผิด' }, admin);
  await api('voidTxn', { no: dep.no, reason: 'ซ้ำ' }, staff);
  await api('login', { name: 'ครู', pin: '000001' });
  const rows = google.rows(LOG);
  const last = (action, outcome) => rows.filter((r) => r[6] === action && r[7] === outcome).at(-1);
  // สำเร็จ: ดิบ = ค่าที่ส่งมา อ่านง่าย = สิ่งที่เกิดขึ้น
  const voided = last('voidTxn', 'สำเร็จ');
  assert.equal(voided[8], JSON.stringify({ no: dep.no, reason: 'ใส่ผิด' }));
  assert.equal(voided[12], `ยกเลิกรายการ: ${dep.no} / ใส่ผิด`);
  assert.ok(!voided[8].includes('ยกเลิกรายการ:'));
  // ถูกปฏิเสธ: ดิบยังเป็นค่าที่ส่งมา เหตุผลอยู่ในช่องอ่านง่าย
  const denied = last('voidTxn', 'ไม่มีสิทธิ์');
  assert.equal(denied[8], JSON.stringify({ no: dep.no, reason: 'ซ้ำ' }));
  assert.match(denied[12], /ไม่มีสิทธิ์/);
  const badLogin = last('login', 'ถูกปฏิเสธ');
  assert.equal(badLogin[8], JSON.stringify({ name: 'ครู' }));
  assert.match(badLogin[12], /ชื่อหรือรหัสไม่ถูกต้อง/);
  // ไม่มี PIN ในช่องไหนเลย และลายเซ็นคลุมทั้งสองช่อง
  assert.ok(!JSON.stringify(rows).includes('000001'));
  assert.equal((await ok('verifyLog', {}, admin)).ok, true);
  const cells = google.sheets.get(LOG).cells;
  const at = cells.findIndex((r) => r[6] === 'voidTxn' && r[7] === 'สำเร็จ');
  cells[at][12] = 'ข้อความที่ถูกแก้';
  assert.deepEqual({ ok: (await ok('verifyLog', {}, admin)).ok, badRow: (await ok('verifyLog', {}, admin)).badRow }, { ok: false, badRow: at + 1 });
  cells[at][12] = `ยกเลิกรายการ: ${dep.no} / ใส่ผิด`;
  cells[at][8] = '{}';
  assert.equal((await ok('verifyLog', {}, admin)).ok, false);
  // log viewer returns both
  const row = (await ok('activityLog', { limit: 1 }, admin)).rows[0];
  assert.ok('human' in row && 'detail' in row);
});

test('a log that already has rows in the old 12-column layout gets the new column and still verifies', async () => {
  const { admin, staff, txn } = await start();
  // จำลองรุ่นก่อนหน้า: แผ่นบันทึก 12 คอลัมน์ ลายเซ็นอยู่คอลัมน์สุดท้าย
  const sheet = google.sheets.get(LOG);
  const realFetch = globalThis.fetch;
  google.sheets.delete(LOG);
  google.props.delete('schema:activity');
  google.props.delete('schemaHash');
  const v1Def = { name: LOG, head: ['รหัสบันทึก (UUID)', 'วันที่', 'เวลา', 'ผู้ใช้', 'ประเภทบัญชี', 'ที่อยู่ IP', 'การกระทำ', 'ผลลัพธ์', 'รายละเอียด', 'รหัสคำขอ', 'รหัสรายการ (UUID)', 'ลายเซ็นต่อเนื่อง'], numeric: [], timeCols: [2], chain: true, lazy: true };
  assert.equal(script({ op: 'migrate', sheets: { activity: v1Def } }).ok, true);
  globalThis.fetch = async (url, o) => {
    const res = await realFetch(url, o);
    if (!['read', 'info'].includes(JSON.parse(o.body).op)) return res;
    const reply = JSON.parse(await res.text());
    reply.data.adapter = 5;
    return new Response(JSON.stringify(reply));
  };
  await txn('deposit', '10', staff);
  await ok('load', {}, admin);
  globalThis.fetch = realFetch;
  assert.equal(google.sheets.get(LOG).cells[0].length, 12);
  const oldRows = google.rows(LOG).length;
  assert.ok(oldRows >= 2 && google.rows(LOG).every((r) => r.length === 12));
  assert.equal(script({ op: 'verify', sheet: 'activity' }).data.ok, true);
  // รุ่นใหม่ ส่งแผนผังใหม่ให้เอง คอลัมน์ที่ 13 เพิ่มต่อท้าย แถวเก่าไม่ถูกแตะ
  await txn('deposit', '20', staff);
  const cells = google.sheets.get(LOG).cells;
  assert.equal(cells[0][12], 'รายละเอียดอ่านง่าย');
  assert.equal(cells[1].length, 12);
  assert.equal(cells.at(-1).length, 13);
  assert.equal(cells.at(-1)[6], 'addTxn');
  assert.ok(cells.at(-1)[11]);
  const countBefore = google.rows(LOG).length;
  const checked = await ok('verifyLog', {}, admin);
  assert.equal(checked.ok, true);
  assert.equal(checked.total, countBefore);
  assert.ok(sheet);
});

test('a Worker talking to an older script keeps the old 12-column layout and never sends the new column', async () => {
  const { admin, staff, txn } = await start();
  google.sheets.delete(LOG);
  google.props.delete('schema:activity');
  google.props.delete('schemaHash');
  const realFetch = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (url, o) => {
    const body = JSON.parse(o.body);
    if (body.op === 'migrate') sent.push(body.sheets.activity.head.length);
    if (body.op === 'commit') for (const op of body.ops) if (op.sheet === 'activity') sent.push(op.rows[0].length);
    const res = await realFetch(url, o);
    if (!['read', 'info'].includes(body.op)) return res;
    const reply = JSON.parse(await res.text());
    reply.data.adapter = 5;
    return new Response(JSON.stringify(reply));
  };
  await txn('deposit', '10', staff);
  await api('voidTxn', { no: 'x', reason: 'x' }, staff);
  globalThis.fetch = realFetch;
  assert.ok(sent.length >= 3 && sent.every((n) => n === 12), JSON.stringify(sent));
  assert.equal(google.sheets.get(LOG).cells[0].length, 12);
  const denied = google.rows(LOG).find((r) => r[7] === 'ไม่มีสิทธิ์');
  assert.match(denied[8], /\{"no":"x"[^}]*\} ?|ไม่มีสิทธิ์/);
  assert.ok(denied[8].includes('"no":"x"') && denied[8].includes('ไม่มีสิทธิ์'));
  assert.equal(script({ op: 'verify', sheet: 'activity' }).data.ok, true);
  assert.ok(admin);
});

/* ---------- ความปลอดภัยพื้นฐาน ---------- */

const legacyHash = (pin, salt) => {
  let out = salt + pin;
  for (let i = 0; i < 100; i++) out = createHmac('sha256', salt).update(out).digest('base64');
  return out;
};

test('PINs are stored with a salted slow hash, and old hashes upgrade on a correct login', async () => {
  const { admin } = await start();
  const stored = (name) => JSON.parse(google.props.get('user:' + name));
  assert.match(stored('เจ้าหน้าที่').hash, /^v2:/);
  assert.notEqual(stored('เจ้าหน้าที่').hash, stored('ครู').hash);
  assert.ok(!JSON.stringify([...google.props]).includes('739104'));
  // ผู้ใช้เดิมที่ยังเป็นแฮชรุ่นแรก
  const old = { ...stored('เจ้าหน้าที่'), hash: legacyHash('739104', stored('เจ้าหน้าที่').salt) };
  google.props.set('user:เจ้าหน้าที่', JSON.stringify(old));
  assert.equal((await api('login', { name: 'เจ้าหน้าที่', pin: '000001' })).ok, false);
  assert.equal(stored('เจ้าหน้าที่').hash, old.hash);
  const session = await ok('login', { name: 'เจ้าหน้าที่', pin: '739104' });
  assert.match(stored('เจ้าหน้าที่').hash, /^v2:/);
  assert.equal(stored('เจ้าหน้าที่').salt, old.salt);
  // เข้าสู่ระบบอีกครั้งและเซสชันที่ได้มาก่อนหน้านั้นใช้ได้ต่อ
  assert.equal((await api('load', {}, session.token)).ok, true);
  assert.equal((await api('login', { name: 'เจ้าหน้าที่', pin: '739104' })).ok, true);
  assert.equal((await api('login', { name: 'เจ้าหน้าที่', pin: '000001' })).ok, false);
  // เปลี่ยน PIN และตั้ง PIN ให้ผู้อื่น ได้รุ่นใหม่
  await ok('changePin', { current: '739104', pin: '918273' }, session.token);
  assert.match(stored('เจ้าหน้าที่').hash, /^v2:/);
  assert.equal((await api('login', { name: 'เจ้าหน้าที่', pin: '918273' })).ok, true);
  await ok('saveUser', { name: 'คนใหม่', pin: '846372' }, admin);
  assert.match(stored('คนใหม่').hash, /^v2:/);
});

test('a login for a name that does not exist does the same PIN work, so timing does not reveal real names', async () => {
  await start();
  const original = crypto.subtle.deriveBits.bind(crypto.subtle);
  let calls = 0;
  Object.defineProperty(crypto.subtle, 'deriveBits', { configurable: true, value: (...args) => { calls++; return original(...args); } });
  try {
    await api('login', { name: 'ครู', pin: '000001' });
    const real = calls;
    calls = 0;
    await api('login', { name: 'ไม่มีผู้ใช้นี้', pin: '000001' });
    assert.equal(real, 1);
    assert.equal(calls, 1);
  } finally { delete crypto.subtle.deriveBits; }
});

test('API responses are not cached or sniffed, and the site sends strict browser security headers', async () => {
  const res = await worker.fetch(new Request('https://site.example/api', { method: 'POST', body: JSON.stringify({ action: 'nothing' }) }), env);
  assert.equal(res.headers.get('Cache-Control'), 'no-store');
  assert.equal(res.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.equal(res.headers.get('Referrer-Policy'), 'no-referrer');
  const v1res = await worker.fetch(new Request('https://site.example/v1/inventory'), env);
  assert.equal(v1res.headers.get('X-Content-Type-Options'), 'nosniff');
  const headers = readFileSync(new URL('../_headers', import.meta.url), 'utf8');
  for (const needle of ["default-src 'none'", "script-src 'self'", "frame-ancestors 'none'", "form-action 'none'", 'X-Content-Type-Options: nosniff',
    'X-Frame-Options: DENY', 'Referrer-Policy: no-referrer', 'Permissions-Policy: camera=(self)', 'Strict-Transport-Security', 'Cross-Origin-Opener-Policy: same-origin']) {
    assert.ok(headers.includes(needle), needle);
  }
  assert.ok(!/unsafe-inline|unsafe-eval/.test(headers));
  // หน้าเว็บไม่มีสคริปต์หรือสไตล์ฝังในหน้า จึงใช้นโยบายเข้มนี้ได้
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.ok(!/<script(?![^>]*\bsrc=)[^>]*>/i.test(html) && !/<style/i.test(html) && !/\sstyle=/i.test(html) && !/\son[a-z]+=/i.test(html));
});


/* ---------- ร้านค้า: ยอดซื้อของสมาชิก ซื้อสินค้าเข้า จุดสั่งซื้อ รายงาน ---------- */

test('each member sees and the staff see the total they bought from the shop, minus voided sales', async () => {
  const { admin, key, stockOf } = await shop();
  await ok('createMemberAccounts', {}, admin);
  const sale = (lines, memberId) => v1('POST', '/v1/sales', { requestId: rid(), sales: [{ lines, memberId }] }, key).then((r) => r.data.sales[0]);
  await sale([{ sku: 'PEN', qty: 2 }], 'M001');
  const second = await sale([{ sku: 'BK1', qty: 1 }], 'M001');
  await sale([{ sku: 'PEN', qty: 1 }]);
  const members = () => ok('load', {}, admin).then((v) => v.members);
  assert.equal((await members())[0].purchases, 5550);
  await ok('voidTxn', { no: second.no, reason: 'คืนสินค้า' }, admin);
  assert.equal((await members())[0].purchases, 3000);
  assert.equal(await stockOf('BK1'), 4);
  const mine = await ok('login', { name: 'M001', pin: google.props.get('user:M001') && (await ok('saveMemberLogin', { id: 'M001', pin: '615273' }, admin), '615273') });
  const home = await ok('load', {}, mine.token);
  assert.equal(home.member.purchases, 3000);
  await ok('setPermissions', { name: 'M001', groupId: '', perms: ['self.history'] }, admin);
  assert.equal((await ok('load', {}, mine.token)).member.purchases, undefined);
});

test('buying stock for the shop can be paid in the same save, and only with permission and enough cash', async () => {
  const { admin, key, stockOf, staff } = await shop();
  await ok('addTxn', { type: 'opening', amount: '100' }, admin);
  const payKey = (await ok('createApiKey', { name: 'จัดซื้อ', scopes: ['stock.write', 'purchases.write', 'inventory.read'] }, admin)).key;
  const buyBody = (cost, id = rid()) => ({ requestId: id, items: [{ sku: 'PEN', kind: 'receive', qty: 10, cost }] });
  // กุญแจที่ไม่มีสิทธิ์จ่ายเงิน ส่งค่าซื้อมาไม่ได้
  assert.equal((await v1('POST', '/v1/stock', buyBody('50'), key)).status, 403);
  assert.equal(await stockOf('PEN'), 10);
  const id = rid();
  const paid = await v1('POST', '/v1/stock', buyBody('60', id), payKey);
  assert.equal(paid.status, 200);
  assert.equal(paid.data.items[0].paid, 60);
  assert.match(paid.data.items[0].uid, UUID);
  assert.equal(await stockOf('PEN'), 20);
  assert.equal((await ok('load', {}, admin)).cash.shop, 4000);
  const expense = google.rows(SALES).at(-1);
  assert.deepEqual([expense[3], expense[7], expense[8], expense[9]], ['รายจ่าย', 'ซื้อสินค้า PEN × 10', 'key:จัดซื้อ', -60]);
  const move = google.rows('ความเคลื่อนไหวสต็อก').at(-1);
  assert.deepEqual([move[4], move[5], move[6], move[7]], ['รับเข้า', 10, 6, id]);
  assert.match(move[9], /ซื้อ เลขที่ 2569-0002/);
  // เงินไม่พอ หรือกล่องปิดยอดแล้ว ไม่บันทึกอะไรเลย
  const before = [google.rows(SALES).length, google.rows('ความเคลื่อนไหวสต็อก').length];
  assert.equal((await v1('POST', '/v1/stock', buyBody('500'), payKey)).status, 409);
  assert.equal((await v1('POST', '/v1/stock', buyBody('0'), payKey)).status, 400);
  await ok('closeDay', { counted: '40', box: 'shop' }, admin);
  assert.equal((await v1('POST', '/v1/stock', buyBody('1'), payKey)).status, 409);
  assert.deepEqual([google.rows(SALES).length, google.rows('ความเคลื่อนไหวสต็อก').length], before);
  await ok('reopenDay', { box: 'shop' }, admin);
  // ส่งซ้ำด้วย requestId เดิม แม้แคชหมดอายุแล้ว ก็ไม่รับของซ้ำและไม่จ่ายเงินซ้ำ
  google.context.CacheService.getScriptCache().remove(`req:api:${payKey.slice(5, 13)}:${id}`);
  const again = await v1('POST', '/v1/stock', buyBody('60', id), payKey);
  assert.deepEqual(again.data, { items: [], repeated: true });
  assert.equal(await stockOf('PEN'), 20);
  assert.equal(google.rows(SALES).length, before[0]);
  // หน้าเว็บ: ต้องมีสิทธิ์รายจ่ายถึงจะใส่ค่าซื้อได้
  const keeper = await userWith(admin, 'keeper2', ['shop.stock', 'shop.view']);
  assert.equal((await api('saveStock', { items: [{ sku: 'PEN', kind: 'receive', qty: 1, cost: '5' }] }, keeper.token)).ok, false);
  assert.equal((await api('saveStock', { items: [{ sku: 'PEN', kind: 'receive', qty: 1 }] }, keeper.token)).ok, true);
  await keeper.set(['shop.stock', 'shop.view', 'txn.expense']);
  assert.equal((await api('saveStock', { items: [{ sku: 'PEN', kind: 'receive', qty: 2, cost: '5' }] }, keeper.token)).ok, true);
  assert.equal((await ok('load', {}, admin)).cash.shop, 3500);
  assert.ok(staff);
});

test('a product can have a reorder level, and low stock shows in the inventory and the monthly report', async () => {
  const { admin, key, stockOf } = await shop();
  await v1('POST', '/v1/products', { requestId: rid(), products: [{ sku: 'PEN', reorder: 8 }, { sku: 'BK1', reorder: 0 }] }, key);
  assert.equal(google.rows('สินค้า')[0][8], 8);
  const low = async () => (await v1('GET', '/v1/inventory', undefined, key)).data.products.filter((p) => p.low).map((p) => p.sku);
  assert.deepEqual(await low(), []);
  await v1('POST', '/v1/sales', { requestId: rid(), sales: [{ lines: [{ sku: 'PEN', qty: 3 }] }] }, key);
  assert.equal(await stockOf('PEN'), 7);
  assert.deepEqual(await low(), ['PEN']);
  assert.equal((await v1('POST', '/v1/products', { requestId: rid(), products: [{ sku: 'PEN', reorder: -1 }] }, key)).status, 400);
  const month = (await ok('load', {}, admin)).today.slice(0, 7);
  const rep = (await ok('report', { month }, admin)).shop;
  assert.deepEqual(rep.lowStock, [{ sku: 'PEN', name: 'ปากกา', stock: 7, reorder: 8 }]);
});

test('the monthly report has a shop section: sales, purchases, best sellers', async () => {
  const { admin, key } = await shop();
  await ok('addTxn', { type: 'opening', amount: '500' }, admin);
  const payKey = (await ok('createApiKey', { name: 'จัดซื้อ', scopes: ['stock.write', 'purchases.write'] }, admin)).key;
  await v1('POST', '/v1/stock', { requestId: rid(), items: [{ sku: 'PEN', kind: 'receive', qty: 20, cost: '200' }] }, payKey);
  const sale = (lines) => v1('POST', '/v1/sales', { requestId: rid(), sales: [{ lines }] }, key).then((r) => r.data.sales[0]);
  await sale([{ sku: 'PEN', qty: 4 }, { sku: 'BK1', qty: 1 }]);
  const cancelled = await sale([{ sku: 'BK1', qty: 2 }]);
  await sale([{ sku: 'PEN', qty: 1 }]);
  await ok('voidTxn', { no: cancelled.no, reason: 'คืน' }, admin);
  const month = (await ok('load', {}, admin)).today.slice(0, 7);
  const r = await ok('report', { month }, admin);
  assert.deepEqual(r.shop.sales, { count: 2, total: 10050, transfer: 0 });
  assert.equal(r.shop.purchases, 20000);
  assert.deepEqual(r.shop.topProducts, [{ sku: 'PEN', name: 'ปากกา', sold: 5 }, { sku: 'BK1', name: 'สมุด', sold: 1 }]);
  assert.deepEqual(r.shop.lowStock, []);
  assert.equal(r.net, 10050 - 20000);
});

test('with no products yet, the report has no shop section', async () => {
  const { admin } = await start();
  const month = (await ok('load', {}, admin)).today.slice(0, 7);
  assert.equal((await ok('report', { month }, admin)).shop, null);
});

test('sellers get the member names for a sale (no balances), and the sale is tied to the member', async () => {
  const { seller, keeper, admin } = await webShop();
  const inv = await ok('inventory', {}, seller.token);
  assert.deepEqual(inv.members, [{ id: 'M001', name: 'สมมติ หนึ่ง', room: 'ป.5/1' }]);
  assert.ok(!JSON.stringify(inv.members).includes('savings'));
  assert.deepEqual((await ok('inventory', {}, keeper.token)).members, []);
  const sold = await ok('sellItems', { lines: [{ sku: 'PEN', qty: 1 }], memberId: 'M001' }, seller.token);
  assert.equal(google.rows(SALES).at(-1)[4], 'M001');
  assert.equal((await ok('load', {}, admin)).members[0].purchases, 1500);
  assert.ok(sold);
});

/* ---------- ผู้ดูแลระบบเปิด/ปิดฟีเจอร์ ---------- */

const setFeature = (key, enabled, token) => api('setFeature', { key, enabled }, token);

test('only an admin can switch features, everything starts on, and the choice is stored and logged', async () => {
  const { admin, staff } = await start();
  const list = (await ok('listFeatures', {}, admin)).features;
  assert.deepEqual(list.map((f) => [f.key, f.enabled]), [['savings', true], ['shares', true], ['shop', true], ['api', true], ['webhooks', true], ['requisition', true], ['export', true], ['statement', true], ['denominations', true], ['yearEnd', true], ['requisitionClearing', true], ['shareChart', true], ['dayReport', true], ['reorderList', true], ['profit', true], ['discounts', true], ['alerts', true], ['sessions', true], ['autoUpdate', true], ['memberLogin', true]]);
  assert.ok(list.every((f) => f.label && f.description));
  assert.equal((await api('listFeatures', {}, staff)).ok, false);
  assert.equal((await setFeature('shop', false, staff)).ok, false);
  const helper = await userWith(admin, 'mgr2', ['users.manage']);
  assert.equal((await setFeature('shop', false, helper.token)).ok, false);
  assert.equal((await setFeature('nonsense', false, admin)).ok, false);
  const off = await ok('setFeature', { key: 'shop', enabled: false }, admin);
  assert.equal(off.features.find((f) => f.key === 'shop').enabled, false);
  assert.deepEqual(JSON.parse(google.props.get('feature:shop')), { key: 'shop', enabled: false, by: 'ครู', at: (await ok('load', {}, admin)).today });
  assert.equal((await ok('load', {}, admin)).features.shop, false);
  assert.match(google.rows(LOG).filter((r) => r[6] === 'setFeature').at(-1)[12], /ปิดฟีเจอร์: ร้านค้า/);
  await ok('setFeature', { key: 'shop', enabled: true }, admin);
  assert.equal((await ok('load', {}, admin)).features.shop, true);
});

test('with savings off, deposits and withdrawals are refused but a mistaken entry can still be voided', async () => {
  const { admin, txn } = await start();
  const dep = (await txn('deposit', '50')).data;
  assert.match((await setFeature('savings', false, admin)).error, /ต้องถอนให้หมด/);
  await ok('voidTxn', { no: dep.no, reason: 'ผิด' }, admin);
  await ok('setFeature', { key: 'savings', enabled: false }, admin);
  for (const type of ['deposit', 'withdraw']) {
    const r = await txn(type, '1');
    assert.equal(r.ok, false);
    assert.match(r.error, /เงินฝากสมาชิก.*ถูกปิดใช้งาน/);
  }
  assert.equal((await api('addTxn', { type: 'income', amount: '5', note: 'ขาย' }, admin)).ok, true);
  assert.equal((await txn('buyShare', '10')).ok, true);
  // เปิดกลับมาใช้ได้ทันที
  await ok('setFeature', { key: 'savings', enabled: true }, admin);
  assert.equal((await txn('deposit', '1')).ok, true);
});

test('shares can only be switched off once no shares, share cash or refund requests remain', async () => {
  const { admin, staff, txn } = await start();
  await txn('buyShare', '100');
  assert.match((await setFeature('shares', false, admin)).error, /ยังมีหุ้น/);
  const asked = await ok('requestRefund', { memberId: 'M001', amount: '100' }, staff);
  assert.match((await setFeature('shares', false, admin)).error, /ยังมีหุ้น/);
  await ok('decideRefund', { id: asked.id, decision: 'approve' }, admin);
  assert.deepEqual((await ok('load', {}, admin)).cash, { shop: 0, shares: 0 });
  await txn('buyShare', '10');
  const second = await ok('requestRefund', { memberId: 'M001', amount: '10' }, staff);
  assert.match((await setFeature('shares', false, admin)).error, /ยังมีหุ้น|รออนุมัติ/);
  await ok('cancelRefund', { id: second.id }, staff);
  const bought = (await ok('load', {}, admin)).todayTxns.filter((t) => t.label === 'ซื้อหุ้น')[0];
  await ok('voidTxn', { no: bought.no, reason: 'ผิด' }, admin);
  await ok('setFeature', { key: 'shares', enabled: false }, admin);
  for (const type of ['buyShare', 'openingShares']) assert.equal((await api('addTxn', { type, amount: '1', memberId: 'M001' }, admin)).ok, false, type);
  for (const action of ['requestRefund', 'decideRefund']) assert.equal((await api(action, { memberId: 'M001', amount: '1', id: asked.id, decision: 'approve' }, admin)).ok, false, action);
  assert.equal((await txn('deposit', '5')).ok, true);
});

test('with the shop off, the web shop, the shop API and sales all stop, while keys can still be listed and removed', async () => {
  const { admin, key, seller, stockOf } = await shop().then(async (b) => ({ ...b, seller: await userWith(b.admin, 'seller3', ['shop.sell', 'shop.view']) }));
  const sale = () => v1('POST', '/v1/sales', { requestId: rid(), sales: [{ lines: [{ sku: 'PEN', qty: 1 }] }] }, key);
  assert.equal((await sale()).status, 200);
  await ok('setFeature', { key: 'shop', enabled: false }, admin);
  assert.equal((await api('inventory', {}, seller.token)).ok, false);
  assert.equal((await api('sellItems', { lines: [{ sku: 'PEN', qty: 1 }] }, seller.token)).ok, false);
  assert.equal((await api('saveStock', { items: [{ sku: 'PEN', kind: 'receive', qty: 1 }] }, admin)).ok, false);
  assert.equal((await api('saveProducts', { products: [{ sku: 'PEN', price: '1' }] }, admin)).ok, false);
  for (const [method, path, body] of [['GET', '/v1/inventory'], ['POST', '/v1/sales', { requestId: rid(), sales: [{ lines: [{ sku: 'PEN', qty: 1 }] }] }]]) {
    const r = await v1(method, path, body, key);
    assert.equal(r.status, 503, path);
    assert.match(r.error, /ร้านค้า/);
  }
  assert.equal(google.rows(SALES).length, 1);
  assert.equal((await ok('listApiKeys', {}, admin)).keys.length, 1);
  await ok('setFeature', { key: 'shop', enabled: true }, admin);
  assert.equal((await sale()).status, 200);
  assert.equal(await stockOf('PEN'), 8);
});

test('with the API off, keys keep their records but nothing gets in, and no new key can be made', async () => {
  const { admin, key } = await shop();
  await ok('setFeature', { key: 'api', enabled: false }, admin);
  const r = await v1('GET', '/v1/inventory', undefined, key);
  assert.equal(r.status, 503);
  assert.match(r.error, /API/);
  assert.equal((await api('createApiKey', { name: 'ใหม่', scopes: ['inventory.read'] }, admin)).ok, false);
  assert.equal((await ok('listApiKeys', {}, admin)).keys.length, 1);
  // เว็บร้านค้ายังใช้ได้ เพราะเป็นคนละฟีเจอร์
  assert.equal((await ok('inventory', {}, admin)).products.length, 2);
  await ok('deleteApiKey', { id: (await ok('listApiKeys', {}, admin)).keys[0].id }, admin);
  await ok('setFeature', { key: 'api', enabled: true }, admin);
  assert.equal((await v1('GET', '/v1/inventory', undefined, key)).status, 401);
});

test('with member login off, members cannot get in but people who run the system are not affected', async () => {
  const { admin, staff } = await start();
  const made = await ok('createMemberAccounts', {}, admin);
  const pin = made.accounts[0].pin;
  assert.equal((await api('login', { name: 'M001', pin })).ok, true);
  const mine = (await ok('login', { name: 'M001', pin })).token;
  await ok('setFeature', { key: 'memberLogin', enabled: false }, admin);
  const blocked = await api('login', { name: 'M001', pin });
  assert.equal(blocked.ok, false);
  assert.match(blocked.error, /ปิดไม่ให้สมาชิก/);
  // คนที่ใส่ PIN ผิดไม่ได้รู้ว่าปิดอยู่หรือไม่
  assert.match((await api('login', { name: 'M001', pin: '000001' })).error, /ชื่อหรือรหัสไม่ถูกต้อง/);
  // เซสชันที่เข้าไว้แล้วก็ใช้ต่อไม่ได้ แต่ออกจากระบบได้
  assert.equal((await api('load', {}, mine)).ok, false);
  assert.equal((await api('logout', {}, mine)).ok, true);
  assert.equal((await api('login', { name: 'เจ้าหน้าที่', pin: '739104' })).ok, true);
  assert.equal((await api('login', { name: 'ครู', pin: '482913' })).ok, true);
  assert.equal((await api('load', {}, staff)).ok, true);
  await ok('setFeature', { key: 'memberLogin', enabled: true }, admin);
  assert.equal((await api('login', { name: 'M001', pin })).ok, true);
  // สมาชิกที่ได้สิทธิ์ทำงาน (เช่น คนขาย) ไม่ถูกกระทบ
  await ok('setPermissions', { name: 'M001', groupId: '', perms: ['self.balance', 'shop.view'] }, admin);
  await ok('setFeature', { key: 'memberLogin', enabled: false }, admin);
  assert.equal((await api('login', { name: 'M001', pin })).ok, true);
});


/* ---------- ส่งข้อมูลไปแอปอื่น: รูปแบบเดียวกับ API ขาเข้า สองทิศทาง ---------- */

// จำลองแอปปลายทาง: ทุกคำขอที่ไม่ใช่ Apps Script จะมาที่นี่
function outside(handler = () => new Response('ok')) {
  const real = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, o) => {
    if (String(url).startsWith('https://script.example')) return real(url, o);
    const call = { url: String(url), headers: o.headers, body: o.body, json: JSON.parse(o.body) };
    calls.push(call);
    return handler(call);
  };
  return { calls, restore: () => { globalThis.fetch = real; } };
}
const hmacHex = (secret, text) => createHmac('sha256', secret).update(text).digest('hex');
const OUTBOX = 'คิวส่งข้อมูลออก';
const HOOK_URL = 'https://other.example.com/inbox';

async function connected(extra = {}) {
  const base = await shop();
  const made = await ok('createHook', { name: 'ระบบสต็อกกลาง', url: HOOK_URL, events: ['products', 'stock', 'sales', 'sales.void'], ...extra }, base.admin);
  return { ...base, hook: made, secret: made.secret };
}

test('only an admin manages connections, and the address and choices are checked', async () => {
  const { admin, staff } = await start();
  const good = { name: 'ปลายทาง', url: HOOK_URL, events: ['stock'] };
  assert.equal((await api('createHook', good, staff)).ok, false);
  const helper = await userWith(admin, 'mgr3', ['users.manage']);
  assert.equal((await api('createHook', good, helper.token)).ok, false);
  assert.equal((await api('listHooks', {}, helper.token)).ok, false);
  for (const url of ['http://other.example.com/x', 'https://127.0.0.1/x', 'https://10.0.0.5/x', 'https://localhost/x', 'https://printer.local/x', 'https://intranet/x',
    'https://user:pw@other.example.com/x', 'https://other.example.com:8443/x', 'ftp://other.example.com', 'not a url', '', 'https://[::1]/x']) {
    assert.equal((await api('createHook', { ...good, url }, admin)).ok, false, url);
  }
  assert.equal((await api('createHook', { ...good, events: [] }, admin)).ok, false);
  assert.equal((await api('createHook', { ...good, events: ['bogus'] }, admin)).ok, false);
  assert.equal((await api('createHook', { ...good, name: '' }, admin)).ok, false);
  assert.equal((await api('createHook', { ...good, ignoreKeyId: 'ffffffff' }, admin)).ok, false);
  const id = rid();
  const made = await ok('createHook', good, admin, id);
  assert.match(made.secret, /^whsec_[0-9a-f]{64}$/);
  assert.equal(made.hooks[0].url, HOOK_URL);
  assert.ok(!JSON.stringify(made.hooks).includes('secret'));
  // ความลับไม่ถูกเก็บที่ไหน และส่งซ้ำด้วยรหัสคำขอเดิมไม่เห็นความลับอีก
  assert.ok(!JSON.stringify([...google.props]).includes(made.secret));
  assert.deepEqual(await ok('createHook', good, admin, id), { id: made.id, name: 'ปลายทาง', repeated: true });
  assert.equal((await api('createHook', good, admin)).ok, false);
  assert.ok(!JSON.stringify((await ok('listHooks', {}, admin))).includes(made.secret));
  assert.deepEqual((await ok('listHooks', {}, admin)).events.map((e) => e.path), ['/v1/products', '/v1/stock', '/v1/sales', '/v1/sales/void', '/v1/alerts', '/v1/alerts', '/v1/alerts']);
  // เปลี่ยนความลับ: ได้ค่าใหม่ ค่าเก่าใช้ไม่ได้
  const rotated = await ok('updateHook', { id: made.id, rotateSecret: true }, admin);
  assert.match(rotated.secret, /^whsec_/);
  assert.notEqual(rotated.secret, made.secret);
  await ok('deleteHook', { id: made.id }, admin);
  assert.equal((await ok('listHooks', {}, admin)).hooks.length, 0);
  assert.match(google.rows(LOG).filter((r) => r[6] === 'createHook' && r[7] === 'สำเร็จ')[0][12], /สร้างการเชื่อมต่อแอปอื่น: ปลายทาง \/ other\.example\.com/);
});

test('a change is queued with the same save and sent in the same format the inbound API accepts, signed', async () => {
  const { admin, key, hook, secret } = await connected();
  const server = outside();
  try {
    // สินค้า
    await v1('POST', '/v1/products', { requestId: rid(), products: [{ sku: 'NEW', name: 'ยางลบ', price: '5', unit: 'ก้อน', reorder: 3 }, { sku: 'PEN', price: '16' }] }, key);
    // สต็อก: รับเข้า นับ ปรับยอด
    await api('saveStock', { items: [{ sku: 'PEN', kind: 'receive', qty: 5 }, { sku: 'BK1', kind: 'count', qty: 2 }, { sku: 'NEW', kind: 'receive', qty: 1 }, { sku: 'NEW', kind: 'adjust', qty: -1, note: 'ชำรุด' }, { sku: 'PEN', kind: 'count', qty: 14 }, { sku: 'BK1', kind: 'count', qty: 2 }] }, admin);
    // การขาย (ผ่านเว็บ) แล้วยกเลิก
    const sold = await ok('sellItems', { lines: [{ sku: 'PEN', qty: 2 }, { sku: 'BK1', qty: 1 }], memberId: 'M001' }, admin);
    await ok('voidTxn', { no: sold.sales[0].no, reason: 'ลูกค้าคืน' }, admin);
    const by = (type) => server.calls.filter((c) => c.headers['X-WRBL-Event'] === type);
    assert.deepEqual(server.calls.map((c) => c.headers['X-WRBL-Event']), ['products', 'stock', 'sales', 'sales.void']);
    // เหมือน POST /v1/products
    const [p] = by('products');
    assert.deepEqual(p.json.products, [{ sku: 'NEW', name: 'ยางลบ', price: 5, unit: 'ก้อน', active: true, reorder: 3, barcode: '' }, { sku: 'PEN', name: 'ปากกา', price: 16, unit: 'ชิ้น', active: true, reorder: 0, barcode: '' }]);
    // เหมือน POST /v1/stock: นับสต็อกส่งเป็นจำนวนที่นับได้จริง
    const [st] = by('stock');
    assert.deepEqual(st.json.items, [{ sku: 'PEN', kind: 'receive', qty: 5 }, { sku: 'BK1', kind: 'count', qty: 2 }, { sku: 'NEW', kind: 'receive', qty: 1 }, { sku: 'NEW', kind: 'adjust', qty: -1, note: 'ชำรุด' }, { sku: 'PEN', kind: 'count', qty: 14 }]);
    // เหมือน POST /v1/sales โดยใช้รหัสรายการ (UUID) เป็น externalId
    const [sa] = by('sales');
    assert.deepEqual(sa.json.sales, [{ externalId: sold.sales[0].uid, memberId: 'M001', lines: [{ sku: 'PEN', qty: 2 }, { sku: 'BK1', qty: 1 }] }]);
    const [vo] = by('sales.void');
    assert.deepEqual(vo.json.voids, [{ externalId: sold.sales[0].uid, reason: 'ลูกค้าคืน' }]);
    // หัวและลายเซ็น
    for (const call of server.calls) {
      assert.equal(call.url, HOOK_URL);
      assert.match(call.json.requestId, /^[\w-]{8,64}$/);
      assert.equal(call.headers['X-WRBL-Delivery'], call.json.requestId);
      assert.equal(call.headers['X-WRBL-Path'], { products: '/v1/products', stock: '/v1/stock', sales: '/v1/sales', 'sales.void': '/v1/sales/void' }[call.headers['X-WRBL-Event']]);
      assert.equal(call.headers['X-WRBL-Signature'], 'sha256=' + hmacHex(secret, `${call.headers['X-WRBL-Timestamp']}.${call.body}`));
      assert.ok(Math.abs(Number(call.headers['X-WRBL-Timestamp']) - Date.now() / 1000) < 60);
    }
    // ลายเซ็นไม่ตรงถ้าเนื้อหาหรือความลับต่างไป
    assert.notEqual(sa.headers['X-WRBL-Signature'], 'sha256=' + hmacHex(secret, `${sa.headers['X-WRBL-Timestamp']}.${sa.body} `));
    // ในคิว: ส่งแล้วทั้งหมด และไม่มีความลับในชีต
    const rows = google.rows(OUTBOX);
    assert.equal(rows.length, 4);
    assert.ok(rows.every((r) => r[7] === 'ส่งแล้ว' && r[8] === 1 && r[3] === hook.id && /^200/.test(r[10])));
    assert.deepEqual(rows.map((r) => r[11]), ['api:' + google.rows('สินค้า').length && rows[0][11], 'web:ครู', 'web:ครู', 'web:ครู']);
    assert.ok(!JSON.stringify([...google.props, ...rows, ...google.rows(LOG)]).includes(secret));
  } finally { server.restore(); }
});

test('what is sent out is accepted back by the inbound API unchanged: the same format in both directions', async () => {
  const { admin, key } = await connected();
  const server = outside();
  try {
    await v1('POST', '/v1/products', { requestId: rid(), products: [{ sku: 'NEW', name: 'ยางลบ', price: '5', reorder: 2 }] }, key);
    await api('saveStock', { items: [{ sku: 'NEW', kind: 'receive', qty: 6 }, { sku: 'PEN', kind: 'count', qty: 7 }, { sku: 'BK1', kind: 'adjust', qty: -1, note: 'หาย' }] }, admin);
    const sold = (await ok('sellItems', { lines: [{ sku: 'PEN', qty: 2 }] }, admin)).sales[0];
    const out = Object.fromEntries(server.calls.map((c) => [c.headers['X-WRBL-Event'], c]));
    server.calls.length = 0;
    // ส่งกลับเข้าทาง /v1 ตามเส้นทางที่ระบุในหัว ได้ผลสำเร็จทุกอัน (กุญแจ key ไม่มี sales.void แต่มี sales.write)
    for (const type of ['products', 'stock']) {
      const r = await v1('POST', out[type].headers['X-WRBL-Path'], out[type].json, key);
      assert.equal(r.status, 200, `${type}: ${r.error}`);
    }
    // ยกเลิกการขายด้วย externalId = รหัสรายการ (UUID) ที่ส่งออกไป
    const reply = await v1('POST', '/v1/sales/void', { requestId: rid(), voids: [{ externalId: sold.uid, reason: 'แอปอื่นสั่งยกเลิก' }] }, key);
    assert.equal(reply.status, 200);
    assert.equal(reply.data.voids[0].no, sold.no);
    assert.match(reply.data.voids[0].uid, UUID);
    // และการขายในรูปแบบเดียวกันรับได้ (ได้ใบขายใหม่)
    const again = await v1('POST', out.sales.headers['X-WRBL-Path'], out.sales.json, key);
    assert.equal(again.status, 200);
    assert.equal(again.data.sales[0].externalId, sold.uid);
    assert.notEqual(again.data.sales[0].no, sold.no);
  } finally { server.restore(); }
});

test('inbound void: by externalId or the exported UUID, once only, refused on a closed day or for a wrong id', async () => {
  const { admin, key, stockOf } = await shop();
  const sale = (externalId) => v1('POST', '/v1/sales', { requestId: rid(), sales: [{ externalId, lines: [{ sku: 'PEN', qty: 2 }] }] }, key).then((r) => r.data.sales[0]);
  const a = await sale('A-1');
  const b = await sale('B-1');
  assert.equal(await stockOf('PEN'), 6);
  const void1 = (voids) => v1('POST', '/v1/sales/void', { requestId: rid(), voids }, key);
  const r = await void1([{ externalId: 'A-1', reason: 'คืนของ' }]);
  assert.equal(r.status, 200);
  assert.equal(await stockOf('PEN'), 8);
  assert.equal((await ok('load', {}, admin)).cash.shop, 3000);
  assert.equal(google.rows(SALES).at(-1)[7], 'คืนของ');
  assert.deepEqual((await void1([{ externalId: 'A-1' }])).data.voids[0].repeated, true);
  assert.equal(await stockOf('PEN'), 8);
  assert.equal((await void1([{ externalId: b.uid }])).status, 200);
  assert.equal(await stockOf('PEN'), 10);
  assert.equal((await void1([{ externalId: 'NOPE' }])).status, 404);
  assert.equal((await void1([{}])).status, 400);
  assert.equal((await void1([])).status, 400);
  const c = await sale('C-1');
  await ok('closeDay', { counted: '30', box: 'shop' }, admin);
  assert.equal((await void1([{ externalId: 'C-1' }])).status, 409);
  const readOnly = (await ok('createApiKey', { name: 'อ่าน', scopes: ['inventory.read'] }, admin)).key;
  assert.equal((await v1('POST', '/v1/sales/void', { requestId: rid(), voids: [{ externalId: 'C-1' }] }, readOnly)).status, 403);
  assert.ok(a && c);
});

test('a change that came in through an API key is not echoed back to the app that sent it, but other connections still get it', async () => {
  const { admin, key } = await shop();
  const otherKey = (await ok('createApiKey', { name: 'แอปอื่น', scopes: ['stock.write', 'products.write', 'sales.write'] }, admin));
  const toOther = await ok('createHook', { name: 'ไปแอปอื่น', url: 'https://other.example.com/in', events: ['stock', 'sales', 'products', 'sales.void'], ignoreKeyId: otherKey.id }, admin);
  await ok('createHook', { name: 'ไปแอปที่สาม', url: 'https://third.example.com/in', events: ['stock'] }, admin);
  const server = outside();
  try {
    await v1('POST', '/v1/stock', { requestId: rid(), items: [{ sku: 'PEN', kind: 'receive', qty: 3 }] }, otherKey.key);
    assert.deepEqual(server.calls.map((c) => c.url), ['https://third.example.com/in']);
    server.calls.length = 0;
    // จากกุญแจอื่น หรือจากหน้าเว็บ ส่งไปทั้งสองที่
    await v1('POST', '/v1/stock', { requestId: rid(), items: [{ sku: 'PEN', kind: 'receive', qty: 1 }] }, key);
    await api('saveStock', { items: [{ sku: 'PEN', kind: 'receive', qty: 1 }] }, admin);
    assert.deepEqual(server.calls.map((c) => c.url).sort(), ['https://other.example.com/in', 'https://other.example.com/in', 'https://third.example.com/in', 'https://third.example.com/in']);
    const sources = google.rows(OUTBOX).map((r) => r[11]);
    assert.ok(sources.includes('api:' + otherKey.id) && sources.includes('web:ครู'));
    assert.equal(google.rows(OUTBOX).filter((r) => r[3] === toOther.id && r[11] === 'api:' + otherKey.id).length, 0);
  } finally { server.restore(); }
});

test('failed deliveries are retried on a schedule with back-off, then marked failed, and an admin can retry by hand', async () => {
  const { admin, key, hook } = await connected();
  let answer = () => new Response('boom', { status: 500 });
  const server = outside((call) => answer(call));
  const rowOf = () => google.rows(OUTBOX).at(-1);
  const due = (id) => script({ op: 'commit', ops: [{ op: 'update', sheet: 'outbox', where: [['รหัสการส่ง (UUID)', '=', id]], values: { 'ส่งครั้งต่อไป': '2000-01-01 00:00' } }] });
  const tick = async () => { const jobs = []; await worker.scheduled({}, env, { waitUntil: (p) => jobs.push(p) }); await Promise.all(jobs); };
  try {
    await v1('POST', '/v1/stock', { requestId: rid(), items: [{ sku: 'PEN', kind: 'receive', qty: 1 }] }, key);
    // เปลี่ยนแปลงข้อมูลสำเร็จแม้ส่งไม่ได้ และเข้าคิวรอส่งใหม่
    assert.equal(rowOf()[7], 'รอส่ง');
    assert.equal(rowOf()[8], 1);
    assert.match(rowOf()[10], /^500 ปลายทางตอบผิดพลาด/);
    assert.match(rowOf()[9], /^\d{4}-\d\d-\d\d \d\d:\d\d$/);
    assert.ok(rowOf()[9] > new Date().toISOString().slice(0, 10));
    // ยังไม่ถึงเวลา Cron ไม่ส่ง
    const id = rowOf()[0];
    const before = server.calls.length;
    await tick();
    assert.equal(server.calls.length, before);
    // ถึงเวลาแล้วส่งใหม่ ปลายทางยังพัง
    due(id); await tick();
    assert.equal(rowOf()[8], 2);
    assert.equal(rowOf()[7], 'รอส่ง');
    // ปลายทางกลับมา
    answer = () => new Response('ok');
    due(id); await tick();
    assert.equal(rowOf()[7], 'ส่งแล้ว');
    assert.equal(rowOf()[8], 3);
    assert.equal(rowOf()[9], '');
    await tick();
    assert.equal(server.calls.filter((c) => c.json.requestId === id).length, 3);
    // พังต่อเนื่องจนครบ 8 ครั้ง
    answer = () => new Response('boom', { status: 503 });
    await v1('POST', '/v1/stock', { requestId: rid(), items: [{ sku: 'PEN', kind: 'receive', qty: 1 }] }, key);
    const id2 = rowOf()[0];
    for (let i = 0; i < 7; i++) { due(id2); await tick(); }
    assert.equal(rowOf()[7], 'ล้มเหลว');
    assert.equal(rowOf()[8], 8);
    const count = server.calls.length;
    due(id2); await tick();
    assert.equal(server.calls.length, count);
    // ผู้ดูแลระบบสั่งส่งซ้ำเองหลังแก้ปลายทาง
    answer = () => new Response('ok');
    const retry = await ok('retryDelivery', { id: id2 }, admin);
    assert.equal(retry.ok, true);
    assert.equal(rowOf()[7], 'ส่งแล้ว');
    assert.equal((await api('retryDelivery', { id: id2 }, admin)).ok, false);
    const list = await ok('listDeliveries', { hookId: hook.id }, admin);
    assert.equal(list.rows.length, 2);
    assert.ok(list.rows.every((r) => r.status === 'ส่งแล้ว' && r.hook === 'ระบบสต็อกกลาง'));
    assert.equal((await api('listDeliveries', {}, (await userWith(admin, 'mgr4', ['users.manage'])).token)).ok, false);
  } finally { server.restore(); }
});

test('a redirect, a timeout or a dead address counts as a failure, and the signed test message is not queued', async () => {
  const { admin, key, hook, secret } = await connected();
  const rowOf = () => google.rows(OUTBOX).at(-1);
  const send = () => v1('POST', '/v1/stock', { requestId: rid(), items: [{ sku: 'PEN', kind: 'receive', qty: 1 }] }, key);
  for (const [handler, expected] of [
    [() => new Response('', { status: 302, headers: { Location: 'https://evil.example.net/' } }), /^302 ปลายทางตอบเปลี่ยนเส้นทาง/],
    [() => { throw Object.assign(new Error('x'), { name: 'AbortError' }); }, /ไม่ตอบใน 10 วินาที/],
    [() => { throw new Error('dns'); }, /เชื่อมต่อปลายทางไม่ได้/]
  ]) {
    const server = outside(handler);
    try { await send(); } finally { server.restore(); }
    assert.equal(rowOf()[7], 'รอส่ง');
    assert.match(rowOf()[10], expected);
  }
  const queued = google.rows(OUTBOX).length;
  const server = outside();
  try {
    const t = await ok('testHook', { id: hook.id }, admin);
    assert.deepEqual([t.ok, t.status], [true, 200]);
    assert.equal(server.calls[0].headers['X-WRBL-Event'], 'ping');
    assert.equal(server.calls[0].headers['X-WRBL-Signature'], 'sha256=' + hmacHex(secret, `${server.calls[0].headers['X-WRBL-Timestamp']}.${server.calls[0].body}`));
    assert.equal(google.rows(OUTBOX).length, queued);
  } finally { server.restore(); }
  const dead = outside(() => new Response('no', { status: 404 }));
  try { assert.equal((await ok('testHook', { id: hook.id }, admin)).ok, false); } finally { dead.restore(); }
});

test('nothing is sent when the connection is off, the event is not chosen, the feature is off, or the save itself fails', async () => {
  const { admin, key, hook } = await connected({ events: ['stock'] });
  const server = outside();
  try {
    await v1('POST', '/v1/products', { requestId: rid(), products: [{ sku: 'X1', name: 'x', price: 1 }] }, key);
    assert.equal(server.calls.length, 0);
    assert.equal((await v1('POST', '/v1/stock', { requestId: rid(), items: [{ sku: 'PEN', kind: 'adjust', qty: -99, note: 'x' }] }, key)).status, 409);
    assert.equal(server.calls.length + google.rows(OUTBOX).length, 0);
    await ok('updateHook', { id: hook.id, enabled: false }, admin);
    await v1('POST', '/v1/stock', { requestId: rid(), items: [{ sku: 'PEN', kind: 'receive', qty: 1 }] }, key);
    assert.equal(server.calls.length, 0);
    await ok('updateHook', { id: hook.id, enabled: true }, admin);
    await ok('setFeature', { key: 'webhooks', enabled: false }, admin);
    await v1('POST', '/v1/stock', { requestId: rid(), items: [{ sku: 'PEN', kind: 'receive', qty: 1 }] }, key);
    assert.equal(server.calls.length, 0);
    assert.equal((await api('createHook', { name: 'ใหม่', url: 'https://x.example.com/a', events: ['stock'] }, admin)).ok, false);
    await ok('setFeature', { key: 'webhooks', enabled: true }, admin);
    await v1('POST', '/v1/stock', { requestId: rid(), items: [{ sku: 'PEN', kind: 'receive', qty: 1 }] }, key);
    assert.equal(server.calls.length, 1);
    // ลบการเชื่อมต่อแล้ว รายการที่ค้างอยู่ถูกตั้งเป็นล้มเหลว ไม่ส่งไปที่เดิมอีก
    server.restore();
    const down = outside(() => new Response('x', { status: 500 }));
    await v1('POST', '/v1/stock', { requestId: rid(), items: [{ sku: 'PEN', kind: 'receive', qty: 1 }] }, key);
    down.restore();
    await ok('deleteHook', { id: hook.id }, admin);
    script({ op: 'commit', ops: [{ op: 'update', sheet: 'outbox', where: [['สถานะ', '=', 'รอส่ง']], values: { 'ส่งครั้งต่อไป': '2000-01-01 00:00' } }] });
    const jobs = [];
    const quiet = outside();
    await worker.scheduled({}, env, { waitUntil: (p) => jobs.push(p) });
    await Promise.all(jobs);
    assert.equal(quiet.calls.length, 0);
    quiet.restore();
    assert.equal(google.rows(OUTBOX).at(-1)[7], 'ล้มเหลว');
    assert.match(google.rows(OUTBOX).at(-1)[10], /ถูกลบแล้ว/);
  } finally { globalThis.fetch = globalThis.fetch; }
});

test('an older script is never sent the outbox (the shop itself asks for the script to be updated)', async () => {
  const { admin, key } = await connected();
  const realFetch = globalThis.fetch;
  const ops = [];
  globalThis.fetch = async (url, o) => {
    const body = JSON.parse(o.body);
    if (body.op === 'commit') for (const op of body.ops) ops.push(op.sheet);
    const res = await realFetch(url, o);
    if (!['read', 'info'].includes(body.op)) return res;
    const reply = JSON.parse(await res.text());
    reply.data.adapter = 3;
    return new Response(JSON.stringify(reply));
  };
  try {
    const refused = await api('saveStock', { items: [{ sku: 'PEN', kind: 'receive', qty: 1 }] }, admin);
    assert.equal(refused.ok, false);
    assert.match(refused.error, /อัปเดต Apps Script/);
    // งานที่ยังทำได้กับสคริปต์เก่า ก็ไม่ส่งคิวไปให้
    assert.equal((await api('addTxn', { type: 'income', amount: '5', note: 'ขาย' }, admin)).ok, true);
  } finally { globalThis.fetch = realFetch; }
  assert.ok(!ops.includes('outbox'));
  assert.equal(google.rows(OUTBOX).length, 0);
  assert.ok(key);
});

/* ---------- บาร์โค้ดของสินค้า ---------- */

test('a product can have a barcode, which must be unique, well formed and keep its leading zeros', async () => {
  const { admin, key } = await shop();
  const put = (products) => v1('POST', '/v1/products', { requestId: rid(), products }, key);
  const barcodes = () => google.rows('สินค้า').map((r) => [r[0], r[9]]);
  assert.equal((await put([{ sku: 'PEN', barcode: '0123456789012' }, { sku: 'BK1', barcode: '8850006001234' }])).status, 200);
  assert.deepEqual(barcodes(), [['PEN', '0123456789012'], ['BK1', '8850006001234']]);
  assert.equal(typeof google.rows('สินค้า')[0][9], 'string');
  const inv = (await v1('GET', '/v1/inventory', undefined, key)).data.products;
  assert.deepEqual(inv.map((p) => [p.sku, p.barcode]), [['PEN', '0123456789012'], ['BK1', '8850006001234']]);
  // ซ้ำกับสินค้าอื่น ซ้ำกับรหัสสินค้าอื่น หรือซ้ำกันเองในคำขอเดียว
  const bad = async (products, pattern) => { const r = await put(products); assert.equal(r.status, 400, JSON.stringify(products)); assert.match(r.error, pattern); };
  await bad([{ sku: 'BK1', barcode: '0123456789012' }], /ซ้ำกับสินค้า PEN/);
  await bad([{ sku: 'BK1', barcode: 'PEN' }], /ซ้ำกับสินค้า PEN/);
  await bad([{ sku: 'NEW', name: 'ใหม่', price: 5, barcode: '8850006001234' }], /ซ้ำกับสินค้า BK1/);
  await bad([{ sku: '8850006001234', name: 'ใหม่', price: 5 }], /ซ้ำกับบาร์โค้ด/);
  await bad([{ sku: 'N1', name: 'a', price: 1, barcode: '5551234' }, { sku: 'N2', name: 'b', price: 1, barcode: '5551234' }], /ในคำขอเดียวกัน/);
  for (const code of ['12', 'ab cd', 'ก12345', '1'.repeat(41), '12;34']) await bad([{ sku: 'PEN', barcode: code }], /บาร์โค้ด/);
  assert.deepEqual(barcodes(), [['PEN', '0123456789012'], ['BK1', '8850006001234']]);
  // แก้ราคาโดยไม่ส่งบาร์โค้ด บาร์โค้ดไม่หาย ส่งค่าว่างเพื่อลบ ใช้ซ้ำของที่ลบแล้วได้
  await put([{ sku: 'PEN', price: '17' }]);
  assert.equal(barcodes()[0][1], '0123456789012');
  assert.equal((await put([{ sku: 'PEN', barcode: '' }])).status, 200);
  assert.equal(barcodes()[0][1], '');
  assert.equal((await put([{ sku: 'BK1', barcode: '0123456789012' }])).status, 200);
  assert.equal((await ok('load', {}, admin)).today.length > 0, true);
});

test('a sale line can name the product by barcode, and an unknown or blank barcode is refused', async () => {
  const { key, stockOf } = await shop();
  await v1('POST', '/v1/products', { requestId: rid(), products: [{ sku: 'PEN', barcode: '8850006009999' }] }, key);
  const sale = (lines) => v1('POST', '/v1/sales', { requestId: rid(), sales: [{ lines }] }, key);
  const r = await sale([{ barcode: '8850006009999', qty: 2 }, { sku: 'BK1', qty: 1 }]);
  assert.equal(r.status, 200);
  assert.equal(r.data.sales[0].amount, 55.5);
  assert.equal(await stockOf('PEN'), 8);
  assert.equal((await sale([{ barcode: '0000000000000', qty: 1 }])).status, 400);
  assert.equal((await sale([{ barcode: '', qty: 1 }])).status, 400);
  assert.equal((await sale([{ qty: 1 }])).status, 400);
  // ระบุทั้งสองอย่าง ใช้รหัสสินค้า
  assert.equal((await sale([{ sku: 'BK1', barcode: '8850006009999', qty: 1 }])).data.sales[0].amount, 25.5);
  assert.equal(await stockOf('BK1'), 2);
});

test('barcodes leave with the product when it is sent to another app, in the same shape that is accepted', async () => {
  const { key } = await connected();
  const server = outside();
  try {
    await v1('POST', '/v1/products', { requestId: rid(), products: [{ sku: 'PEN', barcode: '8850006009999' }] }, key);
    assert.deepEqual(server.calls[0].json.products[0].barcode, '8850006009999');
    const replay = await v1('POST', server.calls[0].headers['X-WRBL-Path'], server.calls[0].json, key);
    assert.equal(replay.status, 200);
    assert.equal(replay.data.unchanged, 1);
  } finally { server.restore(); }
});

test('barcodes need the newer Apps Script, so they are refused rather than stored wrongly', async () => {
  const { key } = await shop();
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, o) => {
    const res = await realFetch(url, o);
    if (!['read', 'info'].includes(JSON.parse(o.body).op)) return res;
    const reply = JSON.parse(await res.text());
    reply.data.adapter = 6;
    return new Response(JSON.stringify(reply));
  };
  try {
    const r = await v1('POST', '/v1/products', { requestId: rid(), products: [{ sku: 'PEN', barcode: '8850006009999' }] }, key);
    assert.equal(r.status, 503);
    assert.match(r.error, /รุ่น 7/);
    assert.equal((await v1('POST', '/v1/products', { requestId: rid(), products: [{ sku: 'PEN', price: '16' }] }, key)).status, 200);
  } finally { globalThis.fetch = realFetch; }
  assert.equal(google.rows('สินค้า')[0][9] || '', '');
});


/* ---------- อัปเดต Apps Script อัตโนมัติ (Google จำลอง) ---------- */

const GOOGLE_ENV = { GOOGLE_CLIENT_ID: 'cid.apps.example', GOOGLE_CLIENT_SECRET: 'client-secret-xyz', GOOGLE_REFRESH_TOKEN: 'refresh-token-xyz', APPS_SCRIPT_ID: 'SCRIPTID1', APPS_SCRIPT_DEPLOYMENT_ID: 'DEPID1', SCRIPT_CHECK_MINUTES: '0', SCRIPT_VERIFY_WAIT_MS: '0' };

/** Google จำลอง: มี deployment หนึ่งอัน ไฟล์สองไฟล์ และจดทุกคำขอไว้ */
const m_forms = [];
function mockGoogle({ description = 'old', versionNumber = 3, head = false, files, failAt, tokenError } = {}) {
  const state = { description, versionNumber: head ? undefined : versionNumber, files: files || [{ name: 'Code', type: 'SERVER_JS', source: 'OLD CODE' }, { name: 'appsscript', type: 'JSON', source: '{"timeZone":"Asia/Bangkok"}' }], versions: 3, puts: [] };
  const handler = (call) => {
    const u = call.url;
    const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
    if (u.startsWith('https://oauth2.googleapis.com/token')) {
      const form = new URLSearchParams(call.body);
      m_forms.push(Object.fromEntries(form));
      if (tokenError) return json({ error: tokenError }, 400);
      if (form.get('grant_type') === 'authorization_code') return form.get('code') === 'good-code' ? json({ access_token: 'x', refresh_token: 'refresh-from-code' }) : json({ error: 'invalid_grant' }, 400);
      return form.get('refresh_token') === 'refresh-from-code' || form.get('refresh_token') === 'refresh-token-xyz' ? json({ access_token: 'at-123' }) : json({ error: 'invalid_grant' }, 400);
    }
    if (call.headers.Authorization !== 'Bearer at-123') return json({ error: { message: 'bad token' } }, 401);
    if (failAt && u.includes(failAt)) return json({ error: { message: 'Apps Script API has not been used in project 1 before' } }, 403);
    return null;
  };
  return { state, handler };
}

function googleRoutes(m) {
  return (call) => {
    const u = call.url, state = m.state;
    const reply = (body, status = 200) => new Response(JSON.stringify(body), { status });
    const base = m.handler(call);
    if (base) return base;
    const method = call.method;
    if (/\/deployments\/[\w-]+$/.test(u)) {
      if (method === 'PUT') { state.puts.push(call.json); state.description = call.json.deploymentConfig.description; state.versionNumber = call.json.deploymentConfig.versionNumber; return reply({}); }
      return reply({ deploymentConfig: { scriptId: 'SCRIPTID1', description: state.description, manifestFileName: 'appsscript', versionNumber: state.versionNumber }, updateTime: '2026-12-28T00:00:00Z' });
    }
    if (/\/projects\/[\w-]+\/content$/.test(u)) {
      if (method === 'PUT') { state.files = call.json.files; state.wrote = true; return reply({}); }
      return reply({ files: state.files });
    }
    if (/\/projects\/[\w-]+\/versions$/.test(u)) { state.versions += 1; state.newVersionDescription = call.json.description; return reply({ versionNumber: state.versions }); }
    return reply({ error: { message: 'unexpected ' + u } }, 404);
  };
}

/** outside() แต่เก็บ method ไว้ด้วย */
function googleWorld(m) {
  const real = globalThis.fetch;
  const calls = [];
  const inner = googleRoutes(m);
  const prior = globalThis.fetch;
  globalThis.fetch = async (url, o) => {
    if (String(url).startsWith('https://script.example')) return prior(url, o);
    const call = { url: String(url), method: o.method || 'GET', headers: o.headers, body: o.body, json: o.body && String(o.body).startsWith('{') ? JSON.parse(o.body) : undefined };
    calls.push(call);
    return inner(call);
  };
  Object.assign(env, GOOGLE_ENV);
  return { calls, restore: () => { globalThis.fetch = real; for (const k of Object.keys(GOOGLE_ENV)) delete env[k]; } };
}

import { buildScriptSource } from '../scripts/gen-script-source.mjs';
import { SCRIPT_SOURCE, SCRIPT_HASH } from '../worker/script-source.js';

test('the bundled script source always matches apps-script/Code.gs (run npm run script:build after editing it)', () => {
  assert.equal(buildScriptSource().includes(SCRIPT_HASH), true);
  assert.equal(SCRIPT_SOURCE, source);
});

test('auto update is inactive and harmless until the Google settings exist, and only an admin can see or run it', async () => {
  const { admin, staff } = await start();
  const world = googleWorld(mockGoogle());
  for (const k of Object.keys(GOOGLE_ENV)) delete env[k];
  try {
    const status = await ok('scriptStatus', {}, admin);
    assert.equal(status.configured, false);
    assert.deepEqual(status.missing.sort(), Object.keys(GOOGLE_ENV).filter((k) => k.startsWith('GOOGLE_') || k.startsWith('APPS_')).sort());
    assert.equal((await ok('syncScript', {}, admin)).status, 'not-configured');
    assert.equal(world.calls.length, 0);
    assert.equal((await api('scriptStatus', {}, staff)).ok, false);
    assert.equal((await api('syncScript', {}, staff)).ok, false);
  } finally { world.restore(); }
});

test('an outdated deployment is updated: only Code is replaced, a version is made, the deployment is repointed, then it is current', async () => {
  const { admin } = await start();
  const m = mockGoogle();
  const world = googleWorld(m);
  try {
    const before = await ok('scriptStatus', {}, admin);
    assert.equal(before.configured, true);
    assert.equal(before.deployed.upToDate, false);
    const done = await ok('syncScript', {}, admin);
    assert.equal(done.status, 'updated');
    assert.equal(done.from, 3);
    assert.equal(done.to, 4);
    assert.equal(m.state.files.find((f) => f.name === 'Code').source, source);
    assert.equal(m.state.files.find((f) => f.name === 'appsscript').source, '{"timeZone":"Asia/Bangkok"}');
    assert.equal(m.state.newVersionDescription, 'wrbl:' + SCRIPT_HASH);
    assert.deepEqual(m.state.puts[0].deploymentConfig, { scriptId: 'SCRIPTID1', description: 'wrbl:' + SCRIPT_HASH, manifestFileName: 'appsscript', versionNumber: 4 });
    assert.equal((await ok('scriptStatus', {}, admin)).deployed.upToDate, true);
    const again = await ok('syncScript', {}, admin);
    assert.equal(again.status, 'current');
    assert.equal(m.state.versions, 4);
    const log = google.rows('บันทึกทุกคำขอ').map((r) => r.join('|')).join('\n');
    assert.match(log, /อัปเดต Apps Script/);
    assert.ok(!log.includes('refresh-token-xyz') && !log.includes('client-secret-xyz') && !log.includes('at-123'));
    assert.equal(google.props.has('scriptsync'), false);
  } finally { world.restore(); }
});

test('if the new script does not answer properly the deployment is rolled back to the old version', async () => {
  const { admin } = await start();
  const m = mockGoogle();
  const world = googleWorld(m);
  const prior = globalThis.fetch;
  globalThis.fetch = async (url, o) => {
    if (String(url).startsWith('https://script.example') && JSON.parse(o.body).op === 'info') return new Response(JSON.stringify({ ok: true, data: { adapter: 1 } }));
    return prior(url, o);
  };
  try {
    const done = await ok('syncScript', {}, admin);
    assert.equal(done.status, 'rolled-back');
    assert.equal(m.state.versionNumber, 3);
    assert.equal(m.state.description, 'old');
    assert.equal(m.state.puts.length, 2);
    assert.equal(google.props.has('scriptsync'), false);
  } finally { globalThis.fetch = prior; world.restore(); }
});

test('auto update refuses a project without a Code file and a HEAD deployment, and explains Google errors', async () => {
  const { admin } = await start();
  let m = mockGoogle({ files: [{ name: 'appsscript', type: 'JSON', source: '{}' }] });
  let world = googleWorld(m);
  try {
    const res = await api('syncScript', {}, admin);
    assert.equal(res.ok, false);
    assert.match(res.error, /ไม่พบไฟล์ Code/);
    assert.equal(m.state.wrote, undefined);
  } finally { world.restore(); }
  m = mockGoogle({ head: true });
  world = googleWorld(m);
  try { assert.match((await api('syncScript', {}, admin)).error, /HEAD/); } finally { world.restore(); }
  m = mockGoogle({ tokenError: 'invalid_grant' });
  world = googleWorld(m);
  try { assert.match((await api('syncScript', {}, admin)).error, /refresh token/); } finally { world.restore(); }
  m = mockGoogle({ failAt: '/deployments/' });
  world = googleWorld(m);
  try { assert.match((await api('syncScript', {}, admin)).error, /Apps Script API/); } finally { world.restore(); }
});

test('a running update blocks a second one, and a stale lock is ignored', async () => {
  const { admin } = await start();
  const m = mockGoogle();
  const world = googleWorld(m);
  try {
    google.props.set('scriptsync', JSON.stringify({ at: Date.now(), by: 'x' }));
    assert.equal((await ok('syncScript', {}, admin)).status, 'busy');
    assert.equal(world.calls.length, 0);
    google.props.set('scriptsync', JSON.stringify({ at: Date.now() - 10 * 60 * 1000, by: 'x' }));
    assert.equal((await ok('syncScript', {}, admin)).status, 'updated');
    assert.equal(google.props.has('scriptsync'), false);
  } finally { world.restore(); }
});

test('the cron job updates the script by itself, only when the feature is on and configured, and checks at most every N minutes', async () => {
  const { admin } = await start();
  const m = mockGoogle();
  const world = googleWorld(m);
  const tick = async () => { const jobs = []; await worker.scheduled({}, env, { waitUntil: (p) => jobs.push(p) }); await Promise.all(jobs); };
  try {
    await ok('setFeature', { key: 'autoUpdate', enabled: false }, admin);
    await tick();
    assert.equal(m.state.wrote, undefined);
    await ok('setFeature', { key: 'autoUpdate', enabled: true }, admin);
    env.SCRIPT_CHECK_MINUTES = '60';
    await tick(); // ครั้งแรกหลังเปิด: ตรวจรอบที่แล้วเพิ่งผ่านไปไม่ถึงชั่วโมง จึงยังไม่ทำ
    assert.equal(m.state.wrote, undefined);
    env.SCRIPT_CHECK_MINUTES = '0';
    await tick();
    assert.equal(m.state.wrote, true);
    assert.equal(m.state.description, 'wrbl:' + SCRIPT_HASH);
    const calls = world.calls.length;
    await tick();
    assert.ok(world.calls.length > calls); // ตรวจซ้ำ (อ่าน deployment) แต่ไม่เขียนใหม่
    assert.equal(m.state.versions, 4);
    for (const k of Object.keys(GOOGLE_ENV)) delete env[k];
    const before = world.calls.length;
    await tick();
    assert.equal(world.calls.length, before);
  } finally { world.restore(); }
});


test('an admin connects Google from the website: no secrets on a computer, the token is stored encrypted, and updates then work', async () => {
  const { admin, staff } = await start();
  const m = mockGoogle();
  const world = googleWorld(m);
  for (const k of ['GOOGLE_REFRESH_TOKEN', 'APPS_SCRIPT_ID', 'APPS_SCRIPT_DEPLOYMENT_ID']) delete env[k];
  env.APPS_SCRIPT_URL = 'https://script.example/macros/s/DEPID1/exec';
  const SCRIPT_ID = 'S'.repeat(30);
  const origin = 'https://site.example';
  try {
    assert.equal((await api('googleConnect', { scriptId: SCRIPT_ID, origin }, staff)).ok, false);
    assert.equal((await api('googleConnect', { scriptId: 'short', origin }, admin)).ok, false);
    assert.equal((await api('googleConnect', { scriptId: SCRIPT_ID, origin: 'http://site.example' }, admin)).ok, false);
    const before = await ok('scriptStatus', {}, admin);
    assert.equal(before.connected, false);
    assert.equal(before.needsClient, false);
    assert.equal((await ok('syncScript', {}, admin)).status, 'not-configured');

    const { url, redirect } = await ok('googleConnect', { scriptId: SCRIPT_ID, origin }, admin);
    assert.equal(redirect, origin + '/oauth/google/callback');
    const u = new URL(url);
    assert.equal(u.origin + u.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
    assert.equal(u.searchParams.get('access_type'), 'offline');
    assert.equal(u.searchParams.get('client_id'), GOOGLE_ENV.GOOGLE_CLIENT_ID);
    assert.match(u.searchParams.get('scope'), /script\.projects.*script\.deployments/);
    const state = u.searchParams.get('state');

    const callback = (qs) => worker.fetch(new Request(origin + '/oauth/google/callback?' + qs), env);
    // state ปลอม หรือ Google ปฏิเสธ: ไม่เก็บอะไร
    assert.match(await (await callback('code=good-code&state=forged')).text(), /ไม่สำเร็จ/);
    assert.match(await (await callback('error=access_denied&state=' + encodeURIComponent(state))).text(), /ไม่สำเร็จ/);
    assert.match(await (await callback('code=bad-code&state=' + encodeURIComponent(state))).text(), /ไม่สำเร็จ/);
    assert.equal(google.props.has('google:auth'), false);

    // ผู้กดเชื่อมถูกลดสิทธิ์ก่อนกลับมา: ไม่เก็บอะไร
    const demoted = JSON.parse(google.props.get('user:ครู'));
    google.props.set('user:ครู', JSON.stringify({ ...demoted, role: 'staff' }));
    assert.match(await (await callback('code=good-code&state=' + encodeURIComponent(state))).text(), /เฉพาะผู้ดูแลระบบ/);
    assert.equal(google.props.has('google:auth'), false);
    google.props.set('user:ครู', JSON.stringify(demoted));
    const page = await callback('code=good-code&state=' + encodeURIComponent(state));
    assert.equal(page.status, 200);
    assert.match(await page.text(), /เชื่อมบัญชี Google แล้ว/);
    assert.equal(m_forms.at(-1).redirect_uri === undefined, false);
    const stored = google.props.get('google:auth');
    assert.ok(!stored.includes('refresh-from-code'), 'the refresh token must not be stored in plain text');
    assert.equal(JSON.parse(stored).scriptId, SCRIPT_ID);
    const log = google.rows('บันทึกทุกคำขอ').map((r) => r.join('|')).join('\n');
    assert.ok(!log.includes('refresh-from-code'));
    assert.match(log, /เชื่อมบัญชี Google/);

    const after = await ok('scriptStatus', {}, admin);
    assert.equal(after.connected, true);
    assert.equal(after.connectedBy, 'ครู');
    const done = await ok('syncScript', {}, admin);
    assert.equal(done.status, 'updated');
    assert.ok(world.calls.some((c) => c.url.includes('/projects/' + 'S'.repeat(30) + '/content'))); // ใช้ Script ID ที่เชื่อมไว้
  } catch (err) { throw err; } finally { world.restore(); env.APPS_SCRIPT_URL = 'https://script.example/exec'; }
});

test('a connect link expires, a wrong secret cannot read the stored token, and disconnecting removes it', async () => {
  const { admin } = await start();
  const link = await import('../worker/google-link.js');
  const old = await link.signState('k', { scriptId: 'x' }, Date.now() - 11 * 60000);
  assert.equal(await link.readState('k', old), null);
  const fresh = await link.signState('k', { scriptId: 'x' });
  assert.equal((await link.readState('k', fresh)).scriptId, 'x');
  assert.equal(await link.readState('other', fresh), null);
  const sealed = await link.seal('k', 'tok');
  assert.equal(await link.open('k', sealed), 'tok');
  assert.equal(await link.open('other', sealed), '');
  assert.equal(link.deploymentIdOf('https://script.google.com/macros/s/AKfy-123_x/exec'), 'AKfy-123_x');
  google.props.set('google:auth', JSON.stringify({ scriptId: 'S'.repeat(30), sealed, by: 'ครู', at: '2026-12-28' }));
  assert.equal((await ok('googleDisconnect', {}, admin)).disconnected, true);
  assert.equal(google.props.has('google:auth'), false);
});

/* ---------- ช่องทางชำระ (เงินสด/โอน), สรุปปิดกะ และกราฟ ---------- */

test('a transfer sale records the full sale but not drawer cash, so the day closes on the real cash', async () => {
  const { admin, key, stockOf } = await shop();
  const cash = (await ok('sellItems', { lines: [{ sku: 'PEN', qty: 1 }] }, admin)).sales[0];
  const bank = (await ok('sellItems', { lines: [{ sku: 'BK1', qty: 1 }], payment: 'transfer' }, admin)).sales[0];
  assert.equal(bank.amount, 25.5);
  const rows = google.rows(SALES).filter((r) => r[3] === 'ขายสินค้า');
  assert.deepEqual(rows.map((r) => [r[6], r[9], r[15] || '']), [[15, 15, 'เงินสด'], [25.5, 0, 'โอน/พร้อมเพย์']]);
  assert.equal((await ok('load', {}, admin)).cash.shop, 1500);
  let today = (await ok('inventory', {}, admin)).today;
  assert.deepEqual({ bills: today.bills, total: today.total, cash: today.cash, transfer: today.transfer, drawer: today.drawer }, { bills: 2, total: 4050, cash: 1500, transfer: 2550, drawer: 1500 });
  // ยกเลิกการขายแบบโอน: ยอดขายและโอนลดลง เงินสดไม่เปลี่ยน สต็อกกลับคืน
  await ok('voidTxn', { no: bank.no, reason: 'ลูกค้าเปลี่ยนใจ' }, admin);
  today = (await ok('inventory', {}, admin)).today;
  assert.deepEqual({ bills: today.bills, total: today.total, transfer: today.transfer, drawer: today.drawer }, { bills: 1, total: 1500, transfer: 0, drawer: 1500 });
  assert.equal(await stockOf('BK1'), 4);
  const voidRow = google.rows(SALES).find((r) => r[12] === bank.no);
  assert.equal(voidRow[9], 0);
  assert.equal(voidRow[15], 'โอน/พร้อมเพย์');
  // นับเงินสดได้ 15 บาทก็ปิดยอดได้พอดี
  assert.equal((await ok('closeDay', { box: 'shop', counted: '15' }, admin)).diff, 0);
  assert.ok(cash.no);
  // รายงานเดือนมียอดโอน
  const month = (await ok('load', {}, admin)).today.slice(0, 7);
  const rep = await ok('report', { month }, admin);
  assert.equal(rep.shop.sales.total, 1500);
  assert.equal(rep.transfer, 0);
  assert.ok(key);
});

test('payment must be cash or transfer, the API accepts it too, and a cashier without cash.view does not see the drawer total', async () => {
  const { admin, key } = await shop();
  assert.equal((await api('sellItems', { lines: [{ sku: 'PEN', qty: 1 }], payment: 'card' }, admin)).ok, false);
  assert.equal((await v1('POST', '/v1/sales', { requestId: rid(), sales: [{ lines: [{ sku: 'PEN', qty: 1 }], payment: 'bitcoin' }] }, key)).status, 400);
  const sold = await v1('POST', '/v1/sales', { requestId: rid(), sales: [{ externalId: 'T1', lines: [{ sku: 'PEN', qty: 2 }], payment: 'transfer' }] }, key);
  assert.equal(sold.status, 200);
  assert.equal((await ok('load', {}, admin)).cash.shop, 0);
  const seller = await userWith(admin, 'seller9', ['shop.sell']);
  const today = (await ok('inventory', {}, seller.token)).today;
  assert.equal(today.transfer, 3000);
  assert.equal(today.drawer, null);
  assert.equal(google.rows(SALES).at(-1)[15], 'โอน/พร้อมเพย์');
});

test('chart data: income and expense by day and by category, voids taken off, deposits and shares not counted, and only people who can see reports', async () => {
  const { admin } = await shop();
  await ok('sellItems', { lines: [{ sku: 'PEN', qty: 1 }] }, admin);
  await ok('sellItems', { lines: [{ sku: 'BK1', qty: 1 }], payment: 'transfer' }, admin);
  await ok('addTxn', { type: 'income', amount: '100', note: 'บริจาค' }, admin);
  await ok('addTxn', { type: 'expense', amount: '30', note: 'ค่าน้ำ' }, admin);
  const buy = await ok('addTxn', { type: 'expense', amount: '10', note: 'ซื้อสินค้า ปากกา' }, admin);
  await ok('addTxn', { type: 'deposit', amount: '500', memberId: 'M001' }, admin);
  const noReports = await userWith(admin, 'noreport', ['shop.sell']);
  assert.equal((await api('chartData', { range: '30' }, noReports.token)).ok, false);
  const data = await ok('chartData', { range: 'today' }, admin);
  assert.deepEqual(data.totals, { income: 14050, expense: 4000, net: 10050, margin: 71.5 });
  const by = Object.fromEntries(data.categories.map((c) => [c.label, [c.income, c.expense]]));
  assert.deepEqual(by, { 'ขายสินค้า': [4050, 0], 'รายรับอื่น': [10000, 0], 'รายจ่ายอื่น': [0, 3000], 'ซื้อสินค้าเข้า': [0, 1000] });
  assert.equal(data.points.length, 1);
  assert.ok(data.recent.length === 5 && data.recent.every((t) => !('by' in t)));
  await ok('voidTxn', { no: buy.no, reason: 'ผิด' }, admin);
  assert.deepEqual((await ok('chartData', { range: 'today' }, admin)).totals, { income: 14050, expense: 3000, net: 11050, margin: 78.6 });
  const days = await ok('chartData', { range: '30' }, admin);
  assert.equal(days.points.length, 30);
  assert.equal(days.points.at(-1).income, 14050);
  assert.equal((await ok('chartData', { range: 'nonsense' }, admin)).range, '30');
  for (const range of ['week', '7', 'month']) assert.ok((await ok('chartData', { range }, admin)).points.length >= 1);
  const yearly = await ok('chartData', { range: 'all' }, admin);
  assert.equal(yearly.points.length, 1);
  assert.match(yearly.points[0].label, /^\d{4}-\d{2}$/);
  assert.equal((await ok('chartData', { range: 'all' }, admin)).totals.income, 14050);
});


test('a school-account web app address gives the deployment id, and when it cannot be read the admin can enter it without reconnecting', async () => {
  const link = await import('../worker/google-link.js');
  assert.equal(link.deploymentIdOf('https://script.google.com/macros/s/AKfycbxAAAAAAAAAAAAAAAAA/exec'), 'AKfycbxAAAAAAAAAAAAAAAAA');
  assert.equal(link.deploymentIdOf('https://script.google.com/a/macros/school.ac.th/s/AKfycbxBBBBBBBBBBBBBBBBB/exec'), 'AKfycbxBBBBBBBBBBBBBBBBB');
  assert.equal(link.deploymentIdOf('https://script.example/exec'), '');
  const { admin, staff } = await start();
  const m = mockGoogle();
  const world = googleWorld(m);
  for (const k of ['GOOGLE_REFRESH_TOKEN', 'APPS_SCRIPT_ID', 'APPS_SCRIPT_DEPLOYMENT_ID']) delete env[k];
  const sealed = await link.seal(env.API_SECRET, 'refresh-from-code');
  google.props.set('google:auth', JSON.stringify({ scriptId: 'S'.repeat(30), sealed, by: 'ครู', at: '2026-12-28' }));
  try {
    const st = await ok('scriptStatus', {}, admin);
    assert.equal(st.connected, true);
    assert.deepEqual(st.missing, ['APPS_SCRIPT_DEPLOYMENT_ID']);
    const stuck = await ok('syncScript', {}, admin);
    assert.equal(stuck.status, 'not-configured');
    assert.match(stuck.message, /Deployment ID/);
    assert.equal(world.calls.length, 0);
    assert.equal((await api('googleSaveSettings', { deploymentId: 'D'.repeat(25) }, staff)).ok, false);
    assert.equal((await api('googleSaveSettings', { deploymentId: 'short' }, admin)).ok, false);
    assert.equal((await ok('googleSaveSettings', { deploymentId: 'D'.repeat(25) }, admin)).saved, true);
    assert.deepEqual((await ok('scriptStatus', {}, admin)).missing, []);
    assert.equal((await ok('syncScript', {}, admin)).status, 'updated');
    assert.ok(world.calls.some((c) => c.url.includes('/deployments/' + 'D'.repeat(25))));
  } finally { world.restore(); }
});

test('today\'s entries tell the POS screen how a sale was paid', async () => {
  const { admin } = await shop();
  await ok('sellItems', { lines: [{ sku: 'PEN', qty: 1 }], payment: 'transfer' }, admin);
  await ok('sellItems', { lines: [{ sku: 'PEN', qty: 1 }] }, admin);
  const list = (await ok('load', {}, admin)).todayTxns.filter((t) => t.label === 'ขายสินค้า');
  assert.deepEqual(list.map((t) => t.payment).sort(), ['เงินสด', 'โอน/พร้อมเพย์']);
});

/* ---------- เบิกเงิน ---------- */

test('a money requisition needs a different approver, reserves the cash while waiting, and pays out of the shop box only when approved', async () => {
  const { admin, staff } = await start();
  await ok('addTxn', { type: 'opening', amount: '1000' }, admin);
  const asker = await userWith(admin, 'asker', ['requisition.request', 'txn.viewToday']);
  const boss = await userWith(admin, 'boss', ['requisition.approve']);
  const both = await userWith(admin, 'both', ['requisition.request', 'requisition.approve']);
  assert.equal((await api('requestRequisition', { amount: '300', purpose: 'ซื้อของ' }, staff)).ok, false);
  assert.equal((await api('requestRequisition', { amount: '300', purpose: '' }, asker.token)).ok, false);
  assert.equal((await api('requestRequisition', { amount: '0', purpose: 'x' }, asker.token)).ok, false);
  const first = await ok('requestRequisition', { amount: '800', purpose: 'ซื้อวัตถุดิบ' }, asker.token);
  assert.equal(first.status, 'รออนุมัติ');
  // เงินที่ขอไว้แล้วถูกจอง ขอเพิ่มเกินที่เหลือไม่ได้
  const over = await api('requestRequisition', { amount: '300', purpose: 'อีกอย่าง' }, asker.token);
  assert.equal(over.ok, false);
  assert.match(over.error, /ไม่เกิน 200/);
  assert.equal((await ok('load', {}, admin)).cash.shop, 100000);
  // ผู้ขอเห็นเฉพาะของตัวเอง ผู้อนุมัติเห็นทั้งหมด
  const mine = (await ok('load', {}, asker.token)).requisitions;
  assert.deepEqual(mine.map((r) => [r.purpose, r.status, r.requestedBy]), [['ซื้อวัตถุดิบ', 'รออนุมัติ', 'asker']]);
  const own = await ok('requestRequisition', { amount: '100', purpose: 'ของ both' }, both.token);
  assert.equal((await ok('load', {}, boss.token)).requisitions.length, 2);
  assert.equal((await ok('load', {}, asker.token)).requisitions.length, 1);
  // ห้ามอนุมัติของตัวเอง แม้มีสิทธิ์อนุมัติ และคนไม่มีสิทธิ์อนุมัติไม่ได้
  assert.match((await api('decideRequisition', { id: own.id, decision: 'approve' }, both.token)).error, /ไม่ใช่คนเดียวกับผู้ขอ/);
  assert.equal((await api('decideRequisition', { id: first.id, decision: 'approve' }, asker.token)).ok, false);
  // ผู้อนุมัติอนุมัติ: เงินออกจากกล่องร้านค้า มีรายการเงินหนึ่งรายการ
  const paid = await ok('decideRequisition', { id: first.id, decision: 'approve' }, boss.token);
  assert.equal(paid.label, 'เบิกเงิน');
  assert.equal(paid.cash, -80000);
  assert.match(paid.note, /ขอโดย asker อนุมัติโดย boss/);
  assert.equal((await ok('load', {}, admin)).cash.shop, 20000);
  assert.equal((await api('decideRequisition', { id: first.id, decision: 'approve' }, boss.token)).ok, false);
  assert.equal((await ok('load', {}, asker.token)).requisitions[0].status, 'อนุมัติแล้ว');
  // ไม่อนุมัติต้องมีเหตุผล ยกเลิกได้เฉพาะของตัวเอง
  assert.equal((await api('decideRequisition', { id: own.id, decision: 'reject' }, boss.token)).ok, false);
  assert.equal((await ok('decideRequisition', { id: own.id, decision: 'reject', note: 'ยังไม่จำเป็น' }, boss.token)).status, 'ไม่อนุมัติ');
  const again = await ok('requestRequisition', { amount: '50', purpose: 'ค่าถุง' }, asker.token);
  assert.equal((await api('cancelRequisition', { id: again.id }, boss.token)).ok, false);
  assert.equal((await ok('cancelRequisition', { id: again.id }, asker.token)).status, 'ยกเลิกแล้ว');
  // บันทึกเหตุการณ์ต่อท้ายอย่างเดียว
  const events = google.rows('คำขอเบิกเงิน').map((r) => [r[1], r[5]]);
  assert.deepEqual(events, [['ขอเบิกเงิน', 'asker'], ['ขอเบิกเงิน', 'both'], ['อนุมัติ', 'boss'], ['ไม่อนุมัติ', 'boss'], ['ขอเบิกเงิน', 'asker'], ['ยกเลิกคำขอ', 'asker']]);
  // ยกเลิกรายการเบิก (กลับยอด) ใช้ได้ตามปกติ และรายงานนับเป็นรายจ่าย
  const month = (await ok('load', {}, admin)).today.slice(0, 7);
  const report = await ok('report', { month }, admin);
  assert.equal(report.totals.find((t) => t.key === 'requisition').cash, -80000);
  assert.equal((await ok('chartData', { range: 'today' }, admin)).categories.find((c) => c.label === 'เบิกเงิน').expense, 80000);
  await ok('voidTxn', { no: paid.no, reason: 'ผิดคน' }, admin);
  assert.equal((await ok('load', {}, admin)).cash.shop, 100000);
});

test('a requisition cannot be paid after the day is closed or when the cash has gone, and the feature switch respects waiting requests', async () => {
  const { admin } = await start();
  await ok('addTxn', { type: 'opening', amount: '500' }, admin);
  const asker = await userWith(admin, 'asker2', ['requisition.request']);
  const boss = await userWith(admin, 'boss2', ['requisition.approve']);
  const req = await ok('requestRequisition', { amount: '200', purpose: 'ค่าน้ำ' }, asker.token);
  assert.equal((await api('setFeature', { key: 'requisition', enabled: false }, admin)).ok, false);
  await ok('closeDay', { box: 'shop', counted: '500' }, admin);
  assert.match((await api('decideRequisition', { id: req.id, decision: 'approve' }, boss.token)).error, /ปิดยอด/);
  await ok('reopenDay', { box: 'shop' }, admin);
  // เงินหมดไปก่อนอนุมัติ: อนุมัติไม่ได้
  await ok('addTxn', { type: 'expense', amount: '400', note: 'ค่าเช่า' }, admin);
  assert.match((await api('decideRequisition', { id: req.id, decision: 'approve' }, boss.token)).error, /ไม่พอ/);
  await ok('decideRequisition', { id: req.id, decision: 'reject', note: 'เงินไม่พอ' }, boss.token);
  assert.equal((await ok('setFeature', { key: 'requisition', enabled: false }, admin)).features.find((f) => f.key === 'requisition').enabled, false);
  assert.equal((await api('requestRequisition', { amount: '10', purpose: 'x' }, asker.token)).ok, false);
});

/* ---------- ส่งออกข้อมูล ใบสรุปบัญชี นับตามชนิด เครื่องมือปลายปี ---------- */

test('export gives CSV files only to people with the export permission, protects against formulas, and respects its switch', async () => {
  const { admin, staff, txn } = await start();
  await ok('addMembers', { members: [{ name: '=HYPERLINK("http://x")', room: 'ป.6, ห้อง "1"' }] }, admin);
  await txn('deposit', '100');
  assert.equal((await api('exportData', { table: 'members' }, staff)).ok, false);
  const reader = await userWith(admin, 'exporter', ['export.data']);
  const members = await ok('exportData', { table: 'members' }, reader.token);
  assert.match(members.filename, /^wrbl-members-\d{4}-\d{2}-\d{2}\.csv$/);
  assert.ok(members.csv.startsWith('﻿'));
  const lines = members.csv.trim().split('\r\n');
  assert.equal(lines[0].replace('﻿', ''), 'รหัส,ชื่อ,ชั้น,สถานะ,เงินฝาก,หุ้น,ยอดซื้อสินค้า');
  assert.equal(lines[1], 'M001,สมมติ หนึ่ง,ป.5/1,ใช้งาน,100,0,0');
  assert.ok(!lines[2].split(',')[1].startsWith('=') && lines[2].includes('HYPERLINK(""http://x"")'), lines[2]); // ชื่อที่ขึ้นต้นด้วยเครื่องหมายสูตรถูกตัดออกตั้งแต่ตอนรับข้อมูล และตอนส่งออกกันซ้ำอีกชั้น
  assert.ok(lines[2].includes('"ป.6, ห้อง ""1"""'));
  const txns = await ok('exportData', { table: 'txns' }, admin);
  assert.equal(txns.rows, 1);
  assert.match(txns.csv, /ฝากเงิน/);
  await ok('closeDay', { box: 'shop', counted: '100' }, admin);
  assert.equal((await ok('exportData', { table: 'closings' }, admin)).rows, 1);
  assert.equal((await api('exportData', { table: 'users' }, admin)).ok, false);
  await ok('setFeature', { key: 'export', enabled: false }, admin);
  assert.equal((await api('exportData', { table: 'members' }, admin)).ok, false);
});

test('a member statement shows running balances for a date range, and needs the history permission and its switch', async () => {
  const { admin, staff, txn } = await start();
  await txn('deposit', '100');
  await txn('buyShare', '50');
  await txn('withdraw', '30');
  const full = await ok('memberStatement', { id: 'M001' }, staff);
  assert.deepEqual(full.rows.map((r) => [r.label, r.balanceSavings, r.balanceShares]), [['ฝากเงิน', 10000, 0], ['ซื้อหุ้น', 10000, 5000], ['ถอนเงิน', 7000, 5000]]);
  assert.deepEqual(full.closing, { savings: 7000, shares: 5000 });
  assert.equal(full.member.name, 'สมมติ หนึ่ง');
  const tomorrow = new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10);
  const later = await ok('memberStatement', { id: 'M001', from: tomorrow }, staff);
  assert.equal(later.rows.length, 0);
  assert.deepEqual(later.opening, { savings: 7000, shares: 5000 });
  assert.equal((await api('memberStatement', { id: 'M001', from: 'not-a-date' }, staff)).ok, false);
  assert.equal((await api('memberStatement', { id: 'M999' }, staff)).ok, false);
  const none = await userWith(admin, 'nohistory', ['txn.deposit']);
  assert.equal((await api('memberStatement', { id: 'M001' }, none.token)).ok, false);
  await ok('setFeature', { key: 'statement', enabled: false }, admin);
  assert.equal((await api('memberStatement', { id: 'M001' }, staff)).ok, false);
});

test('counting by denomination must add up to the counted amount, is stored with the closing, and respects its switch', async () => {
  const { admin } = await start();
  await ok('addTxn', { type: 'opening', amount: '1000.50' }, admin);
  const bad = await api('closeDay', { box: 'shop', counted: '1000.50', denoms: { '500': 1, '100': 4 } }, admin);
  assert.equal(bad.ok, false);
  assert.match(bad.error, /ไม่ตรง/);
  assert.equal((await api('closeDay', { box: 'shop', counted: '1000.50', denoms: { '3': 1 } }, admin)).ok, false);
  assert.equal((await api('closeDay', { box: 'shop', counted: '1000.50', denoms: { '500': -1 } }, admin)).ok, false);
  const done = await ok('closeDay', { box: 'shop', counted: '1000.50', denoms: { '500': 1, '100': 4, '50': 2, '0.5': 1, '20': 0 } }, admin);
  assert.equal(done.detail, '500×1, 100×4, 50×2, 0.5×1');
  assert.equal(google.rows('ปิดยอดรายวัน')[0][9], '500×1, 100×4, 50×2, 0.5×1');
  assert.equal((await ok('load', {}, admin)).closings[0].detail, '500×1, 100×4, 50×2, 0.5×1');
  await ok('reopenDay', { box: 'shop' }, admin);
  await ok('setFeature', { key: 'denominations', enabled: false }, admin);
  assert.equal((await api('closeDay', { box: 'shop', counted: '1000.50', denoms: { '500': 1 } }, admin)).ok, false);
  assert.equal((await ok('closeDay', { box: 'shop', counted: '1000.50' }, admin)).detail, '');
});

test('year-end tools: import a list, promote whole classes at once, close graduates who have no balance, with permissions and a switch', async () => {
  const { admin, staff, txn } = await start();
  const csv = 'ชื่อ,ชั้น\n"สมศรี, ใจดี",ป.6/1\nสมหมาย\tป.6/1\nสมปอง,ป.5/1\n';
  const clerk = await userWith(admin, 'clerk3', ['members.edit']);
  assert.equal((await api('importMembers', { csv }, clerk.token)).ok, false);
  assert.equal(await ok('importMembers', { csv }, admin), 3);
  assert.equal((await api('importMembers', { csv: 'สมปอง,ป.5/1' }, admin)).ok, false);
  assert.equal((await api('importMembers', { csv: '' }, admin)).ok, false);
  const names = (await ok('load', {}, admin)).members.map((m) => [m.name, m.room]);
  assert.deepEqual(names, [['สมมติ หนึ่ง', 'ป.5/1'], ['สมศรี, ใจดี', 'ป.6/1'], ['สมหมาย', 'ป.6/1'], ['สมปอง', 'ป.5/1']]);
  // เลื่อนชั้นพร้อมกัน: ป.5/1 เป็น ป.6/1 และ ป.6/1 เป็น ม.1 ไม่ซ้อนกัน
  await txn('deposit', '10');
  assert.equal((await api('promoteRooms', { moves: [{ from: 'ป.5/1', to: 'ป.6/1' }] }, staff)).ok, false);
  assert.equal((await api('promoteRooms', { moves: [] }, clerk.token)).ok, false);
  assert.equal((await api('promoteRooms', { moves: [{ from: 'ป.5/1', to: 'ก' }, { from: 'ป.5/1', to: 'ข' }] }, clerk.token)).ok, false);
  const moved = await ok('promoteRooms', { moves: [{ from: 'ป.5/1', to: 'ป.6/1' }, { from: 'ป.6/1', to: 'ม.1' }] }, clerk.token);
  assert.equal(moved.moved, 4);
  assert.deepEqual((await ok('load', {}, admin)).members.map((m) => m.room), ['ป.6/1', 'ม.1', 'ม.1', 'ป.6/1']);
  // ปิดบัญชีผู้จบ: คนที่มีเงินฝากอยู่ ถูกข้ามและรายงานกลับ
  const result = await ok('closeGraduates', { room: 'ป.6/1' }, clerk.token);
  assert.equal(result.closed, 1);
  assert.deepEqual(result.skipped.map((x) => [x.id, x.savings]), [['M001', 1000]]);
  const members = (await ok('load', {}, admin)).members;
  assert.deepEqual(members.map((m) => m.active), [true, true, true, false]);
  assert.equal((await api('closeGraduates', { room: 'ไม่มีชั้นนี้' }, clerk.token)).ok, false);
  await ok('setFeature', { key: 'yearEnd', enabled: false }, admin);
  assert.equal((await api('promoteRooms', { moves: [{ from: 'ม.1', to: 'ม.2' }] }, clerk.token)).ok, false);
});

/* ---------- SQLite เป็นฐานข้อมูลหลัก มี Google Sheets เป็นสำเนาที่ซิงค์ตาม ---------- */

/** ผูก Durable Object จำลอง (Hub จริงบน node:sqlite) ให้ Worker ใช้ และคุมให้ Google ล่มได้ */
function withSqlite() {
  const jobs = [];
  const real = globalThis.fetch;
  const net = { down: false };
  const hub = new Hub({
    sql: nodeSql(new DatabaseSync(':memory:')), secret: env.API_SECRET, defs: SCHEMA, scriptUrl: env.APPS_SCRIPT_URL,
    fetchFn: async (url, init) => {
      if (net.down) throw new Error('offline');
      const fake = net.override && net.override(JSON.parse(init.body));
      return fake ? new Response(JSON.stringify(fake)) : real(url, init);
    },
    trigger: (fn) => { jobs.push(fn().catch(() => {})); }
  });
  env.DB = { idFromName: () => 'wrbl', get: () => ({ fetch: async (url, init) => Response.json(await hub.handle(JSON.parse(init.body))) }) };
  return { hub, net, flush: async () => { while (jobs.length) await jobs.shift(); }, off: () => { delete env.DB; } };
}
const sheetRowsOf = (name) => google.rows(name).filter((r) => r[0] !== '' && r[0] !== undefined);

test('before the move the database object just forwards to the Sheet, and only an admin can move the data', async () => {
  const sq = withSqlite();
  try {
    const { admin, staff, txn } = await start();
    await txn('deposit', '100');
    assert.equal(google.rows('รายการเงิน').length, 1);
    const status = await ok('sqliteStatus', {}, admin);
    assert.equal(status.available, true);
    assert.equal(status.primary, false);
    assert.equal((await api('sqliteStatus', {}, staff)).ok, false);
    assert.equal((await api('sqliteImport', {}, staff)).ok, false);
    assert.equal((await api('sqliteImport', {}, admin)).ok, true);
    assert.equal((await api('sqliteImport', {}, admin)).ok, false); // ทำซ้ำไม่ได้
  } finally { sq.off(); }
});

test('after the move SQLite serves every read and write even if Google is down, and the Sheet copy catches up in order', async () => {
  const { admin, key } = await shop(); // ข้อมูลเดิมในชีต: สมาชิก ธุรกรรม สินค้า สต็อก บันทึก
  const sq = withSqlite();
  try {
    await ok('addTxn', { type: 'deposit', amount: '50', memberId: 'M001' }, admin);
    const before = { txns: sheetRowsOf('รายการเงิน').length, log: sheetRowsOf('บันทึกทุกคำขอ').length, products: sheetRowsOf('สินค้า').length };
    const moved = await ok('sqliteImport', {}, admin);
    assert.equal(moved.primary, true);
    assert.equal(moved.counts.txns, before.txns);
    assert.equal(moved.counts.products, before.products);
    assert.equal(moved.pending, 0);
    // Google ล่ม: ยังอ่านและบันทึกได้ทั้งหมด (ฝาก ขาย ปิดยอด ดูบันทึก)
    sq.net.down = true;
    const dep = await ok('addTxn', { type: 'deposit', amount: '25', memberId: 'M001' }, admin);
    assert.equal(dep.savingsAfter, 7500);
    assert.equal((await ok('sellItems', { lines: [{ sku: 'PEN', qty: 2 }], payment: 'transfer' }, admin)).sales[0].amount, 30);
    assert.equal((await ok('inventory', {}, admin)).products.find((p) => p.sku === 'PEN').stock, 8);
    assert.equal((await v1('GET', '/v1/inventory?sku=PEN', undefined, key)).data.products[0].stock, 8);
    assert.equal((await ok('load', {}, admin)).members[0].savings, 7500);
    await sq.flush();
    let status = await ok('sqliteStatus', {}, admin);
    assert.ok(status.pending >= 2);
    assert.ok(status.stuck && status.stuck.tries >= 1);
    assert.equal(google.rows('รายการเงิน').length, before.txns); // ชีตยังไม่ได้อะไรเพิ่ม
    // Google กลับมา: ซิงค์แล้วชีตตรงกับ SQLite ทุกแผ่น และลายเซ็นของบันทึกในชีตต่อเนื่องถูกต้อง
    sq.net.down = false;
    status = await ok('sqliteSync', {}, admin);
    assert.equal(status.pending, 0);
    assert.equal(status.stuck, null);
    const same = await ok('sqliteVerify', {}, admin);
    assert.equal(same.same, true, JSON.stringify(same.rows));
    assert.equal(google.rows('รายการเงิน').length, before.txns + 2);
    assert.equal(JSON.parse(google.context.doPost({ postData: { contents: JSON.stringify({ op: 'verifyLog', secret: env.API_SECRET }) } })).data.ok, true);
    // ชีตกับ SQLite ได้ลายเซ็นของบันทึกเหมือนกันทุกแถว
    const sheetSigs = sheetRowsOf('บันทึกทุกคำขอ').map((r) => r[11]);
    const sqlSigs = sq.hub.sql.all("SELECT cells FROM rows WHERE sheet = 'activity' ORDER BY n").map((r) => JSON.parse(r.cells)[11]);
    assert.deepEqual(sheetSigs.slice(0, sqlSigs.length), sqlSigs.slice(0, sheetSigs.length));
  } finally { sq.off(); }
});

test('sessions, PINs and permissions carry over the move, and the move is refused if the log in the Sheet was edited by hand', async () => {
  const { admin, staff } = await start();
  const sq = withSqlite();
  try {
    // ลายเซ็นของบันทึกในชีตถูกแก้ด้วยมือ: ไม่ย้าย และไม่เปลี่ยนอะไร
    google.sheets.get('บันทึกทุกคำขอ').cells[2][7] = 'แก้ด้วยมือ';
    const refused = await api('sqliteImport', {}, admin);
    assert.equal(refused.ok, false);
    assert.match(refused.error, /ชีตตรวจพบว่าบันทึกถูกแก้ไข.*แถวที่? ?\d|แถว 3/);
    assert.equal((await ok('sqliteStatus', {}, admin)).primary, false);
    google.sheets.get('บันทึกทุกคำขอ').cells[2][7] = google.rows('บันทึกทุกคำขอ')[1][7]; // (ยังผิดอยู่ ใช้ล้างด้านล่าง)
  } finally { sq.off(); }
  // ใช้ชีตใหม่ที่ไม่ถูกแก้ แล้วย้าย
  const { admin: admin2, staff: staff2 } = await (async () => { google = fakeGoogle(); google.context.setup(); env.API_SECRET = google.props.get('apiSecret'); return start(); })();
  const sq2 = withSqlite();
  try {
    await ok('sqliteImport', {}, admin2);
    // โทเคนเดิมใช้ต่อได้ ผู้ใช้และ PIN เดิมเข้าได้ และสิทธิ์ยังเป็นตามเดิม
    assert.equal((await ok('load', {}, admin2)).user.role, 'admin');
    assert.equal((await ok('load', {}, staff2)).user.name, 'เจ้าหน้าที่');
    const again = (await ok('login', { name: 'เจ้าหน้าที่', pin: '739104' })).token;
    assert.ok(again);
    assert.equal((await api('login', { name: 'เจ้าหน้าที่', pin: '000000' })).ok, false);
    // ตั้งผู้ใช้ใหม่หลังย้าย อยู่ใน SQLite และไปอยู่ในชีตหลังซิงค์
    await ok('saveUser', { name: 'ใหม่', pin: '264813' }, admin2);
    await sq2.flush();
    await ok('sqliteSync', {}, admin2);
    assert.ok([...google.props.keys()].includes('user:ใหม่'));
    assert.ok(staff && admin);
  } finally { sq2.off(); }
});

test('moving back to the Sheet is allowed only when nothing is waiting to be copied', async () => {
  const { admin } = await start();
  const sq = withSqlite();
  try {
    await ok('sqliteImport', {}, admin);
    sq.net.down = true;
    await ok('addTxn', { type: 'income', amount: '10', note: 'ทดสอบ' }, admin);
    const refused = await api('sqliteRevert', {}, admin);
    assert.equal(refused.ok, false);
    assert.match(refused.error, /รอส่ง/);
    assert.equal((await ok('sqliteStatus', {}, admin)).primary, true);
    sq.net.down = false;
    assert.equal((await ok('sqliteRevert', {}, admin)).primary, false);
    // กลับมาใช้ชีตตรง ๆ: เขียนแล้วเห็นในชีตทันที และข้อมูลที่เขียนระหว่างใช้ SQLite อยู่ในชีตครบ
    assert.equal(google.rows('รายการเงิน').length, 1);
    await ok('addTxn', { type: 'income', amount: '5', note: 'หลังกลับ' }, admin);
    assert.equal(google.rows('รายการเงิน').length, 2);
    // ย้ายใหม่ได้อีกครั้ง
    assert.equal((await ok('sqliteImport', {}, admin)).counts.txns, 2);
  } finally { sq.off(); }
});

test('a stuck copy is reported, can be skipped by an admin, and without the binding the screens say how to set it up', async () => {
  const { admin } = await start();
  const sq = withSqlite();
  try {
    await ok('sqliteImport', {}, admin);
    sq.hub.sql.run('INSERT INTO mirror (body, at, tries, error) VALUES (?, ?, 3, ?)', [JSON.stringify({ kind: 'commit', ops: [{ op: 'append', sheet: 'nosuch', rows: [['x']] }] }), Date.now(), 'script']);
    const status = await ok('sqliteStatus', {}, admin);
    assert.equal(status.stuck.tries, 3);
    await ok('sqliteSkip', {}, admin);
    await sq.flush();
    assert.equal((await ok('sqliteStatus', {}, admin)).pending, 0);
    assert.equal((await api('sqliteSkip', {}, admin)).ok, false);
  } finally { sq.off(); }
  assert.equal((await ok('sqliteStatus', {}, admin)).available, false);
  assert.match((await api('sqliteImport', {}, admin)).error, /Durable Object/);
});

test('if the Sheet itself says the log is intact but the recomputed signatures differ, the move goes ahead and only new entries are verified from there', async () => {
  const { admin } = await start();
  const sq = withSqlite();
  try {
    // ทำให้ SQLite คำนวณซ้ำแล้วไม่ตรงกับที่เก็บในชีต แต่ชีตเองยืนยันว่าบันทึกครบ (จำลองข้อมูลที่อ่านออกมาในรูปที่ต่างจากที่ชีตใช้ตรวจ)
    google.sheets.get('บันทึกทุกคำขอ').cells[2][7] = 'รูปที่ต่างกัน';
    sq.net.override = (body) => (body.op === 'verifyLog' ? { ok: true, data: { total: 99, ok: true, badRow: 0 } } : null);
    const moved = await ok('sqliteImport', {}, admin);
    sq.net.override = null;
    assert.equal(moved.primary, true);
    // ส่วนเดิมถือว่าผ่านแล้ว บันทึกใหม่ต่อสายและตรวจได้
    assert.equal((await ok('verifyLog', {}, admin)).ok, true);
    await ok('addTxn', { type: 'income', amount: '5', note: 'หลังย้าย' }, admin);
    const after = await ok('verifyLog', {}, admin);
    assert.equal(after.ok, true);
    assert.ok(after.total > 3);
    // แก้บันทึกใหม่ (หลังย้าย) ใน SQLite ต้องตรวจพบ และแก้แถวสุดท้ายของส่วนเดิมก็ตรวจพบ
    sq.hub.sql.run("UPDATE rows SET cells = json_set(cells, '$[7]', 'แก้') WHERE sheet = 'activity' AND n = (SELECT MAX(n) FROM rows WHERE sheet = 'activity')");
    assert.equal((await ok('verifyLog', {}, admin)).ok, false);
  } finally { sq.off(); }
});

test('the move reports the row the Sheet found edited, and refuses when the Sheet cannot be asked', async () => {
  const { admin } = await start();
  const sq = withSqlite();
  try {
    google.sheets.get('บันทึกทุกคำขอ').cells[2][7] = 'แก้ด้วยมือ';
    const refused = await api('sqliteImport', {}, admin);
    assert.equal(refused.ok, false);
    assert.match(refused.error, /เริ่มที่แถว 3/);
    sq.net.override = (body) => (body.op === 'verifyLog' ? { ok: false, error: 'script' } : null);
    assert.match((await api('sqliteImport', {}, admin)).error, /Apps Script/);
    assert.equal((await ok('sqliteStatus', {}, admin)).primary, false);
  } finally { sq.off(); }
});

test('the database object calls fetch the way Cloudflare requires, and SQLITE_DISABLED bypasses it', async () => {
  // Cloudflare ปฏิเสธการเรียก fetch ถ้า this ไม่ใช่ globalThis (Illegal invocation) แต่ Node ไม่ปฏิเสธ จึงจำลองข้อห้ามนี้
  const real = globalThis.fetch;
  globalThis.fetch = function strict(url, init) {
    if (this !== undefined && this !== globalThis) throw new TypeError('Illegal invocation');
    return real(url, init);
  };
  try {
    const hub = new Hub({ sql: nodeSql(new DatabaseSync(':memory:')), secret: env.API_SECRET, defs: SCHEMA, scriptUrl: env.APPS_SCRIPT_URL }); // ไม่ส่ง fetchFn: ใช้ค่าเริ่มต้นเหมือนใน Durable Object จริง
    const forwarded = await hub.handle({ op: 'info' });
    assert.equal(forwarded.ok, true, JSON.stringify(forwarded));
    assert.equal(forwarded.data.adapter, 8);
    assert.equal((await hub.handle({ op: 'scriptInfo' })).ok, true);
  } finally { globalThis.fetch = real; }
  // สวิตช์ฉุกเฉิน: ตั้ง SQLITE_DISABLED=1 แล้ว Worker ไม่แตะตัวกลางเลย
  const { admin } = await start();
  env.DB = { idFromName: () => 'x', get: () => ({ fetch: async () => { throw new Error('ต้องไม่ถูกเรียก'); } }) };
  env.SQLITE_DISABLED = '1';
  try {
    assert.equal((await ok('load', {}, admin)).user.role, 'admin');
    await ok('addTxn', { type: 'income', amount: '5', note: 'ทดสอบ' }, admin);
  } finally { delete env.DB; delete env.SQLITE_DISABLED; }
});

/* ---------- batch 2: เคลียร์เงินเบิก, สัดส่วนหุ้น, สรุปประจำวัน, สั่งซื้อ, ต้นทุน, ส่วนลด, แจ้งเตือน, การเข้าใช้งาน ---------- */

test('clearing a requisition: a different person records what was really spent, the change goes back into the shop box, and the rules hold', async () => {
  const { admin } = await start();
  await ok('addTxn', { type: 'opening', amount: '1000' }, admin);
  const asker = await userWith(admin, 'asker5', ['requisition.request']);
  const boss = await userWith(admin, 'boss5', ['requisition.approve']);
  const boss2 = await userWith(admin, 'boss6', ['requisition.approve']);
  const req = await ok('requestRequisition', { amount: '300', purpose: 'ซื้อวัตถุดิบ' }, asker.token);
  // ยังไม่อนุมัติ เคลียร์ไม่ได้
  assert.match((await api('clearRequisition', { id: req.id, spent: '100', note: 'ใบเสร็จ 1' }, boss.token)).error, /อนุมัติและจ่ายเงินแล้ว/);
  await ok('decideRequisition', { id: req.id, decision: 'approve' }, boss.token);
  assert.equal((await ok('load', {}, admin)).cash.shop, 70000);
  // ผู้ขอเคลียร์เองไม่ได้ ใช้จริงเกินที่เบิกไม่ได้ ต้องมีรายการที่ซื้อ
  const both = await userWith(admin, 'both5', ['requisition.request', 'requisition.approve']);
  const own = await ok('requestRequisition', { amount: '50', purpose: 'ของ both' }, both.token);
  await ok('decideRequisition', { id: own.id, decision: 'approve' }, boss.token);
  assert.match((await api('clearRequisition', { id: own.id, spent: '10', note: 'x' }, both.token)).error, /ไม่ใช่คนเดียวกับผู้ขอ/);
  assert.match((await api('clearRequisition', { id: req.id, spent: '300.01', note: 'x' }, boss.token)).error, /มากกว่าที่เบิก/);
  assert.equal((await api('clearRequisition', { id: req.id, spent: '100', note: '' }, boss.token)).ok, false);
  assert.equal((await api('clearRequisition', { id: req.id, spent: '100', note: 'ใบเสร็จ' }, asker.token)).ok, false);
  const done = await ok('clearRequisition', { id: req.id, spent: '240.50', note: 'ใบเสร็จ 8812' }, boss2.token);
  assert.equal(done.label, 'คืนเงินเบิก');
  assert.equal(done.cash, 5950);
  assert.equal(done.request.spent, 24050);
  assert.equal((await ok('load', {}, admin)).cash.shop, 70000 - 5000 + 5950);
  const shown = (await ok('load', {}, asker.token)).requisitions.find((r) => r.id === req.id);
  assert.deepEqual([shown.cleared, shown.spent, shown.returned, shown.clearedBy], [true, 24050, 5950, 'boss6']);
  assert.match((await api('clearRequisition', { id: req.id, spent: '1', note: 'x' }, boss.token)).error, /เคลียร์แล้ว/);
  // ใช้จริงเท่าที่เบิก: ไม่มีเงินทอน ไม่มีรายการเงินเพิ่ม
  const exact = await ok('clearRequisition', { id: own.id, spent: '50', note: 'ครบ' }, boss2.token);
  assert.equal(exact.request.returned, 0);
  assert.equal(exact.cash, undefined);
  // รายงานนับเฉพาะที่ใช้จริง: เบิก 300 คืน 59.50 และ เบิก 50 ใช้ครบ
  const month = (await ok('load', {}, admin)).today.slice(0, 7);
  const rep = await ok('report', { month }, admin);
  assert.equal(rep.totals.find((t) => t.key === 'requisitionReturn').cash, 5950);
  const chart = await ok('chartData', { range: 'today' }, admin);
  assert.equal(chart.categories.find((c) => c.label === 'เบิกเงิน').expense, 30000 + 5000 - 5950);
  // เงินวันที่ปิดยอดแล้วรับเงินทอนไม่ได้
  const late = await ok('requestRequisition', { amount: '20', purpose: 'ค่าน้ำ' }, asker.token);
  await ok('decideRequisition', { id: late.id, decision: 'approve' }, boss.token);
  await ok('closeDay', { box: 'shop', counted: String((await ok('load', {}, admin)).cash.shop / 100) }, admin);
  assert.match((await api('clearRequisition', { id: late.id, spent: '5', note: 'x' }, boss2.token)).error, /ปิดยอด/);
  assert.equal((await ok('clearRequisition', { id: late.id, spent: '20', note: 'ครบ' }, boss2.token)).request.returned, 0);
  await ok('setFeature', { key: 'requisitionClearing', enabled: false }, admin);
  assert.equal((await api('clearRequisition', { id: req.id, spent: '1', note: 'x' }, boss.token)).ok, false);
});

test('share ownership percentages are in the report only with the switches on and the permission to see members', async () => {
  const { admin, txn } = await start();
  await ok('addMembers', { members: [{ name: 'สอง', room: 'ป.5/1' }, { name: 'สาม', room: 'ป.5/1' }] }, admin);
  await ok('addTxn', { type: 'buyShare', amount: '300', memberId: 'M001' }, admin);
  await ok('addTxn', { type: 'buyShare', amount: '100', memberId: 'M002' }, admin);
  assert.ok(txn);
  const month = (await ok('load', {}, admin)).today.slice(0, 7);
  const rep = await ok('report', { month }, admin);
  assert.equal(rep.holders.total, 40000);
  assert.deepEqual(rep.holders.members.map((m) => [m.id, m.percent]), [['M001', 75], ['M002', 25]]);
  const viewer = await userWith(admin, 'viewer5', ['report.view']);
  assert.equal((await ok('report', { month }, viewer.token)).holders, null);
  await ok('setFeature', { key: 'shareChart', enabled: false }, admin);
  assert.equal((await ok('report', { month }, admin)).holders, null);
});

test('the day report adds up one day: sales by seller, cash and transfer, other money, closings, and refuses future days', async () => {
  const { admin } = await shop();
  await ok('sellItems', { lines: [{ sku: 'PEN', qty: 2 }] }, admin);
  const t = await ok('sellItems', { lines: [{ sku: 'BK1', qty: 1 }], payment: 'transfer' }, admin);
  await ok('addTxn', { type: 'income', amount: '100', note: 'บริจาค' }, admin);
  await ok('addTxn', { type: 'expense', amount: '10', note: 'ค่าถุง' }, admin);
  await ok('addTxn', { type: 'deposit', amount: '40', memberId: 'M001' }, admin);
  const seller = await userWith(admin, 'seller5', ['shop.sell']);
  await ok('sellItems', { lines: [{ sku: 'PEN', qty: 1 }] }, seller.token);
  await ok('voidTxn', { no: t.sales[0].no, reason: 'ผิด' }, admin);
  const r = await ok('dayReport', {}, admin);
  assert.deepEqual(r.sales, { bills: 2, cancelled: 1, total: 4500, cash: 4500, transfer: 0 });
  assert.deepEqual(r.sellers.map((s) => [s.name, s.bills, s.total]), [['ครู', 1, 3000], ['seller5', 1, 1500]]);
  assert.equal(r.income, 10000);
  assert.equal(r.expense, 1000);
  assert.equal(r.savings.deposit, 4000);
  assert.equal(r.boxes.shop.endOfDay, 4500 + 10000 - 1000 + 4000);
  await ok('closeDay', { box: 'shop', counted: String(r.boxes.shop.endOfDay / 100) }, admin);
  assert.equal((await ok('dayReport', {}, admin)).closings[0].diff, 0);
  assert.equal((await api('dayReport', { date: '2999-01-01' }, admin)).ok, false);
  assert.equal((await api('dayReport', { date: 'x' }, admin)).ok, false);
  assert.equal((await ok('dayReport', { date: '2000-01-01' }, admin)).sales.total, 0);
  const none = await userWith(admin, 'nov5', ['shop.sell']);
  assert.equal((await api('dayReport', {}, none.token)).ok, false);
  await ok('setFeature', { key: 'dayReport', enabled: false }, admin);
  assert.equal((await api('dayReport', {}, admin)).ok, false);
});

test('the reorder list shows only products at or below their reorder point, with a suggested quantity, and needs a shop permission', async () => {
  const { admin } = await shop();
  await ok('saveProducts', { products: [{ sku: 'PEN', name: 'ปากกา', price: '15', reorder: 8 }, { sku: 'BK1', name: 'สมุด', price: '25.5', reorder: 4 }] }, admin);
  let list = await ok('reorderList', {}, admin);
  assert.deepEqual(list.items.map((i) => [i.sku, i.stock, i.reorder, i.suggest]), [['BK1', 4, 4, 4]]);
  await ok('sellItems', { lines: [{ sku: 'PEN', qty: 3 }] }, admin);
  list = await ok('reorderList', {}, admin);
  assert.deepEqual(list.items.map((i) => [i.sku, i.stock, i.suggest]), [['BK1', 4, 4], ['PEN', 7, 9]]);
  assert.equal(list.estimate, 0); // ยังไม่ได้ตั้งต้นทุน
  assert.equal(list.withoutCost, 2);
  const none = await userWith(admin, 'noshop5', ['report.view']);
  assert.equal((await api('reorderList', {}, none.token)).ok, false);
  await ok('setFeature', { key: 'reorderList', enabled: false }, admin);
  assert.equal((await api('reorderList', {}, admin)).ok, false);
});

test('product cost: needs the product permission, shows in the inventory only to those who may set it, feeds the estimated profit and the reorder cost', async () => {
  const { admin } = await shop();
  const keeper = await userWith(admin, 'keeper5', ['shop.products', 'shop.stock', 'shop.view']);
  const seller = await userWith(admin, 'seller6', ['shop.sell']);
  assert.equal((await api('setCost', { sku: 'PEN', cost: '9' }, seller.token)).ok, false);
  assert.equal((await api('setCost', { sku: 'NOPE', cost: '9' }, keeper.token)).ok, false);
  assert.equal((await api('setCost', { sku: 'PEN', cost: 'abc' }, keeper.token)).ok, false);
  await ok('setCost', { sku: 'PEN', cost: '9' }, keeper.token);
  assert.equal(google.rows('สินค้า').find((r) => r[0] === 'PEN')[10], 9);
  assert.equal((await ok('inventory', {}, keeper.token)).products.find((p) => p.sku === 'PEN').cost, 9);
  assert.equal((await ok('inventory', {}, seller.token)).products.find((p) => p.sku === 'PEN').cost, undefined);
  assert.equal((await v1Inventory(admin)).find((p) => p.sku === 'PEN').cost, undefined); // ส่งออกทาง API ไม่มีต้นทุน
  // ขาย 4 ปากกา (ราคา 15 ต้นทุน 9) และสมุดที่ยังไม่ตั้งต้นทุน
  await ok('sellItems', { lines: [{ sku: 'PEN', qty: 4 }, { sku: 'BK1', qty: 1 }] }, admin);
  const month = (await ok('load', {}, admin)).today.slice(0, 7);
  const rep = await ok('report', { month }, admin);
  assert.deepEqual(rep.shop.profit, { estimated: (1500 - 900) * 4, withCost: 1, withoutCost: 1 });
  await ok('saveProducts', { products: [{ sku: 'PEN', name: 'ปากกา', price: '15', reorder: 8 }] }, admin);
  await ok('sellItems', { lines: [{ sku: 'PEN', qty: 2 }] }, admin);
  const list = await ok('reorderList', {}, admin);
  const pen = list.items.find((i) => i.sku === 'PEN');
  assert.deepEqual([pen.stock, pen.suggest, pen.cost, pen.total], [4, 12, 900, 900 * 12]);
  await ok('setCost', { sku: 'PEN', cost: '' }, keeper.token);
  assert.equal(google.rows('สินค้า').find((r) => r[0] === 'PEN')[10], 0);
  await ok('setFeature', { key: 'profit', enabled: false }, admin);
  assert.equal((await ok('report', { month }, admin)).shop.profit, null);
  assert.equal((await api('setCost', { sku: 'PEN', cost: '5' }, keeper.token)).ok, false);
});
async function v1Inventory(admin) {
  const key = (await ok('createApiKey', { name: 'อ่าน', scopes: ['inventory.read'] }, admin)).key;
  return (await v1('GET', '/v1/inventory', undefined, key)).data.products;
}

test('discounts: only with the permission and the switch, smaller than the total, stored as the amount after discount, and sent on the sale event', async () => {
  const { admin, key } = await shop();
  const seller = await userWith(admin, 'seller7', ['shop.sell']);
  const giver = await userWith(admin, 'giver7', ['shop.sell', 'shop.discount']);
  const lines = [{ sku: 'PEN', qty: 2 }]; // 30 บาท
  assert.equal((await api('sellItems', { lines, discount: '5' }, seller.token)).ok, false);
  assert.equal((await api('sellItems', { lines, discount: '30' }, giver.token)).ok, false);
  assert.equal((await api('sellItems', { lines, discount: '31' }, giver.token)).ok, false);
  assert.equal((await api('sellItems', { lines, discount: 'x' }, giver.token)).ok, false);
  const sold = (await ok('sellItems', { lines, discount: '5.50' }, giver.token)).sales[0];
  assert.equal(sold.amount, 24.5);
  assert.equal(sold.discount, 5.5);
  const row = google.rows('รายการเงิน').at(-1);
  assert.deepEqual([row[6], row[9]], [24.5, 24.5]);
  assert.match(row[7], /ส่วนลด 5.50 บาท/);
  const state = await ok('load', {}, admin);
  assert.equal(state.cash.shop, 2450);
  assert.equal((await ok('inventory', {}, admin)).today.total, 2450);
  const via = await v1('POST', '/v1/sales', { requestId: rid(), sales: [{ externalId: 'D1', lines: [{ sku: 'PEN', qty: 1 }], discount: 5 }] }, key);
  assert.equal(via.status, 200);
  assert.equal(via.data.sales[0].amount, 10);
  await ok('setFeature', { key: 'discounts', enabled: false }, admin);
  assert.equal((await api('sellItems', { lines, discount: '1' }, admin)).ok, false);
  assert.equal((await ok('sellItems', { lines }, admin)).sales[0].amount, 30);
});

test('alerts go out only when the switch is on: a new requisition, a new share refund request, and a product that just reached its reorder point', async () => {
  const { admin } = await shop();
  await ok('saveProducts', { products: [{ sku: 'PEN', name: 'ปากกา', price: '15', reorder: 8 }] }, admin);
  await ok('addTxn', { type: 'opening', amount: '500' }, admin);
  await ok('addTxn', { type: 'buyShare', amount: '100', memberId: 'M001' }, admin);
  const hook = await ok('createHook', { name: 'บอท', url: HOOK_URL, events: ['alert.requisition', 'alert.refund', 'alert.stock'] }, admin);
  assert.ok(hook.id);
  const out = outside(() => new Response('ok'));
  const asker = await userWith(admin, 'asker7', ['requisition.request', 'txn.refundShare']);
  try {
    const sent = async () => { const jobs = []; await worker.scheduled({}, env, { waitUntil: (p) => jobs.push(p) }); await Promise.all(jobs); return out.calls.map((c) => c.json); };
    await ok('requestRequisition', { amount: '40', purpose: 'ซื้อถุง' }, asker.token);
    await ok('requestRefund', { memberId: 'M001', amount: '10', note: 'x' }, asker.token);
    await ok('sellItems', { lines: [{ sku: 'PEN', qty: 1 }] }, admin); // 10 -> 9 ยังไม่ถึงจุด
    await ok('sellItems', { lines: [{ sku: 'PEN', qty: 1 }] }, admin); // 9 -> 8 ถึงจุด
    await ok('sellItems', { lines: [{ sku: 'PEN', qty: 1 }] }, admin); // 8 -> 7 ผ่านจุดไปแล้ว ไม่แจ้งซ้ำ
    const bodies = await sent();
    const types = bodies.flatMap((b) => (b.alerts || []).map((a) => a.type)).sort();
    assert.deepEqual(types, ['alert.refund', 'alert.requisition', 'alert.stock']);
    const text = bodies.flatMap((b) => b.alerts || []).map((a) => a.text).join(' | ');
    assert.match(text, /ซื้อถุง/);
    assert.match(text, /ปากกา เหลือ 8/);
    // ปิดฟีเจอร์แล้วไม่ส่ง
    out.calls.length = 0;
    await ok('setFeature', { key: 'alerts', enabled: false }, admin);
    await ok('requestRequisition', { amount: '10', purpose: 'อีกอย่าง' }, asker.token);
    assert.equal((await sent()).filter((b) => b.alerts).length, 0);
  } finally { out.restore(); }
});

test('sessions: last login is recorded, an admin can sign everyone or one person out, and old tokens stop working', async () => {
  const { admin, staff } = await start();
  const users = (await ok('listUsers', {}, admin));
  const list = users.users || users;
  assert.ok(list.find((u) => u.name === 'เจ้าหน้าที่').lastLogin > 0);
  assert.equal((await api('signOutUser', { name: 'เจ้าหน้าที่' }, staff)).ok, false);
  assert.equal((await api('signOutEveryone', {}, staff)).ok, false);
  const helper = await userWith(admin, 'mgr5', ['users.manage']);
  assert.equal((await api('signOutEveryone', {}, helper.token)).ok, false); // ต้องเป็นผู้ดูแลระบบเท่านั้น
  assert.equal((await api('signOutUser', { name: 'ไม่มีคนนี้' }, admin)).ok, false);
  await ok('signOutUser', { name: 'เจ้าหน้าที่' }, admin);
  assert.equal((await api('load', {}, staff)).ok, false);
  assert.equal((await ok('load', {}, admin)).user.role, 'admin'); // คนอื่นไม่ถูกกระทบ
  const again = (await ok('login', { name: 'เจ้าหน้าที่', pin: '739104' })).token; // เข้าใหม่ได้ ด้วย PIN เดิม
  assert.equal((await ok('load', {}, again)).user.name, 'เจ้าหน้าที่');
  await ok('signOutEveryone', {}, admin);
  assert.equal((await api('load', {}, again)).code, 'LOGIN');
  assert.equal((await api('load', {}, admin)).code, 'LOGIN');
  const fresh = (await ok('login', { name: 'เจ้าหน้าที่', pin: '739104' })).token;
  assert.equal((await ok('load', {}, fresh)).user.name, 'เจ้าหน้าที่');
  // ปิดฟีเจอร์: ไม่มีปุ่มบังคับออกจากระบบ (กลไกตรวจโทเคนยังทำงานเสมอ)
  const admin2 = (await ok('login', { name: 'ครู', pin: '482913' })).token;
  await ok('setFeature', { key: 'sessions', enabled: false }, admin2);
  assert.equal((await api('signOutEveryone', {}, admin2)).ok, false);
});

test('an admin can create a second admin, who can do admin things and reset the first admin\'s PIN; a non-admin cannot create one', async () => {
  const { admin } = await start();
  const helper = await userWith(admin, 'mgr9', ['users.manage']);
  assert.equal((await api('saveUser', { name: 'boss9', pin: '918273', role: 'admin' }, helper.token)).ok, false);
  await ok('saveUser', { name: 'boss9', pin: '918273', role: 'admin' }, admin);
  const boss = (await ok('login', { name: 'boss9', pin: '918273' })).token;
  assert.equal((await ok('load', {}, boss)).user.role, 'admin');
  assert.equal((await ok('listFeatures', {}, boss)).features.length > 10, true);
  // ผู้ดูแลสำรองตั้ง PIN ใหม่ให้ผู้ดูแลคนแรกได้ (กู้ PIN โดยไม่ต้องใช้รหัสติดตั้ง)
  await ok('saveUser', { name: 'ครู', pin: '506172' }, boss);
  assert.equal((await api('login', { name: 'ครู', pin: '482913' })).ok, false);
  assert.equal((await ok('login', { name: 'ครู', pin: '506172' })).role, 'admin');
});

