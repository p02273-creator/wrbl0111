// SQLite store ต้องตอบเหมือน Apps Script ตัวจริงทุกคำสั่ง: ส่งลำดับคำสั่งเดียวกันให้ทั้งสองแล้วเทียบคำตอบ
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { fakeGoogle } from './fake-google.js';
import { SqlStore, nodeSql } from '../worker/sqlite-store.js';
import { schemaFor, schemaHash } from '../worker/schema.js';

const json = (v) => JSON.parse(JSON.stringify(v));

async function pair() {
  const google = fakeGoogle();
  google.context.setup();
  const secret = google.props.get('apiSecret');
  const store = new SqlStore(nodeSql(new DatabaseSync(':memory:')), { secret, defs: schemaFor(7) });
  store.setProp('setupCode', google.props.get('setupCode'));
  const calls = [];
  // ส่งคำสั่งเดียวกันให้ทั้งสองฝั่ง แล้วเทียบคำตอบ
  const both = async (req) => {
    const a = json(JSON.parse(google.context.doPost({ postData: { contents: JSON.stringify({ ...req, secret }) } })));
    const b = json(await store.handle(req));
    calls.push(req.op);
    assert.deepEqual(b, a, `คำตอบต่างกันที่คำสั่ง ${calls.length} (${req.op})`);
    return a;
  };
  return { google, store, both, secret };
}

const members = (n) => Array.from({ length: n }, (_, i) => ['M00' + (i + 1), 'สมาชิก ' + (i + 1), 'ป.5/1', 'ใช้งาน', '2026-12-01']);
const txnRow = (no, label, member, amount, cash, uid) => [no, '2026-12-28', '10:00', label, member, 'ชื่อ', amount, '', 'ครู', cash, 0, 0, '', 'req-' + no, uid, ''];

