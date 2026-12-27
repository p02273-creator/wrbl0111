/**
 * ระบบการเงินสหกรณ์โรงเรียน: ตรรกะทั้งหมดอยู่ที่นี่
 * ข้อมูลอยู่ใน Google Sheets อ่านและเขียนผ่าน apps-script/Code.gs
 * ค่าลับที่ต้องตั้งใน Cloudflare: APPS_SCRIPT_URL และ API_SECRET
 */

import { SCHEMA, schemaHash } from './schema.js';

const TZ = 'Asia/Bangkok';
const SESSION_SECONDS = 6 * 60 * 60;
const MAX_FAILS = 5;       // ต่อชื่อผู้ใช้ต่อเครื่อง (IP)
const MAX_FAILS_ANY = 30;  // ต่อชื่อผู้ใช้ จากทุกเครื่องรวมกัน
const MAX_BAHT = 1000000;
const RETRIES = 5;

// cash / savings / shares คือทิศทางที่รายการแต่ละประเภทมีผลต่อยอดนั้น
const TYPES = {
  deposit: { label: 'ฝากเงิน', member: true, cash: 1, savings: 1, shares: 0 },
  withdraw: { label: 'ถอนเงิน', member: true, cash: -1, savings: -1, shares: 0 },
  buyShare: { label: 'ซื้อหุ้น', member: true, cash: 1, savings: 0, shares: 1 },
  refundShare: { label: 'คืนหุ้น', member: true, cash: -1, savings: 0, shares: -1 },
  income: { label: 'รายรับอื่น', member: false, cash: 1, savings: 0, shares: 0, note: true },
  expense: { label: 'รายจ่าย', member: false, cash: -1, savings: 0, shares: 0, note: true },
  opening: { label: 'เงินสดตั้งต้น', member: false, cash: 1, savings: 0, shares: 0, admin: true }
};
const VOID_LABEL = 'ยกเลิกรายการ';

// สิทธิ์ทั้งหมดที่ระบบมี ใช้ทั้งตรวจฝั่งเซิร์ฟเวอร์และแสดงในหน้าตั้งสิทธิ์
const CATALOG = [
  { key: 'txn.deposit', label: 'ฝากเงิน', area: 'บันทึกรายการ' },
  { key: 'txn.withdraw', label: 'ถอนเงิน', area: 'บันทึกรายการ' },
  { key: 'txn.buyShare', label: 'ซื้อหุ้น', area: 'บันทึกรายการ' },
  { key: 'txn.refundShare', label: 'คืนหุ้น', area: 'บันทึกรายการ' },
  { key: 'txn.income', label: 'รายรับอื่น', area: 'บันทึกรายการ' },
  { key: 'txn.expense', label: 'รายจ่าย', area: 'บันทึกรายการ' },
  { key: 'txn.opening', label: 'ตั้งเงินสดตั้งต้น', area: 'บันทึกรายการ' },
  { key: 'txn.viewToday', label: 'ดูรายการของวันนี้', area: 'รายการ' },
  { key: 'txn.void', label: 'ยกเลิกรายการ', area: 'รายการ' },
  { key: 'day.close', label: 'ปิดยอดประจำวัน (รวมสิทธิ์เห็นยอดเงินสดและประวัติปิดยอด)', area: 'ปิดยอดและเงินสด' },
  { key: 'day.reopen', label: 'เปิดวันอีกครั้ง (รวมสิทธิ์ดูประวัติปิดยอด)', area: 'ปิดยอดและเงินสด' },
  { key: 'cash.view', label: 'เห็นยอดเงินสดที่ควรมีในระบบ', area: 'ปิดยอดและเงินสด' },
  { key: 'closings.view', label: 'ดูประวัติการปิดยอดและผลต่าง', area: 'ปิดยอดและเงินสด' },
  { key: 'members.view', label: 'ดูรายชื่อและยอดของสมาชิกทุกคน', area: 'สมาชิก' },
  { key: 'members.history', label: 'ดูประวัติรายการของสมาชิกแต่ละคน', area: 'สมาชิก' },
  { key: 'members.add', label: 'เพิ่มสมาชิก', area: 'สมาชิก' },
  { key: 'members.edit', label: 'แก้ไขข้อมูลและปิดบัญชีสมาชิก', area: 'สมาชิก' },
  { key: 'report.view', label: 'ดูรายงานสรุปรายเดือน', area: 'รายงาน' },
  { key: 'self.balance', label: 'ดูยอดเงินฝากและหุ้นของตัวเอง', area: 'บัญชีของตัวเอง' },
  { key: 'self.history', label: 'ดูรายการของตัวเอง', area: 'บัญชีของตัวเอง' },
  { key: 'self.pin', label: 'เปลี่ยน PIN ของตัวเอง', area: 'บัญชีของตัวเอง' },
  { key: 'log.view', label: 'ดูบันทึกทุกคำขอ และตรวจว่าถูกแก้ไขหรือไม่', area: 'ผู้ดูแลระบบ' },
  { key: 'users.manage', label: 'เมนูสมาชิกและสิทธิ์: จัดการผู้ใช้ กลุ่มสิทธิ์ และบัญชีสมาชิก (เทียบเท่าผู้ดูแลระบบ)', area: 'ผู้ดูแลระบบ' }
];
const ALL_PERMS = CATALOG.map((p) => p.key);
// สิทธิ์เริ่มต้นของบัญชีสมาชิก และของบัญชี "เจ้าหน้าที่" เดิมที่ยังไม่เคยตั้งสิทธิ์ใหม่ (ให้เท่าที่เคยมี)
const SELF_DEFAULT = ['self.balance', 'self.history', 'self.pin'];
const STAFF_DEFAULT = ['txn.deposit', 'txn.withdraw', 'txn.buyShare', 'txn.refundShare', 'txn.income', 'txn.expense', 'txn.viewToday',
  'day.close', 'members.view', 'members.history', 'report.view', 'self.pin'];
// สิทธิ์ที่ต้องมีคู่กัน เพราะหน้าจอทำงานไม่ได้ถ้าขาด เช่น ปิดยอดต้องเห็นยอดเงินสดที่ควรมี
const IMPLIES = { 'day.close': ['cash.view', 'closings.view'], 'day.reopen': ['closings.view'], 'members.manage': ['members.add', 'members.edit'] };
const isSelf = (p) => p.startsWith('self.');
const NO_PERM = 'คุณไม่มีสิทธิ์ทำรายการนี้ กรุณาแจ้งผู้ดูแลระบบ';
const cleanPerms = (list) => [...new Set((Array.isArray(list) ? list : []).filter((p) => ALL_PERMS.includes(p)))];

