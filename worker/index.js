/**
 * ระบบการเงินสหกรณ์โรงเรียน: ตรรกะทั้งหมดอยู่ที่นี่
 * ข้อมูลอยู่ใน Google Sheets อ่านและเขียนผ่าน apps-script/Code.gs
 * ค่าลับที่ต้องตั้งใน Cloudflare: APPS_SCRIPT_URL และ API_SECRET
 */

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

const ACTIONS = {
  login: { fn: login, open: true },
  createFirstAdmin: { fn: createFirstAdmin, open: true },
  logout: { fn: logout, member: true },
  load: { fn: load, member: true },
  addTxn: { fn: addTxn, write: true },
  closeDay: { fn: closeDay, write: true },
  report: { fn: report },
  memberHistory: { fn: memberHistory },
  voidTxn: { fn: voidTxn, admin: true, write: true },
  reopenDay: { fn: reopenDay, admin: true, write: true },
  addMembers: { fn: addMembers, admin: true, write: true },
  updateMember: { fn: updateMember, admin: true, write: true },
  listUsers: { fn: (data, ctx) => listUsers(ctx.db.users), admin: true },
  saveUser: { fn: saveUser, admin: true, write: true },
  deleteUser: { fn: deleteUser, admin: true, write: true },
  saveMemberLogin: { fn: saveMemberLogin, admin: true, write: true }
};

export default {
  async fetch(request, env) {
    if (new URL(request.url).pathname !== '/api') return env.ASSETS.fetch(request);
    if (request.method !== 'POST') return new Response('Method Not Allowed', { status: 405 });
    let body;
    try {
      body = { ok: true, data: await handle(await readRequest(request), env, request.headers.get('CF-Connecting-IP') || 'unknown') };
    } catch (err) {
      if (err.userMessage) body = { ok: false, error: err.userMessage, code: err.code || '' };
      else {
        console.error(err.stack || err);
        body = { ok: false, error: 'ระบบขัดข้อง กรุณาลองใหม่ หรือแจ้งครูผู้ดูแล' };
      }
    }
    return Response.json(body, { headers: { 'Cache-Control': 'no-store' } });
  }
};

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