test('SQLite store answers like the real Apps Script for setup, writes, reads, queries and the chained log', async () => {
  const { both, store, google } = await pair();
  await both({ op: 'info' });
  const hash = await schemaHash(7);
  const migrated = await both({ op: 'migrate', hash, sheets: schemaFor(7) });
  assert.ok(Array.isArray(migrated.data.changed));
  await both({ op: 'info' });
  const first = await both({ op: 'read', props: { keys: 'key:', features: 'feature:' } });
  assert.equal(first.data.txns.length, 0);

  // เขียนหลายแผ่นในคำสั่งเดียว พร้อมตรวจเวอร์ชัน
  await both({ op: 'commit', expect: 0, ops: [
    { op: 'append', sheet: 'members', rows: members(3) },
    { op: 'append', sheet: 'txns', rows: [txnRow('2569-0001', 'ฝากเงิน', 'M001', 100, 100, 'u1'), txnRow('2569-0002', 'ถอนเงิน', 'M001', 30, -30, 'u2')] },
    { op: 'setProp', key: 'user:ครู', value: JSON.stringify({ name: 'ครู', role: 'admin' }) },
    { op: 'setProp', key: 'group:g1', value: JSON.stringify({ id: 'g1', name: 'ผู้ขาย' }) },
    { op: 'setProp', key: 'feature:shop', value: JSON.stringify({ key: 'shop', enabled: false }) }
  ] });
  const read = await both({ op: 'read', props: { keys: 'key:', features: 'feature:' } });
  assert.equal(read.data.version, 1);
  assert.equal(read.data.members.length, 3);
  assert.deepEqual(read.data.props.features, [{ key: 'shop', enabled: false }]);
  // แก้แถวตามเลขแถว และแก้ตามเงื่อนไข
  await both({ op: 'commit', expect: 1, ops: [{ op: 'set', sheet: 'members', row: 3, col: 2, values: ['ชื่อใหม่', 'ป.6/2', 'ปิด'] }] });
  await both({ op: 'read' });
  // แผ่นที่เพิ่มได้อย่างเดียวแก้ไม่ได้ และคำสั่งที่ผิดไม่เขียนอะไรเลยทั้งชุด
  await both({ op: 'commit', expect: 2, ops: [{ op: 'append', sheet: 'members', rows: members(1) }, { op: 'set', sheet: 'txns', row: 2, col: 1, values: ['x'] }] });
  await both({ op: 'commit', expect: 2, ops: [{ op: 'setProp', key: 'apiSecret', value: 'x' }] });
  await both({ op: 'commit', expect: 2, ops: [{ op: 'setProp', key: 'schema:members', value: '{}' }] });
  await both({ op: 'commit', expect: 2, ops: [{ op: 'frobnicate' }] });
  await both({ op: 'commit', expect: 2, ops: [{ op: 'append', sheet: 'members', rows: [Array(30).fill('x')] }] });
  await both({ op: 'commit', expect: 2, ops: [{ op: 'append', sheet: 'nosuch', rows: [['x']] }] });
  assert.equal((await both({ op: 'read' })).data.members.length, 3);
  // เวอร์ชันไม่ตรง
  assert.deepEqual((await both({ op: 'commit', expect: 99, ops: [{ op: 'delProp', key: 'feature:shop' }] })).data, { conflict: true });
  // ส่งซ้ำด้วยกุญแจคำขอเดิม ได้ผลเดิมและไม่เขียนซ้ำ
  const keyed = { op: 'commit', expect: 2, requestKey: 'req:abc', result: { no: 'x' }, ops: [{ op: 'append', sheet: 'members', rows: members(1).map((r) => ['M009', ...r.slice(1)]) }] };
  await both(keyed);
  assert.deepEqual((await both({ op: 'commit', ...{ ...keyed, expect: 3 } })).data, { done: { result: { no: 'x' } } });
  assert.equal((await both({ op: 'read', requestKey: 'req:abc' })).data.done.result.no, 'x');
  // query: เงื่อนไขทุกแบบ เรียง จำกัดจำนวน รวมยอดตามกลุ่ม
  for (const where of [[['ประเภท', '=', 'ฝากเงิน']], [['ผลต่อเงินสด', '<', 0]], [['เลขที่', 'prefix', '2569']], [['ประเภท', 'in', ['ฝากเงิน', 'ถอนเงิน']]], [['ผลต่อเงินสด', '>=', 100], ['ประเภท', '!=', 'x']], [[7, '>', 50]]]) {
    await both({ op: 'query', sheet: 'txns', where });
  }
  await both({ op: 'query', sheet: 'txns', order: 'desc', limit: 1 });
  await both({ op: 'query', sheet: 'txns', groupBy: 'ประเภท', sum: 'ผลต่อเงินสด' });
  await both({ op: 'query', sheet: 'txns', where: [['ไม่มีคอลัมน์นี้', '=', 1]] });
  await both({ op: 'query', sheet: 'txns', where: [['ประเภท', '~', 1]] });
  // update ตามเงื่อนไขในแผ่นที่แก้ได้ (สินค้า)
  await both({ op: 'commit', expect: 3, ops: [{ op: 'append', sheet: 'products', rows: [['PEN', 'ปากกา', 15, 'ชิ้น', 'ขาย', '2026-12-28', '2026-12-28', 'pu1', 0, '']] }] });
  await both({ op: 'commit', expect: 4, ops: [{ op: 'update', sheet: 'products', where: [['รหัสสินค้า', '=', 'PEN']], values: { 'ราคา': 20, 'สถานะ': 'ปิด' } }] });
  await both({ op: 'commit', expect: 5, ops: [{ op: 'update', sheet: 'products', where: [['รหัสสินค้า', '=', 'NOPE']], values: { 'ราคา': 1 } }] });
  await both({ op: 'query', sheet: 'products' });
  // ตัวนับรหัสผิดและการเพิกถอนเซสชัน
  for (let i = 0; i < 7; i++) await both({ op: 'read', attempts: [['ครู|1.1.1.1', 5], ['ครู', 8]] });
  await both({ op: 'commit', expect: 5, ops: [{ op: 'cachePut', key: 'out:s1', ttl: 600 }] });
  assert.equal((await both({ op: 'read', revokedKey: 'out:s1' })).data.revoked, true);
  await both({ op: 'commit', expect: 6, ops: [{ op: 'cacheDel', key: 'out:s1' }] });
  assert.equal((await both({ op: 'read', revokedKey: 'out:s1' })).data.revoked, false);
  assert.ok(google && store);
});