const ACTIONS = {
  // ทุกคำสั่งต้องระบุ open, self, perm หรือ allow อย่างใดอย่างหนึ่ง ถ้าไม่ระบุจะถูกปฏิเสธเสมอ
  login: { fn: login, open: true },
  createFirstAdmin: { fn: createFirstAdmin, open: true },
  logout: { fn: logout, self: true },
  load: { fn: load, self: true },
  changePin: { fn: changePin, write: true, allow: (data, { user, perms }) => perms.has('self.pin') || Boolean(user.mustChange) },
  addTxn: { fn: addTxn, write: true, allow: (data, { perms }) => Object.hasOwn(TYPES, data.type) && perms.has('txn.' + data.type) },
  closeDay: { fn: closeDay, perm: 'day.close', write: true },
  report: { fn: report, perm: 'report.view' },
  // สมาชิกดูประวัติของตัวเองได้เสมอ ของคนอื่นต้องมีสิทธิ์ดูสมาชิก
  memberHistory: { fn: memberHistory, allow: (data, { user, perms }) => perms.has('members.history') || (Boolean(user.memberId) && String(data.id) === user.memberId && perms.has('self.history')) },
  voidTxn: { fn: voidTxn, perm: 'txn.void', write: true },
  reopenDay: { fn: reopenDay, perm: 'day.reopen', write: true },
  addMembers: { fn: addMembers, perm: 'members.add', write: true },
  updateMember: { fn: updateMember, perm: 'members.edit', write: true },
  listUsers: { fn: (data, ctx) => listUsers(ctx.db.users), perm: 'users.manage' },
  saveUser: { fn: saveUser, perm: 'users.manage', write: true },
  deleteUser: { fn: deleteUser, perm: 'users.manage', write: true },
  saveMemberLogin: { fn: saveMemberLogin, perm: 'users.manage', write: true },
  createMemberAccounts: { fn: createMemberAccounts, perm: 'users.manage', write: true, cacheResult: (r) => ({ count: r.accounts.length, repeated: true }) },
  setPermissions: { fn: setPermissions, perm: 'users.manage', write: true },
  listGroups: { fn: listGroups, perm: 'users.manage' },
  saveGroup: { fn: saveGroup, perm: 'users.manage', write: true },
  deleteGroup: { fn: deleteGroup, perm: 'users.manage', write: true },
  activityLog: { fn: activityLog, perm: 'log.view' },
  verifyLog: { fn: verifyLog, perm: 'log.view' }
};

export default {
  async fetch(request, env, ctx) {
    if (new URL(request.url).pathname !== '/api') return env.ASSETS.fetch(request);
    if (request.method !== 'POST') return new Response('Method Not Allowed', { status: 405 });
    // ทุกคำขอมีบันทึกหนึ่งแถว: ใครทำอะไร จากที่ไหน ผลเป็นอย่างไร (ไม่เก็บ PIN โทเคน หรือรหัสลับ)
    const entry = {
      id: crypto.randomUUID(), ip: text(request.headers.get('CF-Connecting-IP') || 'unknown', 45), action: '', user: '', role: '',
      outcome: '', detail: '', note: '', requestId: '', txnUid: '', logged: false
    };
    let body;
    try {
      body = { ok: true, data: await handle(await readRequest(request), env, entry.ip, entry) };
      entry.outcome = entry.outcome || 'สำเร็จ';
    } catch (err) {
      const message = err.userMessage || 'ระบบขัดข้อง';
      entry.outcome = !err.userMessage ? 'ข้อผิดพลาด' : err.code === 'LOGIN' ? 'ต้องเข้าสู่ระบบ' : message === NO_PERM ? 'ไม่มีสิทธิ์' : 'ถูกปฏิเสธ';
      entry.detail = text([entry.detail, message].filter(Boolean).join(' → '), 500);
      if (err.userMessage) body = { ok: false, error: err.userMessage, code: err.code || '' };
      else {
        console.error(err.stack || err);
        body = { ok: false, error: 'ระบบขัดข้อง กรุณาลองใหม่ หรือแจ้งครูผู้ดูแล' };
      }
    }
    // การเขียนจริงบันทึกในคำสั่งเดียวกับข้อมูล ส่วนที่เหลือบันทึกหลังตอบกลับ ผู้ใช้จึงไม่ต้องรอ
    if (!entry.logged) {
      const pending = writeLog(env, entry);
      if (ctx && ctx.waitUntil) ctx.waitUntil(pending); else await pending;
    }
    return Response.json(body, { headers: { 'Cache-Control': 'no-store' } });
  }
};

/* ---------- บันทึกทุกคำขอ ---------- */

// Apps Script รุ่นเก่า (ก่อนเลข 3) ไม่รู้จักคอลัมน์รหัสรายการและแผ่นบันทึก ถ้าส่งไปการบันทึกทุกครั้งจะล้มเหลว
// จึงตรวจเลขรุ่นที่ได้จากการอ่านทุกครั้ง และข้ามสองอย่างนี้ไปจนกว่าจะอัปเดตสคริปต์
let adapterVersion = 3;
const hasLog = (db) => (db ? db.adapter : adapterVersion) >= 3;

const SECRET_KEY = /pin|current|token|secret|code|password/i;

/** สรุปค่าที่ส่งมา โดยตัดค่าลับออกทั้งหมด และไม่เก็บรายชื่อหรือข้อความยาว */
function summarize(data) {
  const out = {};
  for (const [key, value] of Object.entries(data || {})) {
    if (SECRET_KEY.test(key)) continue;
    if (Array.isArray(value)) out[key] = value.every((v) => typeof v === 'string' && v.length < 40) ? value.slice(0, 30).join(',') : `[${value.length} รายการ]`;
    else out[key] = value && typeof value === 'object' ? '{…}' : String(value ?? '').slice(0, 60);
  }
  return text(JSON.stringify(out), 400);
}

function logRow(e) {
  const at = now();
  return [e.id, at.date, at.time, text(e.user, 30), e.role, e.ip, e.action, e.outcome, text([e.note, e.detail].filter(Boolean).join(' | '), 500), e.requestId, e.txnUid, ''];
}

async function writeLog(env, entry) {
  try {
    if (!env.APPS_SCRIPT_URL || !env.API_SECRET || !hasLog()) return;
    await store(env, { op: 'commit', ops: [{ op: 'append', sheet: 'activity', rows: [logRow(entry)] }] });
  } catch (err) {
    console.error('log write failed: ' + (err.userMessage || err.message));
  }
}