async function handle(req, env, ip) {
  const action = Object.hasOwn(ACTIONS, req.action) ? ACTIONS[req.action] : null;
  if (!action) fail('ไม่รู้จักคำสั่งนี้');
  if (!env.APPS_SCRIPT_URL || !env.API_SECRET) fail('ยังไม่ได้เชื่อม Google Sheets กรุณาแจ้งครูผู้ดูแล');
  const data = req.data && typeof req.data === 'object' ? req.data : {};
  if (action.open) return action.fn(data, env, ip);

  const session = await verifyToken(req.token, env);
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
    // บัญชีสมาชิกใช้ได้เฉพาะคำสั่งที่ระบุ member: true ที่เหลือปฏิเสธทั้งหมด
    if (user.role === 'member' && !action.member) fail('บัญชีสมาชิกดูได้เฉพาะยอดของตัวเอง');
    if (action.admin && user.role !== 'admin') fail('เฉพาะครูผู้ดูแลเท่านั้น');
    // กดซ้ำหรือเน็ตหลุดแล้วส่งใหม่ จะได้ผลเดิม ไม่บันทึกซ้ำ
    if (db.done) return db.done.result;

    const ops = [];
    const result = await action.fn(data, { db, user, ops, requestId, session, env });
    if (!action.write) {
      if (ops.length) await store(env, { op: 'commit', ops });
      return result;
    }
    const saved = await store(env, { op: 'commit', expect: db.version, requestKey: read.requestKey, result, ops });
    if (saved.done) return saved.done.result;
    if (!saved.conflict) return result;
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
  const raw = await store(env, { op: 'read', ...extra });
  const txns = raw.txns.filter((r) => r[0]).map((r) => ({
    no: String(r[0]), date: String(r[1]), time: String(r[2]), label: String(r[3]), memberId: String(r[4]),
    name: String(r[5]), amount: satang(r[6]), note: String(r[7]), by: String(r[8]), cash: satang(r[9]),
    savings: satang(r[10]), shares: satang(r[11]), voids: String(r[12]), requestId: String(r[13]), voidedBy: ''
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
  return { ...raw, txns, members, closings };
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

async function makeUser(name, role, pin, memberId) {
  if (!/^\d{6,12}$/.test(pin)) fail('PIN ต้องเป็นตัวเลข 6 ถึง 12 หลัก');
  if (/^(\d)\1+$/.test(pin) || '01234567890123'.includes(pin)) fail('PIN นี้เดาง่ายเกินไป กรุณาเปลี่ยน');
  const salt = crypto.randomUUID();
  return { name, role, salt, hash: await hashPin(pin, salt), ...(memberId ? { memberId } : {}) };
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

async function login(data, env, ip) {
  const name = text(data.name, 30);
  const db = await readDb(env, { attempts: attempts(name, ip) });
  const user = db.users.find((u) => u.name === name);
  checkAttempt(db, Boolean(user) && await hashPin(String(data.pin), user.salt) === user.hash);
  await store(env, { op: 'commit', ops: [{ op: 'cacheDel', key: `fail:${name}|${ip}` }, { op: 'cacheDel', key: 'fail:' + name }, auditOp(user, 'เข้าสู่ระบบ', '')] });
  return session(user, env);
}

async function createFirstAdmin(data, env) {
  const db = await readDb(env, { attempts: [['#setup', MAX_FAILS]] });
  checkAttempt(db, Boolean(db.setupCode) && String(data.code).trim().toUpperCase() === db.setupCode);
  const name = required(text(data.name, 30), 'กรุณาใส่ชื่อผู้ใช้');
  const user = await makeUser(name, 'admin', String(data.pin));
  const saved = await store(env, {
    op: 'commit', expect: db.version,
    ops: [userOp(user), { op: 'delProp', key: 'setupCode' }, { op: 'cacheDel', key: 'fail:#setup' }, auditOp(user, 'ตั้งครูผู้ดูแล', name)]
  });
  if (saved.conflict) fail('มีคนใช้งานพร้อมกันหลายคน กรุณาลองใหม่');
  return session(user, env);
}

function logout(data, { ops, session }) {
  ops.push({ op: 'cachePut', key: 'out:' + session.id, ttl: SESSION_SECONDS });
  return true;
}

function listUsers(users) {
  return users.map((u) => ({ name: u.name, role: u.role, ...(u.memberId ? { memberId: u.memberId } : {}) }));
}

async function saveUser(data, { db, user, ops }) {
  const name = required(text(data.name, 30), 'กรุณาใส่ชื่อผู้ใช้');
  const role = data.role === 'admin' ? 'admin' : 'staff';
  if (db.users.some((u) => u.name === name && u.role === 'member')) fail('ชื่อนี้เป็นบัญชีสมาชิก กรุณาใช้ชื่ออื่น');
  if (name === user.name && role !== 'admin') fail('ลดสิทธิ์ของตัวเองไม่ได้');
  const saved = await makeUser(name, role, String(data.pin));
  ops.push(userOp(saved), auditOp(user, 'ตั้งผู้ใช้', name + ' / ' + (role === 'admin' ? 'ครูผู้ดูแล' : 'เจ้าหน้าที่')));
  return listUsers([...db.users.filter((u) => u.name !== name), saved]);
}

async function saveMemberLogin(data, { db, user, ops }) {
  const member = findMember(db, data.id);
  if (!member.active) fail('สมาชิกนี้ปิดบัญชีแล้ว');
  // ชื่อผู้ใช้ของสมาชิกคือรหัสสมาชิก เช่น M001
  const old = db.users.find((u) => u.name === member.id);
  if (old && old.role !== 'member') fail('ชื่อนี้ถูกใช้เป็นบัญชีเจ้าหน้าที่แล้ว');
  const saved = await makeUser(member.id, 'member', String(data.pin), member.id);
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

function auditOp(user, action, detail) {
  const t = now();
  return { op: 'append', sheet: 'audit', rows: [[t.date, t.time, user.name, action, detail]] };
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
    no: t.no, date: t.date, time: t.time, label: t.label, memberId: t.memberId, name: t.name, amount: t.amount,
    note: t.note, by: t.by, cash: t.cash, voids: t.voids, voidedBy: t.voidedBy
  };
}

const publicMember = ({ row, ...m }) => m;

function memberHome(db, user) {
  const m = db.members.find((x) => x.id === user.memberId);
  if (!m || !m.active) fail('ไม่พบบัญชีสมาชิก กรุณาแจ้งครูผู้ดูแล');
  const own = db.txns.filter((t) => t.memberId === m.id);
  // ส่งเฉพาะข้อมูลของสมาชิกคนนี้ ไม่ส่งเงินสดรวม รายชื่อสมาชิกอื่น หรือชื่อผู้บันทึก
  return {
    user: { name: user.name, role: 'member' }, today: now().date,
    member: { id: m.id, name: m.name, room: m.room, savings: sum(own, 'savings'), shares: sum(own, 'shares') },
    txns: own.map(({ by, ...t }) => publicTxn(t)).reverse().slice(0, 100)
  };
}

function load(data, { db, user }) {
  if (user.role === 'member') return memberHome(db, user);
  const today = now().date;
  const byId = new Map(db.members.map((m) => [m.id, m]));
  for (const t of db.txns) {
    const m = byId.get(t.memberId);
    if (!m) continue;
    m.savings += t.savings;
    m.shares += t.shares;
  }
  return {
    user: { name: user.name, role: user.role }, today, cash: sum(db.txns, 'cash'), members: db.members.map(publicMember),
    todayTxns: db.txns.filter((t) => t.date === today).map(publicTxn).reverse(),
    closed: closedToday(db), closings: [...db.closings].reverse().slice(0, 15)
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
  Object.assign(t, { no: nextNo(db.txns, at.date), date: at.date, time: at.time, by: user.name });
  ops.push({ op: 'append', sheet: 'txns', rows: [[t.no, t.date, t.time, t.label, t.memberId, t.name, t.amount / 100, t.note, t.by,
    t.cash / 100, t.savings / 100, t.shares / 100, t.voids, requestId]] });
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
  if (type.admin && user.role !== 'admin') fail('เฉพาะครูผู้ดูแลเท่านั้น');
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

function memberHistory(data, { db }) {
  const { id } = findMember(db, data.id);
  return db.txns.filter((t) => t.memberId === id).map(publicTxn).reverse().slice(0, 100);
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