test('the chained request log gets the same signatures, verifies, and detects tampering in SQLite too', async () => {
  const { both, store, google } = await pair();
  await both({ op: 'migrate', hash: await schemaHash(7), sheets: schemaFor(7) });
  const width = schemaFor(7).activity.head.length;
  const entry = (i) => ['id-' + i, '2026-12-28', '10:0' + i, 'ครู', 'admin', '1.1.1.1', 'load', 'สำเร็จ', '{}', 'r' + i, '', '', 'อ่านง่าย ' + i].slice(0, width);
  await both({ op: 'commit', ops: [{ op: 'append', sheet: 'activity', rows: [entry(1)] }] });
  // หลายแถวและหลายคำสั่งในแผ่นเดียวกัน ในการเขียนครั้งเดียว ต้องต่อจากแถวที่เพิ่งเพิ่ม
  await both({ op: 'commit', ops: [{ op: 'append', sheet: 'activity', rows: [entry(2), entry(3)] }, { op: 'append', sheet: 'activity', rows: [entry(4)] }] });
  const tail = await both({ op: 'logTail', limit: 3 });
  assert.equal(tail.data.total, 4);
  const ok = await both({ op: 'verifyLog' });
  assert.deepEqual(ok.data, { total: 4, ok: true, badRow: 0 });
  await both({ op: 'verify', sheet: 'activity' });
  await both({ op: 'verify', sheet: 'members' }); // แผ่นที่ไม่มีลายเซ็น: ทั้งสองฝั่งปฏิเสธ
  // แก้แถวที่ 3 ตรง ๆ ทั้งสองฝั่ง ต้องตรวจพบแถวเดียวกัน
  const sheet = google.sheets.get('บันทึกทุกคำขอ');
  sheet.cells[2][7] = 'แก้ไข';
  store.sql.run("UPDATE rows SET cells = json_set(cells, '$[7]', 'แก้ไข') WHERE sheet = 'activity' AND n = 3");
  const bad = await both({ op: 'verifyLog' });
  assert.deepEqual(bad.data, { total: 4, ok: false, badRow: 3 });
});

test('the store survives being reopened and refuses unknown operations like the script does', async () => {
  const { both, store } = await pair();
  await both({ op: 'migrate', hash: 'h1', sheets: schemaFor(7) });
  await both({ op: 'commit', expect: 0, ops: [{ op: 'append', sheet: 'members', rows: members(2) }] });
  await both({ op: 'nonsense' });
  const again = new SqlStore(store.sql, { secret: store.secret, defs: {} });
  assert.equal((await again.handle({ op: 'read' })).data.members.length, 2);
  assert.equal((await again.handle({ op: 'info' })).data.version, 1);
});

test('log entries signed the old way (empty cells kept, signature in the last column of the old layout) still verify, in the script and in SQLite, and new entries continue the chain', async () => {
  const { both, store, google, secret } = await pair();
  await both({ op: 'migrate', hash: await schemaHash(7), sheets: schemaFor(7) });
  const legacy = (prev, cells) => createHmac('sha256', secret).update(prev + '|' + cells.join('|')).digest('base64');
  // แถวแบบก่อน adapter 6: 11 คอลัมน์ข้อมูล (ช่องสุดท้ายคือรหัสรายการ ว่างเป็นส่วนใหญ่) แล้วตามด้วยลายเซ็น ลายเซ็นคิดจากข้อความที่ไม่ตัดช่องว่างท้ายแถว
  const make = (i, txnUid) => ['id-' + i, '2026-12-27', '09:0' + i, 'test', 'admin', '1.1.1.1', 'load', 'สำเร็จ', '{}', 'r' + i, txnUid];
  let prev = 'GENESIS';
  const old = [make(1, ''), make(2, ''), make(3, 'uuid-3')].map((cells) => { const sig = legacy(prev, cells); prev = sig; return [...cells, sig, '']; });
  const sheet = google.sheets.get('บันทึกทุกคำขอ');
  old.forEach((row, i) => { sheet.cells[1 + i] = row; });
  old.forEach((row, i) => store.sql.run('INSERT INTO rows (sheet, n, cells) VALUES (?, ?, ?)', ['activity', i + 2, JSON.stringify(row)]));
  assert.deepEqual((await both({ op: 'verifyLog' })).data, { total: 3, ok: true, badRow: 0 });
  // รายการใหม่ต่อจากลายเซ็นของแถวเดิม ทั้งสองฝั่งได้ผลเดียวกัน และตรวจผ่านทั้งสายเก่าและใหม่
  const width = schemaFor(7).activity.head.length;
  const entry = (i) => ['id-new-' + i, '2026-12-28', '10:0' + i, 'ครู', 'admin', '1.1.1.1', 'load', 'สำเร็จ', '{}', 'n' + i, '', '', 'อ่านง่าย'].slice(0, width);
  await both({ op: 'commit', ops: [{ op: 'append', sheet: 'activity', rows: [entry(1), entry(2)] }] });
  assert.deepEqual((await both({ op: 'verifyLog' })).data, { total: 5, ok: true, badRow: 0 });
  // แก้แถวเก่าจริง ๆ ยังตรวจพบที่แถวนั้น
  sheet.cells[2][7] = 'แก้ไข';
  store.sql.run("UPDATE rows SET cells = json_set(cells, '$[7]', 'แก้ไข') WHERE sheet = 'activity' AND n = 3");
  assert.deepEqual((await both({ op: 'verifyLog' })).data, { total: 5, ok: false, badRow: 3 });
});