async function activityLog(data, { env }) {
  const limit = Math.min(Number(data.limit) || 100, 300);
  let total, rows;
  if (adapterVersion >= 4) {
    const found = await store(env, { op: 'query', sheet: 'activity', order: 'desc', limit });
    total = found.total;
    rows = found.rows.map((r) => r.cells);
  } else ({ total, rows } = await store(env, { op: 'logTail', limit }));
  const keys = ['id', 'date', 'time', 'user', 'role', 'ip', 'action', 'outcome', 'detail', 'requestId', 'txnUid'];
  return { total, rows: rows.map((r) => Object.fromEntries(keys.map((k, i) => [k, r[i]]))) };
}

function verifyLog(data, { env }) { return store(env, adapterVersion >= 4 ? { op: 'verify', sheet: 'activity' } : { op: 'verifyLog' }); }

function fail(message, code) {
  throw Object.assign(new Error(message), { userMessage: message, code });
}

async function readRequest(request) {
  const text = await request.text();
  if (text.length > 100000) fail('ข้อมูลยาวเกินไป');
  let req;
  try { req = JSON.parse(text); } catch { fail('คำขอไม่สมบูรณ์ กรุณาเปิดหน้าเว็บใหม่'); }
  if (!req || typeof req !== 'object') fail('คำขอไม่สมบูรณ์ กรุณาเปิดหน้าเว็บใหม่');
  return req;
}

async function handle(req, env, ip, entry) {
  entry.action = text(req.action, 40);
  entry.requestId = text(req.requestId, 64);
  const action = Object.hasOwn(ACTIONS, req.action) ? ACTIONS[req.action] : null;
  if (!action) fail('ไม่รู้จักคำสั่งนี้');
  if (!env.APPS_SCRIPT_URL || !env.API_SECRET) fail('ยังไม่ได้เชื่อม Google Sheets กรุณาแจ้งครูผู้ดูแล');
  const data = req.data && typeof req.data === 'object' ? req.data : {};
  entry.detail = summarize(data);
  if (action.open) {
    entry.user = text(data.name, 30); // ชื่อที่พยายามเข้าสู่ระบบ แม้ไม่มีผู้ใช้นี้ก็บันทึก
    return action.fn(data, env, ip, entry);
  }

  const session = await verifyToken(req.token, env);
  entry.user = session.name;
  const read = { revokedKey: 'out:' + session.id };
  let requestId = '';
  if (action.write) {
    requestId = String(req.requestId || '');
    if (!/^[\w-]{8,64}$/.test(requestId)) fail('คำขอไม่สมบูรณ์ กรุณาเปิดหน้าเว็บใหม่');
    read.requestKey = `req:${session.name}:${requestId}`;
  }

  // ถ้ามีคนเขียนแทรกระหว่างที่ตรวจยอด จะอ่านใหม่แล้วตรวจอีกครั้ง
  for (let turn = 0; turn < RETRIES; turn++) {
    const db = await readDb(env, read);
    const user = db.users.find((u) => u.name === session.name);
    // salt เปลี่ยนทุกครั้งที่ตั้ง PIN ใหม่ การเข้าสู่ระบบเดิมจึงใช้ไม่ได้ทันที
    if (db.revoked || !user || user.salt !== session.salt) fail('กรุณาเข้าสู่ระบบใหม่', 'LOGIN');
    entry.role = user.role;
    // สิทธิ์อ่านใหม่จากชีตทุกคำขอ ผู้ดูแลเปลี่ยนสิทธิ์แล้วมีผลทันที
    const perms = permsOf(user, db);
    if (!action.self && !(action.perm ? perms.has(action.perm) : action.allow && action.allow(data, { user, perms }))) fail(NO_PERM);
    // กดซ้ำหรือเน็ตหลุดแล้วส่งใหม่ จะได้ผลเดิม ไม่บันทึกซ้ำ
    if (db.done) { entry.outcome = 'ซ้ำ (ใช้ผลเดิม)'; return db.done.result; }

    const ops = [];
    const result = await action.fn(data, { db, user, perms, ops, requestId, session, env });
    entry.txnUid = result && typeof result.uid === 'string' ? result.uid : '';
    entry.outcome = 'สำเร็จ';
    const todo = finishOps(ops, entry);
    // บันทึกคำขอไปพร้อมกับข้อมูลในคำสั่งเดียวกัน จึงไม่มีทางที่ข้อมูลเปลี่ยนแต่ไม่มีบันทึก
    if (!action.write) {
      if (todo.length) {
        await store(env, { op: 'commit', ops: hasLog(db) ? [...todo, { op: 'append', sheet: 'activity', rows: [logRow(entry)] }] : todo });
        entry.logged = hasLog(db);
      }
      return result;
    }
    if (hasLog(db)) todo.push({ op: 'append', sheet: 'activity', rows: [logRow(entry)] });
    const saved = await store(env, { op: 'commit', expect: db.version, requestKey: read.requestKey, result: action.cacheResult ? action.cacheResult(result) : result, ops: todo });
    if (saved.done) { entry.outcome = 'ซ้ำ (ใช้ผลเดิม)'; return saved.done.result; }
    if (!saved.conflict) { entry.logged = hasLog(db); return result; }
  }
  fail('มีคนใช้งานพร้อมกันหลายคน กรุณาลองใหม่');
}

/* ---------- ติดต่อ Apps Script ---------- */

async function store(env, body) {
  let reply;
  try {
    const res = await fetch(env.APPS_SCRIPT_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ ...body, secret: env.API_SECRET })
    });
    const text = await res.text();
    try {
      reply = JSON.parse(text);
    } catch {
      console.error('Apps Script reply is not JSON: status=' + res.status + ' type=' + res.headers.get('content-type') + ' redirected=' + res.redirected + ' html=' + /^\s*<(!doctype|html)/i.test(text));
      throw new Error('bad reply');
    }
  } catch (err) {
    console.error('Apps Script call failed: ' + (env.APPS_SCRIPT_URL ? '' : 'APPS_SCRIPT_URL missing; ') + (env.API_SECRET ? '' : 'API_SECRET missing; ') + (err && err.message));
    fail('เชื่อมต่อ Google Sheets ไม่ได้ กรุณากดอีกครั้ง ระบบจะไม่บันทึกซ้ำ');
  }
  if (reply.ok) return reply.data;
  if (reply.error === 'busy') fail('มีคนใช้งานพร้อมกันหลายคน กรุณาลองใหม่');
  console.error('Apps Script: ' + reply.error);
  fail('Google Sheets ขัดข้อง กรุณาแจ้งครูผู้ดูแล');
}

async function readDb(env, extra = {}) {
  let raw = await store(env, { op: 'read', ...extra });
  // Apps Script ยังไม่ได้แผนผังแผ่นงานล่าสุด (เพิ่มแผ่นหรือคอลัมน์ใหม่ใน worker/schema.js) ส่งให้สร้างให้ แล้วอ่านใหม่
  // ผลการนับรหัสผิดและการตรวจคำขอซ้ำใช้ของการอ่านครั้งแรก เพื่อไม่ให้นับซ้ำ
  const wanted = await schemaHash();
  if (Number(raw.adapter || 0) >= 4 && raw.schemaHash !== wanted) {
    const done = await store(env, { op: 'migrate', hash: wanted, sheets: SCHEMA });
    if (done.warnings && done.warnings.length) console.error('schema warnings: ' + done.warnings.join(' | '));
    const again = await store(env, { op: 'read' });
    raw = { ...again, locked: raw.locked, done: raw.done, revoked: raw.revoked };
  }
  const txns = raw.txns.filter((r) => r[0]).map((r) => ({
    no: String(r[0]), date: String(r[1]), time: String(r[2]), label: String(r[3]), memberId: String(r[4]),
    name: String(r[5]), amount: satang(r[6]), note: String(r[7]), by: String(r[8]), cash: satang(r[9]),
    savings: satang(r[10]), shares: satang(r[11]), voids: String(r[12]), requestId: String(r[13]), uid: String(r[14] || ''), voidedBy: ''
  }));
  const byNo = new Map(txns.map((t) => [t.no, t]));
  for (const t of txns) if (t.voids && byNo.has(t.voids)) byNo.get(t.voids).voidedBy = t.no;
  // row คือเลขแถวจริงในแผ่นงาน จึงต้องจำไว้ก่อนกรองแถวว่าง
  const members = raw.members.map((r, i) => ({
    row: i + 2, id: String(r[0]), name: String(r[1]), room: String(r[2]), active: String(r[3]) !== 'ปิด', savings: 0, shares: 0
  })).filter((m) => m.id);
  const closings = raw.closings.map((r, i) => ({
    row: i + 2, date: String(r[0]), time: String(r[1]), expected: satang(r[2]), counted: satang(r[3]),
    diff: satang(r[4]), note: String(r[5]), by: String(r[6]), closed: String(r[7]) === 'ปิดแล้ว'
  })).filter((c) => c.date);
  adapterVersion = Number(raw.adapter || 0);
  return { ...raw, adapter: adapterVersion, txns, members, closings, groups: Array.isArray(raw.groups) ? raw.groups : [] };
}

/* ---------- ผู้ใช้ PIN และการเข้าสู่ระบบ ---------- */

const encoder = new TextEncoder();
const base64 = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes)));
const base64url = (bytes) => base64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromBase64url = (text) => Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
const hmacKey = (secret) => crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);

async function hashPin(pin, salt) {
  const key = await hmacKey(salt);
  let out = salt + pin;
  for (let i = 0; i < 100; i++) out = base64(await crypto.subtle.sign('HMAC', key, encoder.encode(out)));
  return out;
}

async function makeUser(name, role, pin, extra = {}) {
  if (!/^\d{6,12}$/.test(pin)) fail('PIN ต้องเป็นตัวเลข 6 ถึง 12 หลัก');
  if (/^(\d)\1+$/.test(pin) || '01234567890123'.includes(pin)) fail('PIN นี้เดาง่ายเกินไป กรุณาเปลี่ยน');
  const salt = crypto.randomUUID();
  const keep = {};
  for (const k of ['memberId', 'groupId', 'perms', 'mustChange']) if (extra[k]) keep[k] = extra[k];
  return { name, role, salt, hash: await hashPin(pin, salt), ...keep };
}

const userOp = (user) => ({ op: 'setProp', key: 'user:' + user.name, value: JSON.stringify(user) });

// คีย์เซสชันแยกจากรหัสที่ส่งให้ Apps Script
const sessionKey = (env) => hmacKey('session:' + env.API_SECRET);

async function session(user, env) {
  const payload = base64url(encoder.encode(JSON.stringify({
    name: user.name, salt: user.salt, id: crypto.randomUUID(), expires: Date.now() + SESSION_SECONDS * 1000
  })));
  const signature = base64url(await crypto.subtle.sign('HMAC', await sessionKey(env), encoder.encode(payload)));
  return { token: `${payload}.${signature}`, name: user.name, role: user.role };
}

async function verifyToken(token, env) {
  const [payload = '', signature = ''] = String(token || '').slice(0, 1000).split('.');
  let saved = null;
  try {
    if (await crypto.subtle.verify('HMAC', await sessionKey(env), fromBase64url(signature), encoder.encode(payload))) {
      saved = JSON.parse(new TextDecoder().decode(fromBase64url(payload)));
    }
  } catch { /* โทเคนเสีย ให้เข้าสู่ระบบใหม่ */ }
  if (!saved || !(saved.expires > Date.now())) fail('กรุณาเข้าสู่ระบบใหม่', 'LOGIN');
  return saved;
}

// คนนอกที่รู้แค่ชื่อผู้ใช้ล็อกบัญชีของครูไม่ได้ เพราะนับต่อเครื่องก่อน ส่วนยอดรวมทุกเครื่องมีไว้กันการเดาจากหลายเครื่อง
const attempts = (name, ip) => [[`${name}|${ip}`, MAX_FAILS], [name, MAX_FAILS_ANY]];

function checkAttempt(db, correct) {
  if (db.locked) fail('ใส่รหัสผิดหลายครั้ง กรุณารอ 15 นาที');
  if (!correct) fail('ชื่อหรือรหัสไม่ถูกต้อง');
}

async function login(data, env, ip, entry) {
  const name = text(data.name, 30);
  const db = await readDb(env, { attempts: attempts(name, ip) });
  const user = db.users.find((u) => u.name === name);
  checkAttempt(db, Boolean(user) && await hashPin(String(data.pin), user.salt) === user.hash);
  await store(env, { op: 'commit', ops: finishOps([{ op: 'cacheDel', key: `fail:${name}|${ip}` }, { op: 'cacheDel', key: 'fail:' + name }, auditOp(user, 'เข้าสู่ระบบ', '')], entry) });
  return session(user, env);
}

async function createFirstAdmin(data, env, ip, entry) {
  const db = await readDb(env, { attempts: [['#setup', MAX_FAILS]] });
  checkAttempt(db, Boolean(db.setupCode) && String(data.code).trim().toUpperCase() === db.setupCode);
  const name = required(text(data.name, 30), 'กรุณาใส่ชื่อผู้ใช้');
  const user = await makeUser(name, 'admin', String(data.pin));
  const saved = await store(env, {
    op: 'commit', expect: db.version,
    ops: finishOps([userOp(user), { op: 'delProp', key: 'setupCode' }, { op: 'cacheDel', key: 'fail:#setup' }, auditOp(user, 'ตั้งครูผู้ดูแล', name)], entry)
  });
  if (saved.conflict) fail('มีคนใช้งานพร้อมกันหลายคน กรุณาลองใหม่');
  return session(user, env);
}

function logout(data, { ops, session }) {
  ops.push({ op: 'cachePut', key: 'out:' + session.id, ttl: SESSION_SECONDS });
  return true;
}

/** สิทธิ์ที่ตั้งไว้รายคน ถ้ายังไม่เคยตั้ง ให้ใช้ค่าเริ่มต้นตามประเภทบัญชีเดิม */
function ownPerms(u) {
  if (Array.isArray(u.perms)) return u.perms;
  if (u.role === 'staff' && !u.groupId) return STAFF_DEFAULT;
  if (u.role === 'member') return SELF_DEFAULT;
  return [];
}

function listUsers(users) {
  return users.map((u) => ({ name: u.name, role: u.role, memberId: u.memberId || '', groupId: u.groupId || '', perms: u.role === 'admin' ? [] : ownPerms(u) }));
}

/** สิทธิ์จริงของผู้ใช้ = สิทธิ์จากกลุ่ม + สิทธิ์ที่ตั้งให้รายคน ส่วนผู้ดูแลระบบได้ทุกสิทธิ์เสมอ */
function permsOf(user, db) {
  if (user.role === 'admin') return new Set(ALL_PERMS);
  const set = new Set(ownPerms(user));
  const group = db.groups.find((g) => g.id === user.groupId);
  if (group) for (const p of group.perms || []) set.add(p);
  for (const [p, more] of Object.entries(IMPLIES)) if (set.has(p)) for (const m of more) set.add(m);
  return new Set([...set].filter((p) => ALL_PERMS.includes(p)));
}

const isAdmin = (user) => user.role === 'admin';

function checkGroupId(db, groupId) {
  const id = text(groupId, 40);
  if (id && !db.groups.some((g) => g.id === id)) fail('ไม่พบกลุ่มสิทธิ์นี้');
  return id;
}

async function saveUser(data, { db, user, ops }) {
  const name = required(text(data.name, 30), 'กรุณาใส่ชื่อผู้ใช้');
  const old = db.users.find((u) => u.name === name);
  if (old && old.memberId) fail('ชื่อนี้เป็นบัญชีสมาชิก ให้ตั้ง PIN ที่หน้าของสมาชิกคนนั้น');
  const legacyStaff = data.role === 'staff';
  const role = data.role === 'admin' || (data.role === undefined && old && old.role === 'admin') ? 'admin' : 'user';
  // คนที่ไม่ใช่ผู้ดูแลระบบ ตั้งหรือแก้ผู้ดูแลระบบไม่ได้ เพื่อไม่ให้ยกสิทธิ์ตัวเองจนสูงสุด
  if (!isAdmin(user) && (role === 'admin' || (old && old.role === 'admin'))) fail(NO_PERM);
  if (name === user.name && isAdmin(user) && role !== 'admin') fail('ลดสิทธิ์ของตัวเองไม่ได้');
  const groupId = data.groupId !== undefined ? checkGroupId(db, data.groupId) : (old && old.groupId) || '';
  let perms;
  if (data.perms !== undefined) perms = cleanPerms(data.perms);
  else if (old) perms = ownPerms(old);
  else perms = legacyStaff ? STAFF_DEFAULT : ['self.pin'];
  if (!isAdmin(user) && ((perms || []).includes('users.manage') || groupGrantsUsers(db, groupId))) fail(NO_PERM);
  const saved = await makeUser(name, role, String(data.pin), { groupId, perms });
  ops.push(userOp(saved), auditOp(user, 'ตั้งผู้ใช้', name + (role === 'admin' ? ' / ผู้ดูแลระบบ' : '')));
  return listUsers([...db.users.filter((u) => u.name !== name), saved]);
}

const groupGrantsUsers = (db, groupId) => Boolean(groupId) && db.groups.some((g) => g.id === groupId && (g.perms || []).includes('users.manage'));

/** ตั้งกลุ่มและสิทธิ์รายคน โดยไม่แตะ PIN จึงมีผลทันทีโดยไม่ต้องให้เจ้าตัวเข้าสู่ระบบใหม่ */
function setPermissions(data, { db, user, ops }) {
  const target = db.users.find((u) => u.name === text(data.name, 30)) || fail('ไม่พบผู้ใช้นี้');
  if (target.role === 'admin') fail('ผู้ดูแลระบบมีสิทธิ์ทุกอย่างอยู่แล้ว');
  const groupId = checkGroupId(db, data.groupId);
  const perms = cleanPerms(data.perms);
  if (!isAdmin(user) && (perms.includes('users.manage') || groupGrantsUsers(db, groupId))) fail(NO_PERM);
  const saved = { ...target, perms };
  if (groupId) saved.groupId = groupId; else delete saved.groupId;
  ops.push(userOp(saved), auditOp(user, 'ตั้งสิทธิ์ผู้ใช้', target.name));
  return listUsers(db.users.map((u) => (u.name === target.name ? saved : u)));
}

/* ---------- กลุ่มสิทธิ์ ---------- */

const groupsReply = (groups) => ({ groups: groups.map(({ id, name, perms }) => ({ id, name, perms })), catalog: CATALOG });

function listGroups(data, { db }) { return groupsReply(db.groups); }

function saveGroup(data, { db, user, ops }) {
  const name = required(text(data.name, 30), 'กรุณาตั้งชื่อกลุ่ม');
  const perms = cleanPerms(data.perms);
  if (!perms.length) fail('กรุณาเลือกสิทธิ์อย่างน้อย 1 อย่าง');
  const old = data.id ? db.groups.find((g) => g.id === String(data.id)) || fail('ไม่พบกลุ่มนี้') : null;
  if (!isAdmin(user) && (perms.includes('users.manage') || (old && (old.perms || []).includes('users.manage')))) fail(NO_PERM);
  if (db.groups.some((g) => g.name === name && (!old || g.id !== old.id))) fail(`มีกลุ่ม "${name}" อยู่แล้ว`);
  const group = { id: old ? old.id : 'g' + crypto.randomUUID().slice(0, 8), name, perms };
  ops.push({ op: 'setProp', key: 'group:' + group.id, value: JSON.stringify(group) }, auditOp(user, 'ตั้งกลุ่มสิทธิ์', name));
  return groupsReply([...db.groups.filter((g) => g.id !== group.id), group]);
}

function deleteGroup(data, { db, user, ops }) {
  const group = db.groups.find((g) => g.id === String(data.id)) || fail('ไม่พบกลุ่มนี้');
  const used = db.users.filter((u) => u.groupId === group.id).length;
  if (used) fail(`ยังมีผู้ใช้ ${used} คนอยู่ในกลุ่มนี้ กรุณาย้ายออกก่อน`);
  if (!isAdmin(user) && (group.perms || []).includes('users.manage')) fail(NO_PERM);
  ops.push({ op: 'delProp', key: 'group:' + group.id }, auditOp(user, 'ลบกลุ่มสิทธิ์', group.name));
  return groupsReply(db.groups.filter((g) => g.id !== group.id));
}

/* ---------- บัญชีสมาชิก ---------- */

function randomPin() {
  for (;;) {
    const pin = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, '0');
    if (!/^(\d)\1+$/.test(pin) && !'01234567890123'.includes(pin)) return pin;
  }
}

/** สร้างบัญชีให้สมาชิกที่ยังไม่มี ใช้รหัสสมาชิกเป็นชื่อผู้ใช้ PIN สุ่มแสดงครั้งเดียว และบังคับให้เปลี่ยนตอนเข้าครั้งแรก */
async function createMemberAccounts(data, { db, user, ops }) {
  const missing = db.members.filter((m) => m.active && !db.users.some((u) => u.name === m.id));
  if (!missing.length) fail('สมาชิกทุกคนมีบัญชีแล้ว');
  const accounts = [];
  for (const m of missing) {
    const pin = randomPin();
    ops.push(userOp(await makeUser(m.id, 'member', pin, { memberId: m.id, perms: SELF_DEFAULT, mustChange: true })));
    accounts.push({ id: m.id, name: m.name, room: m.room, pin });
  }
  ops.push(auditOp(user, 'สร้างบัญชีสมาชิก', accounts.length + ' คน'));
  return { accounts };
}

async function changePin(data, { user, ops }) {
  if (await hashPin(String(data.current), user.salt) !== user.hash) fail('PIN เดิมไม่ถูกต้อง');
  if (String(data.pin) === String(data.current)) fail('PIN ใหม่ต้องไม่ซ้ำกับ PIN เดิม');
  const saved = await makeUser(user.name, user.role, String(data.pin), { memberId: user.memberId, groupId: user.groupId, perms: user.perms });
  ops.push(userOp(saved), auditOp(user, 'เปลี่ยน PIN', ''));
  return true;
}

async function saveMemberLogin(data, { db, user, ops }) {
  const member = findMember(db, data.id);
  if (!member.active) fail('สมาชิกนี้ปิดบัญชีแล้ว');
  // ชื่อผู้ใช้ของสมาชิกคือรหัสสมาชิก เช่น M001
  const old = db.users.find((u) => u.name === member.id);
  if (old && old.role !== 'member') fail('ชื่อนี้ถูกใช้เป็นบัญชีเจ้าหน้าที่แล้ว');
  const saved = await makeUser(member.id, 'member', String(data.pin), { memberId: member.id, groupId: old && old.groupId, perms: old ? old.perms : SELF_DEFAULT, mustChange: true });
  ops.push(userOp(saved), auditOp(user, 'ตั้งบัญชีสมาชิก', member.id));
  return listUsers([...db.users.filter((u) => u.name !== member.id), saved]);
}

function deleteUser(data, { db, user, ops }) {
  const name = text(data.name, 30);
  if (name === user.name) fail('ลบบัญชีของตัวเองไม่ได้');
  if (!db.users.some((u) => u.name === name)) fail('ไม่พบผู้ใช้นี้');
  ops.push({ op: 'delProp', key: 'user:' + name }, auditOp(user, 'ลบผู้ใช้', name));
  return listUsers(db.users.filter((u) => u.name !== name));
}

/* ---------- ตัวช่วย ---------- */

function now() {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).formatToParts(new Date()).map((p) => [p.type, p.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}` };
}

/**
 * ข้อความอ่านง่ายของการเปลี่ยนแปลง เช่น "ยกเลิกรายการ: 2569-0002 / ใส่ผิด" ไม่เขียนลงแผ่นเดิมแล้ว
 * แต่ไปอยู่ในช่องรายละเอียดของแถวบันทึกทุกคำขอ (ดู finishOps) จึงมีรหัสบันทึกและรหัสรายการกำกับเสมอ
 */
function auditOp(user, action, detail) {
  return { op: 'audit', user: user.name, action, detail: String(detail || '') };
}

/** แยกข้อความ audit ออกจากคำสั่งเขียน ใส่ไว้ในบันทึกของคำขอนี้ ถ้า Apps Script ยังเป็นรุ่นเก่าที่ไม่มีบันทึก ให้เขียนแผ่นเดิมต่อไป */
function finishOps(ops, entry) {
  const notes = ops.filter((o) => o.op === 'audit');
  if (!notes.length) return ops;
  const rest = ops.filter((o) => o.op !== 'audit');
  entry.note = notes.map((n) => (n.detail ? `${n.action}: ${n.detail}` : n.action)).join(' ; ');
  if (!hasLog()) {
    const t = now();
    for (const n of notes) rest.push({ op: 'append', sheet: 'audit', rows: [[t.date, t.time, n.user, n.action, n.detail]] });
  }
  return rest;
}

/** ตัดช่องว่าง และตัดเครื่องหมายนำหน้าที่ Google Sheets จะตีความเป็นสูตร */
function text(v, max) {
  return String(v ?? '').replace(/\s+/g, ' ').replace(/^[\s=+\-@']+/, '').trim().slice(0, max);
}

function required(v, message) {
  if (!v) fail(message);
  return v;
}

// คำนวณเป็นสตางค์เสมอ เพื่อไม่ให้ทศนิยมคลาดเคลื่อน
function satang(baht) { return Math.round(Number(baht || 0) * 100); }

function parseAmount(v, allowZero) {
  const s = String(v ?? '').replace(/,/g, '').trim();
  if (!/^\d+(\.\d{1,2})?$/.test(s)) fail('กรุณาใส่จำนวนเงินเป็นตัวเลข ทศนิยมไม่เกิน 2 ตำแหน่ง');
  const amount = satang(s);
  if (!allowZero && amount === 0) fail('จำนวนเงินต้องมากกว่า 0');
  if (amount > MAX_BAHT * 100) fail('จำนวนเงินมากเกินไป กรุณาตรวจอีกครั้ง');
  return amount;
}

function baht(amount) {
  return (amount / 100).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',') + ' บาท';
}

const sum = (list, field) => list.reduce((total, t) => total + t[field], 0);

function closedToday(db) {
  const today = now().date;
  return db.closings.find((c) => c.date === today && c.closed) || null;
}

function requireOpenDay(db) {
  if (closedToday(db)) fail('วันนี้ปิดยอดแล้ว ให้ครูผู้ดูแลเปิดวันอีกครั้งก่อน');
}

/* ---------- คำสั่งจากหน้าเว็บ ---------- */

function publicTxn(t) {
  return {
    uid: t.uid, no: t.no, date: t.date, time: t.time, label: t.label, memberId: t.memberId, name: t.name, amount: t.amount,
    note: t.note, by: t.by, cash: t.cash, voids: t.voids, voidedBy: t.voidedBy
  };
}

const publicMember = ({ row, ...m }) => m;

const identity = (user, perms) => ({ name: user.name, role: user.role, perms: [...perms], mustChange: Boolean(user.mustChange) });

function memberHome(db, user, perms) {
  if (!user.memberId) return { user: identity(user, perms), today: now().date, member: null, txns: [] };
  const m = db.members.find((x) => x.id === user.memberId);
  if (!m || !m.active) fail('ไม่พบบัญชีสมาชิก กรุณาแจ้งผู้ดูแลระบบ');
  const own = db.txns.filter((t) => t.memberId === m.id);
  // ส่งเฉพาะข้อมูลของสมาชิกคนนี้ ไม่ส่งเงินสดรวม รายชื่อสมาชิกอื่น หรือชื่อผู้บันทึก และตามสิทธิ์ที่ได้รับ
  return {
    user: identity(user, perms), today: now().date,
    member: perms.has('self.balance')
      ? { id: m.id, name: m.name, room: m.room, savings: sum(own, 'savings'), shares: sum(own, 'shares') }
      : { id: m.id, name: m.name, room: m.room },
    txns: perms.has('self.history') ? own.map(({ by, ...t }) => publicTxn(t)).reverse().slice(0, 100) : []
  };
}

function load(data, { db, user, perms }) {
  if (![...perms].some((p) => !isSelf(p))) return memberHome(db, user, perms);
  const today = now().date;
  const byId = new Map(db.members.map((m) => [m.id, m]));
  for (const t of db.txns) {
    const m = byId.get(t.memberId);
    if (!m) continue;
    m.savings += t.savings;
    m.shares += t.shares;
  }
  const seesMembers = perms.has('members.view') || ['deposit', 'withdraw', 'buyShare', 'refundShare'].some((k) => perms.has('txn.' + k));
  const closed = closedToday(db);
  return {
    user: identity(user, perms), today,
    cash: perms.has('cash.view') ? sum(db.txns, 'cash') : null,
    members: seesMembers ? db.members.map(publicMember) : [],
    todayTxns: perms.has('txn.viewToday') ? db.txns.filter((t) => t.date === today).map(publicTxn).reverse() : [],
    // คนที่ไม่เห็นยอดเงินสด จะรู้แค่ว่าวันนี้ปิดยอดแล้วหรือยัง ไม่เห็นตัวเลข
    closed: closed && (perms.has('closings.view') ? closed : { date: closed.date, closed: true }),
    closings: perms.has('closings.view') ? [...db.closings].reverse().slice(0, 15) : []
  };
}

function nextNo(txns, date) {
  const prefix = `${Number(date.slice(0, 4)) + 543}-`;
  const max = txns.reduce((n, t) => (t.no.startsWith(prefix) ? Math.max(n, Number(t.no.slice(prefix.length)) || 0) : n), 0);
  return prefix + String(max + 1).padStart(4, '0');
}

function checkBalances(txns, memberId, change) {
  if (sum(txns, 'cash') + change.cash < 0) fail('เงินสดในระบบไม่พอ มีอยู่ ' + baht(sum(txns, 'cash')));
  if (!memberId) return;
  const own = txns.filter((t) => t.memberId === memberId);
  if (sum(own, 'savings') + change.savings < 0) fail('เงินฝากไม่พอ มีอยู่ ' + baht(sum(own, 'savings')));
  if (sum(own, 'shares') + change.shares < 0) fail('หุ้นไม่พอ มีอยู่ ' + baht(sum(own, 'shares')));
}

function writeTxn(t, { db, user, ops, requestId }) {
  const at = now();
  // รหัสรายการ (UUID) สร้างที่เซิร์ฟเวอร์ ไม่ใช่ค่าที่เบราว์เซอร์ส่งมา จึงปลอมหรือซ้ำไม่ได้
  Object.assign(t, { uid: hasLog(db) ? crypto.randomUUID() : '', no: nextNo(db.txns, at.date), date: at.date, time: at.time, by: user.name });
  ops.push({ op: 'append', sheet: 'txns', rows: [[t.no, t.date, t.time, t.label, t.memberId, t.name, t.amount / 100, t.note, t.by,
    t.cash / 100, t.savings / 100, t.shares / 100, t.voids, requestId, ...(hasLog(db) ? [t.uid] : [])]] });
  const own = [...db.txns, t].filter((x) => t.memberId && x.memberId === t.memberId);
  return { ...publicTxn(t), savingsAfter: sum(own, 'savings'), sharesAfter: sum(own, 'shares') };
}

function findMember(db, id) {
  return db.members.find((m) => m.id === String(id)) || fail('กรุณาเลือกสมาชิก');
}

function addTxn(data, ctx) {
  const { db, user, requestId } = ctx;
  const type = Object.hasOwn(TYPES, data.type) ? TYPES[data.type] : null;
  if (!type) fail('กรุณาเลือกประเภทรายการ');
  const same = db.txns.find((t) => t.requestId === requestId);
  if (same) return publicTxn(same);
  requireOpenDay(db);
  const amount = parseAmount(data.amount);
  const note = text(data.note, 100);
  if (type.note) required(note, 'กรุณาเขียนว่าเป็นค่าอะไร');
  const member = type.member ? findMember(db, data.memberId) : null;
  if (member && !member.active) fail('สมาชิกคนนี้ปิดบัญชีแล้ว');
  const t = {
    label: type.label, memberId: member ? member.id : '', name: member ? member.name : '', amount, note,
    cash: type.cash * amount, savings: type.savings * amount, shares: type.shares * amount, voids: '', voidedBy: ''
  };
  checkBalances(db.txns, t.memberId, t);
  return writeTxn(t, ctx);
}

/** ไม่ลบแถวเดิม แต่ลงรายการกลับยอด เพื่อให้ตรวจย้อนหลังได้ */
function voidTxn(data, ctx) {
  const { db, user, ops } = ctx;
  requireOpenDay(db);
  const reason = required(text(data.reason, 100), 'กรุณาเขียนเหตุผลที่ยกเลิก');
  const old = db.txns.find((t) => t.no === String(data.no));
  if (!old) fail('ไม่พบรายการนี้');
  if (old.voids) fail('รายการนี้เป็นรายการยกเลิกอยู่แล้ว');
  if (old.voidedBy) fail('รายการนี้ถูกยกเลิกไปแล้ว');
  const t = {
    label: VOID_LABEL, memberId: old.memberId, name: old.name, amount: old.amount, note: reason,
    cash: -old.cash, savings: -old.savings, shares: -old.shares, voids: old.no, voidedBy: ''
  };
  checkBalances(db.txns, t.memberId, t);
  const out = writeTxn(t, ctx);
  ops.push(auditOp(user, 'ยกเลิกรายการ', old.no + ' / ' + reason));
  return out;
}

function closeDay(data, { db, user, ops }) {
  requireOpenDay(db);
  const counted = parseAmount(data.counted, true);
  const expected = sum(db.txns, 'cash');
  const diff = counted - expected;
  const note = text(data.note, 100);
  if (diff !== 0) required(note, 'เงินไม่ตรง ' + baht(Math.abs(diff)) + ' กรุณานับอีกครั้ง หรือเขียนสาเหตุ');
  const at = now();
  ops.push(
    { op: 'append', sheet: 'closings', rows: [[at.date, at.time, expected / 100, counted / 100, diff / 100, note, user.name, 'ปิดแล้ว']] },
    auditOp(user, 'ปิดยอด', 'ผลต่าง ' + (diff < 0 ? '-' : '') + baht(Math.abs(diff))));
  return { date: at.date, time: at.time, expected, counted, diff, note, by: user.name, closed: true };
}

function reopenDay(data, { db, user, ops }) {
  const c = closedToday(db);
  if (!c) fail('วันนี้ยังไม่ได้ปิดยอด');
  ops.push({ op: 'set', sheet: 'closings', row: c.row, col: 8, values: ['เปิดใหม่'] }, auditOp(user, 'เปิดวันอีกครั้ง', c.date));
  return true;
}

function addMembers(data, { db, user, ops }) {
  const list = (Array.isArray(data.members) ? data.members : [])
    .map((m) => ({ name: text(m?.name, 60), room: text(m?.room, 20) })).filter((m) => m.name);
  if (!list.length) fail('กรุณาใส่ชื่อสมาชิก');
  if (list.length > 200) fail('เพิ่มได้ครั้งละไม่เกิน 200 คน');
  const seen = new Set(db.members.map((m) => m.name + '|' + m.room));
  for (const m of list) {
    if (seen.has(m.name + '|' + m.room)) fail(`มี "${m.name}" อยู่แล้ว`);
    seen.add(m.name + '|' + m.room);
  }
  const max = db.members.reduce((n, m) => Math.max(n, Number(m.id.replace(/\D/g, '')) || 0), 0);
  const today = now().date;
  ops.push(
    { op: 'append', sheet: 'members', rows: list.map((m, i) => ['M' + String(max + i + 1).padStart(3, '0'), m.name, m.room, 'ใช้งาน', today]) },
    auditOp(user, 'เพิ่มสมาชิก', list.length + ' คน'));
  return list.length;
}

function updateMember(data, { db, user, ops }) {
  const m = findMember(db, data.id);
  const name = required(text(data.name, 60), 'กรุณาใส่ชื่อสมาชิก');
  const active = data.active !== false;
  if (!active) {
    const own = db.txns.filter((t) => t.memberId === m.id);
    if (sum(own, 'savings') || sum(own, 'shares')) fail('ต้องถอนเงินฝากและคืนหุ้นให้หมดก่อนปิดบัญชี');
  }
  const room = text(data.room, 20);
  ops.push(
    { op: 'set', sheet: 'members', row: m.row, col: 2, values: [name, room, active ? 'ใช้งาน' : 'ปิด'] },
    auditOp(user, 'แก้ไขสมาชิก', `${m.id}: ${m.name} ${m.room} > ${name} ${room}${active ? '' : ' (ปิด)'}`));
  return true;
}

function memberHistory(data, { db, perms }) {
  const { id } = findMember(db, data.id);
  const list = db.txns.filter((t) => t.memberId === id).map(publicTxn).reverse().slice(0, 100);
  return perms.has('members.history') ? list : list.map(({ by, ...t }) => t);
}

function report(data, { db }) {
  const month = String(data.month);
  if (!/^\d{4}-\d{2}$/.test(month)) fail('กรุณาเลือกเดือน');
  const labelOf = new Map(db.txns.map((t) => [t.no, t.label]));
  const before = db.txns.filter((t) => t.date.slice(0, 7) < month);
  const inMonth = db.txns.filter((t) => t.date.slice(0, 7) === month);
  const upTo = before.concat(inMonth);
  // รายการยกเลิกหักออกจากประเภทเดิมของมัน
  const totals = Object.entries(TYPES).map(([key, type]) => ({
    key, label: type.label, cash: sum(inMonth.filter((t) => (t.voids ? labelOf.get(t.voids) : t.label) === type.label), 'cash')
  }));
  const cashOf = Object.fromEntries(totals.map((t) => [t.key, t.cash]));
  return {
    month, cashBefore: sum(before, 'cash'), cashAfter: sum(upTo, 'cash'), totals,
    net: cashOf.income + cashOf.expense, savings: sum(upTo, 'savings'), shares: sum(upTo, 'shares'),
    count: inMonth.length,
    closings: db.closings.filter((c) => c.date.slice(0, 7) === month && c.closed)
  };
}
