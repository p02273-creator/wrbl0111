/**
 * ระบบการเงินสหกรณ์โรงเรียน: ตรรกะทั้งหมดอยู่ที่นี่
 * ข้อมูลอยู่ใน Google Sheets อ่านและเขียนผ่าน apps-script/Code.gs
 * ค่าลับที่ต้องตั้งใน Cloudflare: APPS_SCRIPT_URL และ API_SECRET
 */

import { schemaFor, schemaHash } from './schema.js';
import * as link from './google-link.js';
export { WrblDb } from './db-object.js';
import { missingSettings, marker, deployedStatus, updateScript, GoogleError, REQUIRED as SCRIPT_SETTINGS, SCRIPT_ADAPTER } from './script-sync.js';

const TZ = 'Asia/Bangkok';
const SESSION_SECONDS = 6 * 60 * 60;
const MAX_FAILS = 5;       // ต่อชื่อผู้ใช้ต่อเครื่อง (IP)
const MAX_FAILS_ANY = 30;  // ต่อชื่อผู้ใช้ จากทุกเครื่องรวมกัน
const MAX_BAHT = 1000000;
const RETRIES = 5;

// cash / savings / shares คือทิศทางที่รายการแต่ละประเภทมีผลต่อยอดนั้น
const TYPES = {
  deposit: { label: 'ฝากเงิน', member: true, cash: 1, savings: 1, shares: 0, feature: 'savings' },
  withdraw: { label: 'ถอนเงิน', member: true, cash: -1, savings: -1, shares: 0, feature: 'savings' },
  buyShare: { label: 'ซื้อหุ้น', member: true, cash: 1, savings: 0, shares: 1, box: 'shares', feature: 'shares' },
  refundShare: { label: 'คืนหุ้น', member: true, cash: -1, savings: 0, shares: -1, box: 'shares', approval: true, feature: 'shares' },
  income: { label: 'รายรับอื่น', member: false, cash: 1, savings: 0, shares: 0, note: true },
  expense: { label: 'รายจ่าย', member: false, cash: -1, savings: 0, shares: 0, note: true },
  // เบิกเงินจากกล่องเงินร้านค้า สร้างได้ทางการอนุมัติคำขอเท่านั้น (ต้องมีอีกคนอนุมัติ)
  // เงินทอนที่ผู้เบิกคืนหลังใช้จริงน้อยกว่าที่เบิก สร้างได้ทางการเคลียร์เงินเบิกเท่านั้น
  requisitionReturn: { label: 'คืนเงินเบิก', member: false, cash: 1, savings: 0, shares: 0, internal: true, feature: 'requisitionClearing' },
  requisition: { label: 'เบิกเงิน', member: false, cash: -1, savings: 0, shares: 0, internal: true, feature: 'requisition' },
  opening: { label: 'เงินสดตั้งต้น', member: false, cash: 1, savings: 0, shares: 0, admin: true },
  openingShares: { label: 'เงินสดตั้งต้น (เงินหุ้น)', member: false, cash: 1, savings: 0, shares: 0, admin: true, box: 'shares', feature: 'shares' },
  // สร้างได้ทาง API ขายสินค้าเท่านั้น (มีรายการสินค้าและสต็อกกำกับ) หน้าเว็บบันทึกเองไม่ได้
  sale: { label: 'ขายสินค้า', member: false, cash: 1, savings: 0, shares: 0, internal: true }
};
const VOID_LABEL = 'ยกเลิกรายการ';

// ช่องทางรับเงินของการขาย: โอน/พร้อมเพย์ เข้าบัญชีไม่เข้าลิ้นชัก จึงบันทึกยอดขายเต็มแต่ผลต่อเงินสดเป็น 0 (ยอดนับเงินสดตอนปิดยอดไม่เพี้ยน)
const PAYMENTS = { cash: 'เงินสด', transfer: 'โอน/พร้อมเพย์' };
const TRANSFER_LABEL = PAYMENTS.transfer;

// เงินสดแยกเป็นสองกล่อง นับและปิดยอดแยกกัน และเงินกล่องหนึ่งไม่ถูกใช้จ่ายแทนอีกกล่อง
// รายการเงินทุกประเภทอยู่กล่องร้านค้า ยกเว้นซื้อหุ้นและคืนหุ้นที่อยู่กล่องเงินหุ้น (กำหนดที่ TYPES.box)
const BOXES = { shop: 'เงินร้านค้า', shares: 'เงินหุ้น' };
const boxOfLabel = (label) => (Object.values(TYPES).find((t) => t.label === label) || {}).box || 'shop';

// สิทธิ์ทั้งหมดที่ระบบมี ใช้ทั้งตรวจฝั่งเซิร์ฟเวอร์และแสดงในหน้าตั้งสิทธิ์
const CATALOG = [
  { key: 'txn.deposit', label: 'ฝากเงิน', area: 'บันทึกรายการ' },
  { key: 'txn.withdraw', label: 'ถอนเงิน', area: 'บันทึกรายการ' },
  { key: 'txn.buyShare', label: 'ซื้อหุ้น', area: 'บันทึกรายการ' },
  { key: 'txn.refundShare', label: 'ขอคืนหุ้น (ต้องมีอีกคนอนุมัติ)', area: 'บันทึกรายการ' },
  { key: 'requisition.request', label: 'ขอเบิกเงินจากกล่องเงินร้านค้า (ต้องมีอีกคนอนุมัติ)', area: 'บันทึกรายการ' },
  { key: 'requisition.approve', label: 'อนุมัติหรือไม่อนุมัติการเบิกเงิน (ต้องไม่ใช่คนที่ขอเอง)', area: 'บันทึกรายการ' },
  { key: 'shop.discount', label: 'ให้ส่วนลดตอนขายหน้าร้าน', area: 'ร้านค้า' },
  { key: 'refund.approve', label: 'อนุมัติหรือไม่อนุมัติการคืนหุ้น (ต้องไม่ใช่คนที่ขอเอง)', area: 'บันทึกรายการ' },
  { key: 'txn.income', label: 'รายรับอื่น', area: 'บันทึกรายการ' },
  { key: 'txn.expense', label: 'รายจ่าย', area: 'บันทึกรายการ' },
  { key: 'txn.opening', label: 'ตั้งเงินสดตั้งต้น (เงินร้านค้า)', area: 'บันทึกรายการ' },
  { key: 'txn.openingShares', label: 'ตั้งเงินสดตั้งต้น (เงินหุ้น)', area: 'บันทึกรายการ' },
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
  { key: 'shop.view', label: 'ดูสินค้า ราคา และยอดสต็อก', area: 'ร้านค้า' },
  { key: 'shop.sell', label: 'ขายสินค้าที่หน้าเว็บ', area: 'ร้านค้า' },
  { key: 'shop.stock', label: 'รับสินค้า นับสต็อก ปรับยอด', area: 'ร้านค้า' },
  { key: 'shop.products', label: 'เพิ่มและแก้สินค้า ราคา', area: 'ร้านค้า' },
  { key: 'report.view', label: 'ดูรายงานสรุปรายเดือน', area: 'รายงาน' },
  { key: 'export.data', label: 'ส่งออกข้อมูลเป็นไฟล์ CSV (มีชื่อสมาชิก)', area: 'รายงาน' },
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
  load: { fn: load, self: true, needs: ['refunds', 'requisitions'] },
  requestRequisition: { fn: requestRequisition, feature: 'requisition', perm: 'requisition.request', write: true, needs: ['requisitions'] },
  cancelRequisition: { fn: cancelRequisition, perm: 'requisition.request', write: true, needs: ['requisitions'] },
  clearRequisition: { fn: clearRequisition, feature: 'requisitionClearing', perm: 'requisition.approve', write: true, needs: ['requisitions'] },
  dayReport: { fn: dayReport, feature: 'dayReport', perm: 'report.view' },
  reorderList: { fn: reorderList, feature: 'reorderList', needs: ['products'], allow: (data, { perms }) => ['shop.view', 'shop.sell', 'shop.stock', 'shop.products'].some((p) => perms.has(p)) },
  setCost: { fn: setCost, feature: 'profit', perm: 'shop.products', write: true, needs: ['products'] },
  signOutEveryone: { fn: signOutEveryone, feature: 'sessions', perm: 'users.manage', write: true },
  signOutUser: { fn: signOutUser, feature: 'sessions', perm: 'users.manage', write: true },
  decideRequisition: { fn: decideRequisition, feature: 'requisition', perm: 'requisition.approve', write: true, needs: ['requisitions'] },
  requestRefund: { fn: requestRefund, feature: 'shares', perm: 'txn.refundShare', write: true, needs: ['refunds'] },
  cancelRefund: { fn: cancelRefund, perm: 'txn.refundShare', write: true, needs: ['refunds'] },
  decideRefund: { fn: decideRefund, feature: 'shares', perm: 'refund.approve', write: true, needs: ['refunds'] },
  changePin: { fn: changePin, write: true, allow: (data, { user, perms }) => perms.has('self.pin') || Boolean(user.mustChange) },
  addTxn: { fn: addTxn, write: true, allow: (data, { perms }) => Object.hasOwn(TYPES, data.type) && perms.has('txn.' + data.type) },
  closeDay: { fn: closeDay, perm: 'day.close', write: true },
  exportData: { fn: exportData, feature: 'export', perm: 'export.data' },
  memberStatement: { fn: memberStatement, feature: 'statement', allow: (data, { user, perms }) => perms.has('members.history') || (Boolean(user.memberId) && String(data.id) === user.memberId && perms.has('self.history')) },
  importMembers: { fn: importMembers, feature: 'yearEnd', perm: 'members.add', write: true },
  promoteRooms: { fn: promoteRooms, feature: 'yearEnd', perm: 'members.edit', write: true },
  closeGraduates: { fn: closeGraduates, feature: 'yearEnd', perm: 'members.edit', write: true },
  chartData: { fn: chartData, perm: 'report.view' },
  report: { fn: report, perm: 'report.view', needs: ['products'] },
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
  listApiKeys: { fn: listApiKeys, perm: 'users.manage' },
  createApiKey: { fn: createApiKey, feature: 'api', perm: 'users.manage', write: true, cacheResult: (r) => ({ id: r.id, name: r.name, repeated: true }) },
  updateApiKey: { fn: updateApiKey, perm: 'users.manage', write: true },
  deleteApiKey: { fn: deleteApiKey, perm: 'users.manage', write: true },
  // ร้านค้าที่หน้าเว็บ ใช้ตรรกะเดียวกับ API (ยอดเงินคำนวณที่เซิร์ฟเวอร์ ขายกับสต็อกเปลี่ยนพร้อมกัน)
  inventory: { fn: webInventory, feature: 'shop', needs: ['products'], allow: (data, { perms }) => ['shop.view', 'shop.sell', 'shop.stock', 'shop.products'].some((p) => perms.has(p)) },
  sellItems: { fn: webSell, feature: 'shop', perm: 'shop.sell', write: true, needs: ['products'] },
  saveStock: { fn: webStock, feature: 'shop', perm: 'shop.stock', write: true, needs: ['products'] },
  saveProducts: { fn: webProducts, feature: 'shop', perm: 'shop.products', write: true, needs: ['products'] },
  listHooks: { fn: listHooks, perm: 'users.manage' },
  createHook: { fn: createHook, perm: 'users.manage', write: true, cacheResult: (r) => ({ id: r.id, name: r.name, repeated: true }) },
  updateHook: { fn: updateHook, perm: 'users.manage', write: true, cacheResult: ({ secret, ...rest }) => rest },
  deleteHook: { fn: deleteHook, perm: 'users.manage', write: true },
  testHook: { fn: testHook, perm: 'users.manage' },
  listDeliveries: { fn: listDeliveries, perm: 'users.manage' },
  retryDelivery: { fn: retryDelivery, perm: 'users.manage' },
  listFeatures: { fn: (data, { db, user }) => { adminOnly(user); return featuresReply(db); }, perm: 'users.manage' },
  sqliteStatus: { fn: sqliteStatus, perm: 'users.manage' },
  sqliteImport: { fn: (data, ctx) => sqliteCommand(ctx, 'sqlImport', 'ย้ายข้อมูลเข้า SQLite'), perm: 'users.manage' },
  sqliteSync: { fn: (data, ctx) => sqliteCommand(ctx, 'sqlSync', 'ซิงค์ไป Google Sheets'), perm: 'users.manage' },
  sqliteVerify: { fn: (data, ctx) => sqliteCommand(ctx, 'sqlVerify', 'ตรวจความตรงกัน'), perm: 'users.manage' },
  sqliteRevert: { fn: (data, ctx) => sqliteCommand(ctx, 'sqlRevert', 'กลับไปใช้ Google Sheets'), perm: 'users.manage' },
  sqliteSkip: { fn: (data, ctx) => sqliteCommand(ctx, 'sqlSkip', 'ข้ามรายการที่ติดค้าง'), perm: 'users.manage' },
  scriptStatus: { fn: scriptStatus, perm: 'users.manage' },
  googleConnect: { fn: googleConnect, feature: 'autoUpdate', perm: 'users.manage' },
  googleSaveSettings: { fn: googleSaveSettings, perm: 'users.manage', write: true },
  googleDisconnect: { fn: googleDisconnect, perm: 'users.manage', write: true },
  syncScript: { fn: syncScript, feature: 'autoUpdate', perm: 'users.manage' },
  setFeature: { fn: setFeature, perm: 'users.manage', write: true, needs: ['refunds', 'requisitions'] },
  activityLog: { fn: activityLog, perm: 'log.view' },
  verifyLog: { fn: verifyLog, perm: 'log.view' }
};

export default {
  async fetch(request, env, ctx) {
    const path = new URL(request.url).pathname;
    if (path.startsWith('/v1/')) return apiFetch(request, env, ctx);
    if (path === link.CALLBACK_PATH && request.method === 'GET') return googleCallback(request, env);
    if (path !== '/api') return env.ASSETS.fetch(request);
    if (request.method !== 'POST') return new Response('Method Not Allowed', { status: 405 });
    // ทุกคำขอมีบันทึกหนึ่งแถว: ใครทำอะไร จากที่ไหน ผลเป็นอย่างไร (ไม่เก็บ PIN โทเคน หรือรหัสลับ)
    const entry = {
      id: crypto.randomUUID(), ip: text(request.headers.get('CF-Connecting-IP') || 'unknown', 45), action: '', user: '', role: '',
      outcome: '', detail: '', note: '', reason: '', requestId: '', txnUid: '', logged: false
    };
    let body;
    try {
      body = { ok: true, data: await handle(await readRequest(request), env, entry.ip, entry) };
      entry.outcome = entry.outcome || 'สำเร็จ';
    } catch (err) {
      const message = err.userMessage || 'ระบบขัดข้อง';
      entry.outcome = !err.userMessage ? 'ข้อผิดพลาด' : err.code === 'LOGIN' ? 'ต้องเข้าสู่ระบบ' : message === NO_PERM ? 'ไม่มีสิทธิ์' : 'ถูกปฏิเสธ';
      entry.reason = text(message, 300);
      if (err.userMessage) body = { ok: false, error: err.userMessage, code: err.code || '' };
      else {
        console.error(err.stack || err);
        body = { ok: false, error: 'ระบบขัดข้อง กรุณาลองใหม่ หรือแจ้งครูผู้ดูแล' };
      }
    }
    // การเขียนจริงบันทึกในคำสั่งเดียวกับข้อมูล ส่วนที่เหลือบันทึกหลังตอบกลับ ผู้ใช้จึงไม่ต้องรอ
    await record(entry, env, ctx);
    await afterCommit(entry, env, ctx);
    return Response.json(body, { headers: SAFE_HEADERS });
  },

  // Cron Trigger (ทุก 5 นาที): ส่งข้อมูลออกที่ค้างหรือส่งไม่สำเร็จซ้ำ
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runDue(env).catch((err) => console.error('scheduled failed: ' + (err && err.message))));
    ctx.waitUntil(autoUpdateScript(env).catch((err) => console.error('script update failed: ' + (err && err.message))));
    if (env.DB) ctx.waitUntil(callStore(env, { op: 'sqlSync' }).catch((err) => console.error('sqlite sync failed: ' + (err && err.message))));
  }
};

async function record(entry, env, ctx) {
  if (entry.logged) return;
  const pending = writeLog(env, entry);
  if (ctx && ctx.waitUntil) ctx.waitUntil(pending); else await pending;
}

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

/**
 * แถวบันทึกหนึ่งแถว: "รายละเอียด" = ข้อมูลคำขอดิบ (ตัด PIN โทเคน รหัสลับแล้ว)
 * "รายละเอียดอ่านง่าย" = ข้อความสำหรับคน เช่น "ยกเลิกรายการ: 2569-0002 / ใส่ผิด" หรือเหตุผลที่ถูกปฏิเสธ
 * Apps Script รุ่นก่อน 6 ไม่มีคอลัมน์หลัง จึงรวมไว้ในช่องรายละเอียดเหมือนเดิม
 */
function logRow(e) {
  const at = now();
  const head = [e.id, at.date, at.time, text(e.user, 30), e.role, e.ip, e.action, e.outcome];
  const human = text([e.note, e.reason].filter(Boolean).join(' | '), 500);
  if (adapterVersion >= 6) return [...head, text(e.detail, 500), e.requestId, e.txnUid, '', human];
  return [...head, text([e.note, e.detail, e.reason].filter(Boolean).join(' | '), 500), e.requestId, e.txnUid, ''];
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
  const keys = ['id', 'date', 'time', 'user', 'role', 'ip', 'action', 'outcome', 'detail', 'requestId', 'txnUid', 'sig', 'human'];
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
  // คำสั่งที่ต้องอ่านแผ่นเสริม (เช่น คำขอคืนหุ้น) ระบุไว้ที่ needs
  if (action.needs) read.extra = Object.fromEntries(action.needs.map((n) => [n, NEEDS[n]]));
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
    // ผู้ดูแลสั่งให้ทุกคนหรือคนนี้ออกจากระบบ: โทเคนที่ออกก่อนเวลานั้นใช้ไม่ได้ (โทเคนเก่าที่ไม่มีเวลาออกถือว่าเก่าที่สุด)
    const cutoff = Math.max(db.epoch || 0, Number(user.signedOutAt) || 0);
    if (cutoff && !(Number(session.iat) >= cutoff)) fail('กรุณาเข้าสู่ระบบใหม่', 'LOGIN');
    entry.role = user.role;
    // สิทธิ์อ่านใหม่จากชีตทุกคำขอ ผู้ดูแลเปลี่ยนสิทธิ์แล้วมีผลทันที
    const perms = permsOf(user, db);
    if (!action.self && !(action.perm ? perms.has(action.perm) : action.allow && action.allow(data, { user, perms }))) fail(NO_PERM);
    if (action.feature) needFeature(db, action.feature);
    // ปิดให้สมาชิกดูข้อมูลตัวเอง คนที่ไม่มีสิทธิ์ทำงานอื่นจะใช้งานต่อไม่ได้ (ออกจากระบบได้)
    if (!featureOn(db, 'memberLogin') && ![...perms].some((p) => !isSelf(p)) && req.action !== 'logout') fail(MEMBER_LOGIN_OFF);
    // กดซ้ำหรือเน็ตหลุดแล้วส่งใหม่ จะได้ผลเดิม ไม่บันทึกซ้ำ
    if (db.done) { entry.outcome = 'ซ้ำ (ใช้ผลเดิม)'; return db.done.result; }

    const ops = [];
    const events = [];
    const result = await action.fn(data, { db, user, perms, ops, requestId, session, env, events });
    entry.txnUid = txnUidsOf(result);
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
    // เหตุการณ์ที่ต้องส่งไปแอปอื่น เข้าคิวในคำสั่งเดียวกับการเปลี่ยนแปลงข้อมูล จึงไม่มีทางที่ข้อมูลเปลี่ยนแต่ไม่ถูกส่งต่อ
    const outbox = outboxFor(db, events, `web:${user.name}`);
    todo.push(...outbox.ops);
    const saved = await store(env, { op: 'commit', expect: db.version, requestKey: read.requestKey, result: action.cacheResult ? action.cacheResult(result) : result, ops: todo });
    if (saved.done) { entry.outcome = 'ซ้ำ (ใช้ผลเดิม)'; return saved.done.result; }
    if (!saved.conflict) { entry.logged = hasLog(db); entry.deliver = outbox.rows; return result; }
  }
  fail('มีคนใช้งานพร้อมกันหลายคน กรุณาลองใหม่');
}

/* ---------- ติดต่อ Apps Script ---------- */

/**
 * ส่งคำสั่งไปที่ที่เก็บข้อมูล: ถ้าผูก Durable Object (env.DB) ไว้ ส่งไปที่ตัวกลางฐานข้อมูล ซึ่งจะตอบจาก SQLite หรือส่งต่อ Apps Script
 * ถ้าไม่ได้ผูกไว้ ส่งตรงไป Apps Script เหมือนเดิม คืนคำตอบดิบ ({ ok, data } หรือ { ok: false, error })
 */
async function callStore(env, body) {
  try {
    // SQLITE_DISABLED=1 ตั้งใน Cloudflare ได้ทันทีโดยไม่ต้องเผยแพร่โค้ดใหม่ เพื่อข้ามฐานข้อมูลหลักไปใช้ Apps Script ตรง ๆ (ใช้เฉพาะตอนยังไม่ได้ย้ายข้อมูล)
    if (env.DB && env.SQLITE_DISABLED !== '1') {
      const res = await env.DB.get(env.DB.idFromName('wrbl')).fetch('https://db.internal/', { method: 'POST', body: JSON.stringify(body) });
      return JSON.parse(await res.text());
    }
    // ไม่มีตัวกลาง: คำสั่งถามรุ่นของสคริปต์จริงก็คือคำสั่ง info
    const sent = body.op === 'scriptInfo' ? { ...body, op: 'info' } : body;
    const res = await fetch(env.APPS_SCRIPT_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ ...sent, secret: env.API_SECRET })
    });
    const text = await res.text();
    try {
      return JSON.parse(text);
    } catch {
      console.error('Apps Script reply is not JSON: status=' + res.status + ' type=' + res.headers.get('content-type') + ' redirected=' + res.redirected + ' html=' + /^\s*<(!doctype|html)/i.test(text));
      throw new Error('bad reply');
    }
  } catch (err) {
    console.error('Store call failed: ' + (env.APPS_SCRIPT_URL ? '' : 'APPS_SCRIPT_URL missing; ') + (env.API_SECRET ? '' : 'API_SECRET missing; ') + (err && err.message));
    fail('เชื่อมต่อ Google Sheets ไม่ได้ กรุณากดอีกครั้ง ระบบจะไม่บันทึกซ้ำ');
  }
}

async function store(env, body) {
  const reply = await callStore(env, body);
  if (reply.ok) return reply.data;
  if (reply.error === 'busy') fail('มีคนใช้งานพร้อมกันหลายคน กรุณาลองใหม่');
  console.error('Apps Script: ' + reply.error);
  fail('Google Sheets ขัดข้อง กรุณาแจ้งครูผู้ดูแล');
}

// ผลตอบกลับของ API ไม่ถูกเก็บไว้ในแคช และเบราว์เซอร์ไม่เดาชนิดไฟล์เอง
const SAFE_HEADERS = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' };

let schemaSent = '';

async function readDb(env, extra = {}) {
  // ถ้าจะอ่านแผ่นใหม่ (เช่น สินค้า) ต้องให้ Apps Script ได้แผนผังก่อน ไม่งั้นการอ่านครั้งแรกล้ม ตรวจครั้งเดียวต่อ isolate
  if (extra.extra && !schemaSent) {
    try {
      const info = await store(env, { op: 'info' });
      const want = await schemaHash(info.adapter);
      if (Number(info.adapter || 0) >= 4 && info.schemaHash !== want) await store(env, { op: 'migrate', hash: want, sheets: schemaFor(info.adapter) });
      schemaSent = want;
    } catch { /* สคริปต์รุ่นเก่า ไม่มีคำสั่งนี้ ข้ามไป */ }
  }
  let raw = await store(env, { op: 'read', props: { keys: 'key:', features: 'feature:', hooks: 'hook:', lock: 'scriptsync', google: 'google:', epoch: 'sessionEpoch' }, ...extra });
  // Apps Script ยังไม่ได้แผนผังแผ่นงานล่าสุด (เพิ่มแผ่นหรือคอลัมน์ใหม่ใน worker/schema.js) ส่งให้สร้างให้ แล้วอ่านใหม่
  // ผลการนับรหัสผิดและการตรวจคำขอซ้ำใช้ของการอ่านครั้งแรก เพื่อไม่ให้นับซ้ำ
  const wanted = await schemaHash(raw.adapter);
  if (Number(raw.adapter || 0) >= 4 && raw.schemaHash !== wanted) {
    const done = await store(env, { op: 'migrate', hash: wanted, sheets: schemaFor(raw.adapter) });
    if (done.warnings && done.warnings.length) console.error('schema warnings: ' + done.warnings.join(' | '));
    const { attempts, requestKey, revokedKey, ...rest } = extra;
    const again = await store(env, { op: 'read', props: { keys: 'key:', features: 'feature:', hooks: 'hook:', lock: 'scriptsync', google: 'google:', epoch: 'sessionEpoch' }, ...rest });
    raw = { ...again, locked: raw.locked, done: raw.done, revoked: raw.revoked };
  }
  const txns = raw.txns.filter((r) => r[0]).map((r) => ({
    no: String(r[0]), date: String(r[1]), time: String(r[2]), label: String(r[3]), memberId: String(r[4]),
    name: String(r[5]), amount: satang(r[6]), note: String(r[7]), by: String(r[8]), cash: satang(r[9]),
    savings: satang(r[10]), shares: satang(r[11]), voids: String(r[12]), requestId: String(r[13]), uid: String(r[14] || ''), payment: String(r[15] || ''), voidedBy: ''
  }));
  const byNo = new Map(txns.map((t) => [t.no, t]));
  for (const t of txns) if (t.voids && byNo.has(t.voids)) byNo.get(t.voids).voidedBy = t.no;
  // รายการยกเลิกอยู่กล่องเดียวกับรายการเดิม
  // base = ประเภทของรายการเดิม (รายการยกเลิกใช้ประเภทเดียวกับรายการที่ถูกยกเลิก) ใช้รวมยอดซื้อของสมาชิกและรายงาน
  for (const t of txns) { t.base = t.voids && byNo.has(t.voids) ? byNo.get(t.voids).label : t.label; t.box = boxOfLabel(t.base); deriveSale(t); }
  // row คือเลขแถวจริงในแผ่นงาน จึงต้องจำไว้ก่อนกรองแถวว่าง
  const members = raw.members.map((r, i) => ({
    row: i + 2, id: String(r[0]), name: String(r[1]), room: String(r[2]), active: String(r[3]) !== 'ปิด', savings: 0, shares: 0, purchases: 0
  })).filter((m) => m.id);
  const closings = raw.closings.map((r, i) => ({
    row: i + 2, date: String(r[0]), time: String(r[1]), expected: satang(r[2]), counted: satang(r[3]),
    diff: satang(r[4]), note: String(r[5]), by: String(r[6]), closed: String(r[7]) === 'ปิดแล้ว', box: String(r[8] || ''), detail: String(r[9] || '')
  })).filter((c) => c.date);
  adapterVersion = Number(raw.adapter || 0);
  return { ...raw, adapter: adapterVersion, txns, members, closings, groups: Array.isArray(raw.groups) ? raw.groups : [], keys: ((raw.props || {}).keys || []).filter((k) => k && k.id),
    hooks: ((raw.props || {}).hooks || []).filter((h) => h && h.id),
    scriptLock: ((raw.props || {}).lock || [])[0] || null,
    googleAuth: ((raw.props || {}).google || [])[0] || null,
    epoch: Number((((raw.props || {}).epoch || [])[0] || {}).at) || 0,
    features: new Map(((raw.props || {}).features || []).filter((f) => f && f.key).map((f) => [f.key, f.enabled !== false])) };
}

/* ---------- ผู้ใช้ PIN และการเข้าสู่ระบบ ---------- */

const encoder = new TextEncoder();
const base64 = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes)));
const base64url = (bytes) => base64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromBase64url = (text) => Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
const hmacKey = (secret) => crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);

// PIN เก็บเป็นแฮชช้าแบบมีเกลือเฉพาะคน (PBKDF2) ไม่ต้องตั้งค่าอะไรเพิ่ม รุ่นเดิม (HMAC 100 รอบ) ยังตรวจได้
// และถูกเปลี่ยนเป็นรุ่นใหม่เองตอนที่เจ้าของใส่ PIN ถูก โดยไม่ต้องให้ใครตั้ง PIN ใหม่
const PBKDF2_ROUNDS = 20000;

async function hashPin(pin, salt, version = 2) {
  if (version === 1) {
    const key = await hmacKey(salt);
    let out = salt + pin;
    for (let i = 0; i < 100; i++) out = base64(await crypto.subtle.sign('HMAC', key, encoder.encode(out)));
    return out;
  }
  const key = await crypto.subtle.importKey('raw', encoder.encode(pin), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: encoder.encode(salt), iterations: PBKDF2_ROUNDS }, key, 256);
  return 'v2:' + base64(bits);
}

const pinMatches = async (pin, user) => (await hashPin(pin, user.salt, String(user.hash).startsWith('v2:') ? 2 : 1)) === user.hash;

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
    name: user.name, salt: user.salt, id: crypto.randomUUID(), iat: Date.now(), expires: Date.now() + SESSION_SECONDS * 1000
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
  // ชื่อที่ไม่มีอยู่ก็ใช้เวลาตรวจเท่ากัน คนนอกจึงจับเวลาเดาไม่ได้ว่าชื่อไหนมีอยู่จริง
  const correct = user ? await pinMatches(String(data.pin), user) : (await hashPin(String(data.pin), 'no-such-user'), false);
  checkAttempt(db, correct);
  if (!featureOn(db, 'memberLogin') && ![...permsOf(user, db)].some((p) => !isSelf(p))) fail(MEMBER_LOGIN_OFF);
  // PIN รุ่นเดิม เปลี่ยนเป็นรุ่นใหม่ตอนนี้ (ใช้ salt เดิม เซสชันของคนนี้จึงไม่หลุด)
  const upgraded = String(user.hash).startsWith('v2:') ? user : { ...user, hash: await hashPin(String(data.pin), user.salt, 2) };
  // บันทึกเวลาเข้าใช้ล่าสุด (เมื่อเปิดฟีเจอร์การเข้าใช้งาน) รวมในคำสั่งเดียวกับการอัปเกรด PIN
  const stamped = featureOn(db, 'sessions') ? { ...upgraded, lastLogin: Date.now() } : upgraded;
  const upgrade = stamped === user ? [] : [userOp(stamped)];
  await store(env, { op: 'commit', ops: finishOps([{ op: 'cacheDel', key: `fail:${name}|${ip}` }, { op: 'cacheDel', key: 'fail:' + name }, ...upgrade, auditOp(user, 'เข้าสู่ระบบ', upgrade.length ? 'ปรับการเก็บ PIN ให้แข็งแรงขึ้น' : '')], entry) });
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
  return users.map((u) => ({ name: u.name, role: u.role, lastLogin: Number(u.lastLogin) || 0, memberId: u.memberId || '', groupId: u.groupId || '', perms: u.role === 'admin' ? [] : ownPerms(u) }));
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
  if (!await pinMatches(String(data.current), user)) fail('PIN เดิมไม่ถูกต้อง');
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

// แถวปิดยอดเก่าที่ไม่มีช่องกล่องเงิน (ก่อนแยกกล่อง) ถือว่าปิดทั้งสองกล่อง
function closedToday(db, box) {
  const today = now().date;
  return db.closings.find((c) => c.date === today && c.closed && (c.box === box || c.box === '')) || null;
}

const cashIn = (txns, box) => sum(txns.filter((t) => t.box === box), 'cash');
const checkBox = (box) => (Object.hasOwn(BOXES, box) ? box : fail('กรุณาเลือกกล่องเงิน'));

function requireOpenDay(db, box = 'shop') {
  if (closedToday(db, box)) fail(`วันนี้ปิดยอด${BOXES[box]}แล้ว ให้ผู้ดูแลระบบเปิดวันอีกครั้งก่อน`);
}

/* ---------- คำสั่งจากหน้าเว็บ ---------- */

function publicTxn(t) {
  return {
    uid: t.uid, no: t.no, date: t.date, time: t.time, label: t.label, memberId: t.memberId, name: t.name, amount: t.amount,
    note: t.note, by: t.by, cash: t.cash, box: t.box, voids: t.voids, voidedBy: t.voidedBy, payment: t.payment || '', base: t.base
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
      ? { id: m.id, name: m.name, room: m.room, savings: sum(own, 'savings'), shares: sum(own, 'shares'), purchases: sum(own, 'sale') }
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
    m.purchases += t.sale; // ยอดซื้อสินค้าจากร้าน (หักรายการที่ยกเลิกแล้ว รวมที่จ่ายด้วยการโอน)
  }
  const seesMembers = perms.has('members.view') || ['deposit', 'withdraw', 'buyShare', 'refundShare'].some((k) => perms.has('txn.' + k));
  const seesClosings = perms.has('closings.view');
  const closedOf = (box) => { const c = closedToday(db, box); return c && (seesClosings ? { ...c, box } : { date: c.date, closed: true, box }); };
  return {
    user: identity(user, perms), today,
    cash: perms.has('cash.view') ? { shop: cashIn(db.txns, 'shop'), shares: cashIn(db.txns, 'shares') } : null,
    members: seesMembers ? db.members.map(publicMember) : [],
    todayTxns: perms.has('txn.viewToday') ? db.txns.filter((t) => t.date === today).map(publicTxn).reverse() : [],
    // คนที่ไม่เห็นยอดเงินสด จะรู้แค่ว่าวันนี้ปิดยอดแล้วหรือยัง ไม่เห็นตัวเลข
    closed: { shop: closedOf('shop'), shares: closedOf('shares') },
    closings: seesClosings ? [...db.closings].reverse().slice(0, 15) : [],
    refunds: perms.has('txn.refundShare') || perms.has('refund.approve') ? visibleRefunds(db, user, perms) : [],
    requisitions: perms.has('requisition.request') || perms.has('requisition.approve') ? visibleRequisitions(db, user, perms) : [],
    features: Object.fromEntries(FEATURES.map((f) => [f.key, featureOn(db, f.key)]))
  };
}

function nextNo(txns, date) {
  const prefix = `${Number(date.slice(0, 4)) + 543}-`;
  const max = txns.reduce((n, t) => (t.no.startsWith(prefix) ? Math.max(n, Number(t.no.slice(prefix.length)) || 0) : n), 0);
  return prefix + String(max + 1).padStart(4, '0');
}

function checkBalances(txns, memberId, change, box = 'shop') {
  if (cashIn(txns, box) + change.cash < 0) fail(`${BOXES[box]}ในระบบไม่พอ มีอยู่ ` + baht(cashIn(txns, box)));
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
    t.cash / 100, t.savings / 100, t.shares / 100, t.voids, requestId, ...(hasLog(db) ? [t.uid, ...(adapterVersion >= 4 ? [t.payment || ''] : [])] : [])]] });
  t.base = t.base || t.label;
  deriveSale(t);
  const own = [...db.txns, t].filter((x) => t.memberId && x.memberId === t.memberId);
  return { ...publicTxn(t), savingsAfter: sum(own, 'savings'), sharesAfter: sum(own, 'shares') };
}

function findMember(db, id) {
  return db.members.find((m) => m.id === String(id)) || fail('กรุณาเลือกสมาชิก');
}

function addTxn(data, ctx) {
  const { db, user, requestId } = ctx;
  const type = Object.hasOwn(TYPES, data.type) ? TYPES[data.type] : null;
  if (!type || type.internal) fail('กรุณาเลือกประเภทรายการ');
  if (type.approval) fail('การคืนหุ้นต้องขออนุมัติ ให้กด "ขอคืนหุ้น" แล้วให้อีกคนอนุมัติ');
  if (type.feature) needFeature(ctx.db, type.feature);
  const same = db.txns.find((t) => t.requestId === requestId);
  if (same) return publicTxn(same);
  const box = type.box || 'shop';
  requireOpenDay(db, box);
  const amount = parseAmount(data.amount);
  const note = text(data.note, 100);
  if (type.note) required(note, 'กรุณาเขียนว่าเป็นค่าอะไร');
  const member = type.member ? findMember(db, data.memberId) : null;
  if (member && !member.active) fail('สมาชิกคนนี้ปิดบัญชีแล้ว');
  const t = {
    label: type.label, memberId: member ? member.id : '', name: member ? member.name : '', amount, note,
    cash: type.cash * amount, savings: type.savings * amount, shares: type.shares * amount, voids: '', voidedBy: '', box
  };
  checkBalances(db.txns, t.memberId, t, box);
  return writeTxn(t, ctx);
}

/** ไม่ลบแถวเดิม แต่ลงรายการกลับยอด เพื่อให้ตรวจย้อนหลังได้ */
async function voidTxn(data, ctx) {
  const { db, user, ops, events } = ctx;
  const reason = required(text(data.reason, 100), 'กรุณาเขียนเหตุผลที่ยกเลิก');
  const old = db.txns.find((t) => t.no === String(data.no));
  if (!old) fail('ไม่พบรายการนี้');
  requireOpenDay(db, old.box);
  if (old.voids) fail('รายการนี้เป็นรายการยกเลิกอยู่แล้ว');
  if (old.voidedBy) fail('รายการนี้ถูกยกเลิกไปแล้ว');
  const t = {
    label: VOID_LABEL, memberId: old.memberId, name: old.name, amount: old.amount, note: reason,
    cash: -old.cash, savings: -old.savings, shares: -old.shares, voids: old.no, voidedBy: '', box: old.box, payment: old.payment, base: old.base
  };
  checkBalances(db.txns, t.memberId, t, old.box);
  const out = writeTxn(t, ctx);
  // ยกเลิกการขาย ต้องคืนสินค้าเข้าสต็อกด้วย โดยเพิ่มรายการกลับยอด ไม่แก้รายการขายเดิม
  if (old.label === TYPES.sale.label && old.uid && adapterVersion >= 4) {
    const sold = await store(ctx.env, { op: 'query', sheet: 'stock', where: [['อ้างอิง', '=', old.uid]], limit: 1000 });
    for (const { cells } of sold.rows) {
      ops.push({ op: 'append', sheet: 'stock', rows: [[crypto.randomUUID(), t.date, t.time, String(cells[3]), 'ยกเลิกขาย', -Number(cells[5]), cells[6], 'void:' + old.uid, user.name, reason]] });
    }
  }
  if (old.label === TYPES.sale.label && old.uid) emit(events, 'sales.void', { voids: [{ externalId: old.uid, reason }] });
  ops.push(auditOp(user, 'ยกเลิกรายการ', old.no + ' / ' + reason));
  return out;
}

// ชนิดธนบัตรและเหรียญที่นับได้ (หน่วยบาท) ใช้ตอนเปิดฟีเจอร์นับตามชนิด
const DENOMS = ['1000', '500', '100', '50', '20', '10', '5', '2', '1', '0.5', '0.25'];

/** จำนวนแบงก์และเหรียญแต่ละชนิด รวมเป็นยอดนับได้ ต้องตรงกับยอดที่กรอก ไม่ตรงถือว่านับหรือกรอกผิด */
function countedDetail(data, counted, db) {
  if (data.denoms === undefined || data.denoms === null) return '';
  needFeature(db, 'denominations');
  const given = data.denoms && typeof data.denoms === 'object' ? data.denoms : fail('ข้อมูลการนับไม่ถูกต้อง');
  let total = 0;
  const parts = [];
  for (const key of Object.keys(given)) if (!DENOMS.includes(key)) fail('ไม่รู้จักชนิดเงิน ' + key);
  for (const key of DENOMS.filter((k) => Object.hasOwn(given, k))) { // เรียงจากชนิดใหญ่ไปเล็กเสมอ
    const n = Number(given[key]);
    if (!Number.isInteger(n) || n < 0 || n > 100000) fail(`จำนวน ${key} ไม่ถูกต้อง`);
    if (!n) continue;
    total += Math.round(Number(key) * 100) * n;
    parts.push(`${key}×${n}`);
  }
  if (total !== counted) fail(`ยอดรวมของแบงก์และเหรียญ ${baht(total)} ไม่ตรงกับจำนวนที่นับ ${baht(counted)}`);
  return parts.join(', ');
}

function closeDay(data, { db, user, ops }) {
  const box = checkBox(data.box);
  requireOpenDay(db, box);
  const counted = parseAmount(data.counted, true);
  const detail = countedDetail(data, counted, db);
  const expected = cashIn(db.txns, box);
  const diff = counted - expected;
  const note = text(data.note, 100);
  if (diff !== 0) required(note, 'เงินไม่ตรง ' + baht(Math.abs(diff)) + ' กรุณานับอีกครั้ง หรือเขียนสาเหตุ');
  const at = now();
  ops.push(
    { op: 'append', sheet: 'closings', rows: [[at.date, at.time, expected / 100, counted / 100, diff / 100, note, user.name, 'ปิดแล้ว', box, ...(adapterVersion >= 4 ? [detail] : [])]] },
    auditOp(user, 'ปิดยอด' + BOXES[box], 'ผลต่าง ' + (diff < 0 ? '-' : '') + baht(Math.abs(diff))));
  return { date: at.date, time: at.time, expected, counted, diff, note, by: user.name, closed: true, box, detail };
}

function reopenDay(data, { db, user, ops }) {
  const box = checkBox(data.box);
  const c = closedToday(db, box);
  if (!c) fail(`วันนี้ยังไม่ได้ปิดยอด${BOXES[box]}`);
  ops.push({ op: 'set', sheet: 'closings', row: c.row, col: 8, values: ['เปิดใหม่'] }, auditOp(user, 'เปิดวันอีกครั้ง', `${BOXES[box]} ${c.date}`));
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

/* ---------- ส่งออกข้อมูล (CSV) ---------- */

const csvCell = (value) => {
  let s = String(value ?? '');
  if (/^[=+@]/.test(s) || /^-(?!\d)/.test(s)) s = "'" + s; // กันสูตรในโปรแกรมตารางที่ถูกฝังมาในชื่อหรือหมายเหตุ
  return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
};
const toCsv = (head, rows) => '﻿' + [head, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
const EXPORT_TABLES = ['members', 'txns', 'closings'];

function exportData(data, { db }) {
  const table = String(data.table);
  if (!EXPORT_TABLES.includes(table)) fail('กรุณาเลือกข้อมูลที่จะส่งออก');
  const today = now().date;
  let head, rows;
  if (table === 'members') {
    head = ['รหัส', 'ชื่อ', 'ชั้น', 'สถานะ', 'เงินฝาก', 'หุ้น', 'ยอดซื้อสินค้า'];
    rows = db.members.map((m) => {
      const own = db.txns.filter((t) => t.memberId === m.id);
      return [m.id, m.name, m.room, m.active ? 'ใช้งาน' : 'ปิด', sum(own, 'savings') / 100, sum(own, 'shares') / 100, sum(own, 'sale') / 100];
    });
  } else if (table === 'txns') {
    head = ['เลขที่', 'วันที่', 'เวลา', 'ประเภท', 'รหัสสมาชิก', 'ชื่อ', 'จำนวนเงิน', 'หมายเหตุ', 'ผู้บันทึก', 'ผลต่อเงินสด', 'ผลต่อเงินฝาก', 'ผลต่อหุ้น', 'ยกเลิกเลขที่', 'ช่องทางชำระ', 'รหัสรายการ (UUID)'];
    rows = db.txns.map((t) => [t.no, t.date, t.time, t.label, t.memberId, t.name, t.amount / 100, t.note, t.by, t.cash / 100, t.savings / 100, t.shares / 100, t.voids, t.payment, t.uid]);
  } else {
    head = ['วันที่', 'เวลา', 'ยอดตามระบบ', 'นับได้จริง', 'ผลต่าง', 'หมายเหตุ', 'ผู้ปิดยอด', 'สถานะ', 'กล่องเงิน', 'รายละเอียดการนับ'];
    rows = db.closings.map((c) => [c.date, c.time, c.expected / 100, c.counted / 100, c.diff / 100, c.note, c.by, c.closed ? 'ปิดแล้ว' : 'เปิดใหม่', BOXES[c.box] || '', c.detail]);
  }
  return { filename: `wrbl-${table}-${today}.csv`, csv: toCsv(head, rows), rows: rows.length };
}

/* ---------- ใบสรุปบัญชีสมาชิก ---------- */

function memberStatement(data, { db }) {
  const m = findMember(db, data.id);
  const day = (v) => (v === undefined || v === '' ? '' : /^\d{4}-\d{2}-\d{2}$/.test(String(v)) ? String(v) : fail('วันที่ไม่ถูกต้อง'));
  const from = day(data.from), to = day(data.to);
  let savings = 0, shares = 0;
  const opening = { savings: 0, shares: 0 };
  const rows = [];
  for (const t of db.txns.filter((x) => x.memberId === m.id)) {
    if (from && t.date < from) { savings += t.savings; shares += t.shares; opening.savings = savings; opening.shares = shares; continue; }
    if (to && t.date > to) continue;
    savings += t.savings; shares += t.shares;
    rows.push({ date: t.date, time: t.time, no: t.no, label: t.label, amount: t.amount, savings: t.savings, shares: t.shares, sale: t.sale, balanceSavings: savings, balanceShares: shares, note: t.note, cancelled: Boolean(t.voidedBy), voids: t.voids });
  }
  return {
    member: { id: m.id, name: m.name, room: m.room, active: m.active }, from, to, issued: now().date, opening, closing: { savings, shares },
    purchases: rows.reduce((n, r) => n + r.sale, 0), rows
  };
}

/* ---------- เครื่องมือปลายปี ---------- */

/** แยกบรรทัดแบบ "ชื่อ, ชั้น" (คั่นด้วยจุลภาคหรือแท็บ รองรับเครื่องหมายคำพูดแบบ CSV) ข้ามบรรทัดหัวตาราง */
function parseMemberLines(csv) {
  const lines = String(csv || '').replace(/^﻿/, '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length && /^(ชื่อ|name)\s*[,\t]/i.test(lines[0])) lines.shift();
  return lines.map((line) => {
    const cells = [];
    let cur = '', quoted = false;
    for (const ch of line) {
      if (ch === '"') quoted = !quoted;
      else if ((ch === ',' || ch === '\t') && !quoted) { cells.push(cur); cur = ''; } else cur += ch;
    }
    cells.push(cur);
    return { name: cells[0], room: cells[1] || '' };
  });
}

function importMembers(data, ctx) {
  const members = parseMemberLines(data.csv);
  if (!members.length) fail('ไม่พบรายชื่อ ใส่หนึ่งคนต่อบรรทัด เป็น ชื่อ, ชั้น');
  return addMembers({ members }, ctx);
}

function promoteRooms(data, { db, user, ops }) {
  const pairs = Array.isArray(data.moves) ? data.moves : [];
  const map = new Map();
  for (const p of pairs) {
    const from = text(p && p.from, 20), to = text(p && p.to, 20);
    if (!from || !to || from === to) continue;
    if (map.has(from)) fail(`ชั้น "${from}" ถูกระบุซ้ำ`);
    map.set(from, to);
  }
  if (!map.size) fail('ไม่มีชั้นที่ต้องเลื่อน');
  // เลื่อนพร้อมกันทั้งหมดจากชั้นเดิมของแต่ละคน จึงสลับหรือเลื่อนต่อกันเป็นลำดับได้ เช่น ป.5 เป็น ป.6 และ ป.6 เป็น ม.1
  let moved = 0;
  for (const m of db.members.filter((x) => x.active && map.has(x.room))) {
    ops.push({ op: 'set', sheet: 'members', row: m.row, col: 3, values: [map.get(m.room)] });
    moved++;
  }
  if (!moved) fail('ไม่พบสมาชิกในชั้นที่เลือก');
  ops.push(auditOp(user, 'เลื่อนชั้นสมาชิก', `${moved} คน: ${[...map].map(([a, b]) => `${a}>${b}`).join(', ')}`));
  return { moved };
}

/** ปิดบัญชีสมาชิกทั้งห้อง เฉพาะคนที่เงินฝากและหุ้นเป็นศูนย์ คนที่ยังมียอดไม่ถูกปิดและรายงานกลับ */
function closeGraduates(data, { db, user, ops }) {
  const room = required(text(data.room, 20), 'กรุณาเลือกชั้น');
  const inRoom = db.members.filter((m) => m.active && m.room === room);
  if (!inRoom.length) fail('ไม่พบสมาชิกที่ใช้งานอยู่ในชั้นนี้');
  const closed = [], skipped = [];
  for (const m of inRoom) {
    const own = db.txns.filter((t) => t.memberId === m.id);
    const savings = sum(own, 'savings'), shares = sum(own, 'shares');
    if (savings || shares) skipped.push({ id: m.id, name: m.name, savings, shares });
    else { ops.push({ op: 'set', sheet: 'members', row: m.row, col: 4, values: ['ปิด'] }); closed.push(m.id); }
  }
  if (!closed.length) fail('ไม่มีใครปิดบัญชีได้ ทุกคนยังมีเงินฝากหรือหุ้น');
  ops.push(auditOp(user, 'ปิดบัญชีสมาชิกที่จบ', `${room}: ปิด ${closed.length} คน ข้าม ${skipped.length} คน`));
  return { closed: closed.length, skipped };
}

function memberHistory(data, { db, perms }) {
  const { id } = findMember(db, data.id);
  const list = db.txns.filter((t) => t.memberId === id).map(publicTxn).reverse().slice(0, 100);
  return perms.has('members.history') ? list : list.map(({ by, ...t }) => t);
}

/** ยอดขายของรายการ (ติดลบสำหรับรายการยกเลิกการขาย) และส่วนที่จ่ายด้วยการโอน: ใช้คิดยอดขาย ไม่ใช้นับเงินสดในลิ้นชัก */
function deriveSale(t) {
  t.sale = t.base === TYPES.sale.label ? (t.voids ? -t.amount : t.amount) : 0;
  t.transfer = t.payment === TRANSFER_LABEL ? t.sale : 0;
}

/** สรุปยอดขายวันนี้สำหรับปิดกะ: จำนวนบิล ยอดรวม แยกเงินสดกับโอน (เงินในลิ้นชักตามระบบเห็นเฉพาะผู้มีสิทธิ์ดูเงินสด) */
function shiftToday(db, seesCash) {
  const today = now().date;
  const rows = db.txns.filter((t) => t.date === today);
  const total = sum(rows, 'sale'), transfer = sum(rows, 'transfer');
  return {
    date: today, bills: rows.filter((t) => t.label === TYPES.sale.label && !t.voidedBy).length, total, cash: total - transfer, transfer,
    drawer: seesCash ? cashIn(db.txns, 'shop') : null, closed: Boolean(closedToday(db, 'shop'))
  };
}

/* ---------- เคลียร์เงินเบิก ---------- */

/** หลังเบิกไปใช้: อีกคนหนึ่งบันทึกยอดใช้จริงและใบเสร็จ ส่วนที่เหลือคืนเข้ากล่องเงินร้านค้าเป็นรายการ "คืนเงินเบิก" */
function clearRequisition(data, ctx) {
  const { db, user, ops } = ctx;
  const r = requisitionsOf(db).find((x) => x.id === String(data.id)) || fail('ไม่พบคำขอนี้');
  if (r.status !== REFUND_END['อนุมัติ']) fail('เคลียร์ได้เฉพาะคำขอที่อนุมัติและจ่ายเงินแล้ว');
  if (r.cleared) fail('คำขอนี้เคลียร์แล้ว');
  if (r.requestedBy === user.name) fail('ผู้เคลียร์ต้องไม่ใช่คนเดียวกับผู้ขอ กรุณาให้อีกคนทำ');
  const spent = parseAmount(data.spent, true);
  if (spent > r.amount) fail(`ใช้จริงมากกว่าที่เบิก (${baht(r.amount)}) ถ้าต้องใช้เพิ่ม ให้ขอเบิกเพิ่มเป็นคำขอใหม่`);
  const note = required(text(data.note, 100), 'กรุณาเขียนรายการที่ซื้อหรือเลขที่ใบเสร็จ');
  const returned = r.amount - spent;
  let out = {}, uid = '';
  if (returned > 0) {
    requireOpenDay(db, 'shop');
    const t = {
      label: TYPES.requisitionReturn.label, memberId: '', name: '', amount: returned, note: text(`${r.purpose} / คืนเงินทอน ผู้ขอ ${r.requestedBy} รับโดย ${user.name}`, 100),
      cash: returned, savings: 0, shares: 0, voids: '', voidedBy: '', box: 'shop'
    };
    out = writeTxn(t, ctx);
    uid = t.uid;
  }
  ops.push(requisitionRow(r.id, 'เคลียร์เงิน', r.amount, user.name, r.purpose, note, uid, spent / 100, returned / 100),
    auditOp(user, 'เคลียร์เงินเบิก', `${r.purpose}: เบิก ${baht(r.amount)} ใช้จริง ${baht(spent)} คืน ${baht(returned)} / ${note}`));
  return { ...out, request: { id: r.id, spent, returned } };
}

/* ---------- ต้นทุนและกำไรโดยประมาณ ---------- */

function setCost(data, { db, user, ops }) {
  const p = productsOf(db).find((x) => x.sku === String(data.sku)) || fail('ไม่พบสินค้านี้');
  const cost = data.cost === '' || data.cost === undefined ? 0 : parseAmount(data.cost, true);
  ops.push({ op: 'update', sheet: 'products', where: [['รหัสสินค้า', '=', p.sku]], values: { 'ต้นทุนต่อหน่วย': bahtNumber(cost), 'แก้ไขล่าสุด': now().date } },
    auditOp(user, 'ตั้งต้นทุนสินค้า', `${p.sku}: ${baht(p.cost)} > ${baht(cost)}`));
  return { sku: p.sku, cost };
}

/** กำไรโดยประมาณของเดือน = (ราคาขายปัจจุบัน - ต้นทุนปัจจุบัน) x จำนวนที่ขายสุทธิ เฉพาะสินค้าที่ตั้งต้นทุนไว้ ไม่หักส่วนลด และไม่ใช่กำไรตามบัญชี */
function profitEstimate(products, netMoves) {
  const sold = (sku) => Math.max(0, -(Number(netMoves[sku]) || 0));
  let estimated = 0, withCost = 0, withoutCost = 0;
  for (const p of products) {
    const n = sold(p.sku);
    if (!n) continue;
    if (p.cost > 0) { estimated += (p.price - p.cost) * n; withCost++; } else withoutCost++;
  }
  return { estimated: Math.round(estimated), withCost, withoutCost };
}

/* ---------- รายการสินค้าที่ต้องสั่งซื้อ ---------- */

async function reorderList(data, { db, env }) {
  needShop();
  const levels = await stockLevels(env, null);
  const showCost = featureOn(db, 'profit');
  const items = productsOf(db).filter((p) => p.active && p.reorder > 0 && (levels[p.sku] || 0) <= p.reorder).map((p) => {
    const stock = levels[p.sku] || 0;
    // แนะนำให้ซื้อจนมีสองเท่าของจุดสั่งซื้อ อย่างน้อยหนึ่งหน่วย
    const suggest = Math.max(p.reorder * 2 - stock, 1);
    return { sku: p.sku, name: p.name, unit: p.unit, stock, reorder: p.reorder, suggest, ...(showCost && p.cost > 0 ? { cost: p.cost, total: p.cost * suggest } : {}) };
  }).sort((a, b) => a.stock - b.stock || a.name.localeCompare(b.name));
  return { issued: now().date, items, estimate: showCost ? items.reduce((n, i) => n + (i.total || 0), 0) : null, withoutCost: showCost ? items.filter((i) => !i.cost).length : 0 };
}

/* ---------- สรุปประจำวัน ---------- */

function dayReport(data, { db }) {
  const today = now().date;
  const date = data.date === undefined || data.date === '' ? today : /^\d{4}-\d{2}-\d{2}$/.test(String(data.date)) ? String(data.date) : fail('วันที่ไม่ถูกต้อง');
  if (date > today) fail('เลือกวันที่หลังวันนี้ไม่ได้');
  const rows = db.txns.filter((t) => t.date === date);
  const by = (label, field) => sum(rows.filter((t) => t.base === label), field);
  const sellers = new Map();
  for (const t of rows) {
    if (t.base !== TYPES.sale.label) continue;
    const s = sellers.get(t.by) || { name: t.by, bills: 0, total: 0 };
    if (t.label === TYPES.sale.label && !t.voidedBy) s.bills++;
    s.total += t.sale;
    sellers.set(t.by, s);
  }
  const total = sum(rows, 'sale'), transfer = sum(rows, 'transfer');
  const upTo = db.txns.filter((t) => t.date <= date);
  return {
    date, issued: today, entries: rows.length,
    sales: { bills: rows.filter((t) => t.label === TYPES.sale.label && !t.voidedBy).length, cancelled: rows.filter((t) => t.voids && t.base === TYPES.sale.label).length, total, cash: total - transfer, transfer },
    sellers: [...sellers.values()].filter((s) => s.bills || s.total).sort((a, b) => b.total - a.total),
    income: by(TYPES.income.label, 'cash'), expense: -by(TYPES.expense.label, 'cash'),
    requisition: -by(TYPES.requisition.label, 'cash'), requisitionReturned: by(TYPES.requisitionReturn.label, 'cash'),
    savings: featureOn(db, 'savings') ? { deposit: by(TYPES.deposit.label, 'savings'), withdraw: -by(TYPES.withdraw.label, 'savings') } : null,
    shares: featureOn(db, 'shares') ? { bought: by(TYPES.buyShare.label, 'shares'), refunded: -by(TYPES.refundShare.label, 'shares') } : null,
    boxes: Object.fromEntries(Object.keys(BOXES).map((b) => [b, { label: BOXES[b], endOfDay: cashIn(upTo, b) }])),
    closings: db.closings.filter((c) => c.date === date && c.closed).map((c) => ({ box: c.box, label: BOXES[c.box] || '', time: c.time, expected: c.expected, counted: c.counted, diff: c.diff, by: c.by, note: c.note, detail: c.detail }))
  };
}

/* ---------- ออกจากระบบทุกเครื่อง และเวลาเข้าใช้ล่าสุด ---------- */

function signOutEveryone(data, { user, ops }) {
  adminOnly(user);
  ops.push({ op: 'setProp', key: 'sessionEpoch', value: JSON.stringify({ at: Date.now(), by: user.name }) }, auditOp(user, 'บังคับทุกคนออกจากระบบ', ''));
  return { signedOut: 'everyone' };
}

function signOutUser(data, { db, user, ops }) {
  adminOnly(user);
  const target = db.users.find((u) => u.name === String(data.name)) || fail('ไม่พบผู้ใช้นี้');
  ops.push(userOp({ ...target, signedOutAt: Date.now() }), auditOp(user, 'บังคับออกจากระบบ', target.name));
  return { signedOut: target.name };
}

/* ---------- กราฟรายรับรายจ่าย ---------- */

const CHART_RANGES = ['today', 'week', '7', '30', 'month', 'year', 'all'];
const addDays = (date, n) => new Date(Date.parse(date + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);

function chartStart(range, today) {
  if (range === 'today') return today;
  if (range === 'week') return addDays(today, -((new Date(today + 'T00:00:00Z').getUTCDay() + 6) % 7)); // เริ่มสัปดาห์วันจันทร์
  if (range === '7') return addDays(today, -6);
  if (range === '30') return addDays(today, -29);
  if (range === 'month') return today.slice(0, 8) + '01';
  if (range === 'year') return today.slice(0, 5) + '01-01';
  return '';
}

/**
 * รายรับ = ขายสินค้า (รวมที่โอน) + รายรับอื่น  รายจ่าย = รายจ่าย (ซื้อสินค้าเข้ากับอื่น ๆ)
 * ฝาก ถอน หุ้น เงินตั้งต้น ไม่ใช่รายรับรายจ่ายของสหกรณ์ จึงไม่นับ รายการยกเลิกหักออกจากรายการเดิม
 */
function chartData(data, { db }) {
  const range = CHART_RANGES.includes(String(data.range)) ? String(data.range) : '30';
  const today = now().date, from = chartStart(range, today);
  const byNo = new Map(db.txns.map((t) => [t.no, t]));
  const income = new Map(), expense = new Map(), cats = new Map();
  const monthly = range === 'year' || range === 'all';
  const key = (date) => (monthly ? date.slice(0, 7) : date);
  const bump = (map, k, v) => map.set(k, (map.get(k) || 0) + v);
  for (const t of db.txns) {
    if (from && t.date < from) continue;
    const origin = t.voids && byNo.has(t.voids) ? byNo.get(t.voids) : t;
    let inc = 0, exp = 0, cat = '';
    if (t.base === TYPES.sale.label) { inc = t.sale; cat = TYPES.sale.label; }
    else if (t.base === TYPES.income.label) { inc = t.cash; cat = TYPES.income.label; }
    else if (t.base === TYPES.expense.label) { exp = -t.cash; cat = String(origin.note || '').startsWith('ซื้อสินค้า') ? 'ซื้อสินค้าเข้า' : 'รายจ่ายอื่น'; }
    else if (t.base === TYPES.requisition.label || t.base === TYPES.requisitionReturn.label) { exp = -t.cash; cat = TYPES.requisition.label; }
    else continue;
    bump(income, key(t.date), inc);
    bump(expense, key(t.date), exp);
    const c = cats.get(cat) || { label: cat, income: 0, expense: 0 };
    c.income += inc; c.expense += exp; cats.set(cat, c);
  }
  // วันที่ไม่มีรายการให้มีจุดศูนย์ เส้นกราฟจึงต่อเนื่องตามวัน (ช่วงรายเดือนแสดงเฉพาะเดือนที่มีรายการ)
  let keys;
  if (monthly) keys = [...new Set([...income.keys()])].sort();
  else { keys = []; for (let d = from; d <= today; d = addDays(d, 1)) keys.push(d); }
  const points = keys.map((k) => ({ label: k, income: income.get(k) || 0, expense: expense.get(k) || 0 }));
  const totalIncome = points.reduce((n, p) => n + p.income, 0), totalExpense = points.reduce((n, p) => n + p.expense, 0);
  return {
    range, from, to: today, points, categories: [...cats.values()],
    totals: { income: totalIncome, expense: totalExpense, net: totalIncome - totalExpense, margin: totalIncome > 0 ? Math.round(((totalIncome - totalExpense) / totalIncome) * 1000) / 10 : null },
    recent: db.txns.filter((t) => !t.voids).slice(-5).reverse().map((t) => { const { by, ...rest } = publicTxn(t); return rest; })
  };
}

/** สัดส่วนหุ้นของสมาชิกแต่ละคน (เฉพาะผู้ที่ดูรายชื่อสมาชิกได้ เพราะมีชื่อ) */
function shareHolders(db, perms) {
  if (!featureOn(db, 'shareChart') || !featureOn(db, 'shares') || !perms.has('members.view')) return null;
  const per = new Map();
  for (const t of db.txns) if (t.memberId) per.set(t.memberId, (per.get(t.memberId) || 0) + t.shares);
  const list = db.members.map((m) => ({ id: m.id, name: m.name, room: m.room, shares: per.get(m.id) || 0 })).filter((h) => h.shares > 0).sort((a, b) => b.shares - a.shares);
  const total = list.reduce((n, h) => n + h.shares, 0);
  return { total, members: list.map((h) => ({ ...h, percent: total ? Math.round((h.shares / total) * 1000) / 10 : 0 })) };
}

async function report(data, { db, env, perms }) {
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
    boxes: Object.fromEntries(Object.keys(BOXES).map((b) => [b, { label: BOXES[b], before: cashIn(before, b), after: cashIn(upTo, b) }])),
    transfer: sum(inMonth, 'transfer'),
    net: cashOf.income + cashOf.expense + cashOf.requisition + cashOf.requisitionReturn + sum(inMonth, 'sale'), savings: sum(upTo, 'savings'), shares: sum(upTo, 'shares'),
    holders: shareHolders(db, perms),
    count: inMonth.length,
    closings: db.closings.filter((c) => c.date.slice(0, 7) === month && c.closed),
    shop: await shopReport(db, env, month, inMonth)
  };
}


/* ---------- คำขอคืนหุ้น (ต้องมีอีกคนอนุมัติ) ---------- */

const NEEDS = { refunds: { sheet: 'refunds', limit: 1000 }, requisitions: { sheet: 'requisitions', limit: 1000 }, products: { sheet: 'products', limit: 1000 } };
const REFUND_PENDING = 'รออนุมัติ';
const REFUND_END = { 'อนุมัติ': 'อนุมัติแล้ว', 'ไม่อนุมัติ': 'ไม่อนุมัติ', 'ยกเลิกคำขอ': 'ยกเลิกแล้ว' };

/** สถานะของคำขอ = เหตุการณ์ล่าสุดของคำขอนั้น แผ่นนี้เพิ่มแถวได้อย่างเดียว จึงย้อนดูได้ทุกขั้น */
function refundsOf(db) {
  const rows = ((db.extra || {}).refunds || { rows: [] }).rows;
  const byId = new Map();
  for (const { cells: c } of rows) {
    const id = String(c[0]), event = String(c[1]);
    if (event === 'ขอคืนหุ้น') {
      byId.set(id, { id, memberId: String(c[4]), name: String(c[5]), amount: satang(c[6]), requestedBy: String(c[7]), note: String(c[8]), date: String(c[2]), time: String(c[3]),
        status: REFUND_PENDING, decidedBy: '', decisionNote: '', txnUid: '' });
    } else if (byId.has(id) && REFUND_END[event]) {
      Object.assign(byId.get(id), { status: REFUND_END[event], decidedBy: String(c[7]), decisionNote: String(c[8]), txnUid: String(c[9] || '') });
    }
  }
  return [...byId.values()];
}

/** ผู้อนุมัติเห็นทุกคำขอ คนอื่นเห็นเฉพาะที่ตัวเองขอ รายการรออนุมัติขึ้นก่อน */
function visibleRefunds(db, user, perms) {
  const list = refundsOf(db).filter((r) => perms.has('refund.approve') || r.requestedBy === user.name);
  const pending = list.filter((r) => r.status === REFUND_PENDING);
  return [...pending, ...list.filter((r) => r.status !== REFUND_PENDING).reverse().slice(0, 30)];
}

function refundRow(id, event, member, amount, by, note, txnUid) {
  const at = now();
  return { op: 'append', sheet: 'refunds', rows: [[id, event, at.date, at.time, member.id, member.name, amount / 100, by, note, txnUid]] };
}

function requestRefund(data, { db, user, ops, events }) {
  const member = findMember(db, data.memberId);
  if (!member.active) fail('สมาชิกคนนี้ปิดบัญชีแล้ว');
  const amount = parseAmount(data.amount);
  const note = text(data.note, 100);
  const held = sum(db.txns.filter((t) => t.memberId === member.id), 'shares');
  const reserved = sum(refundsOf(db).filter((r) => r.memberId === member.id && r.status === REFUND_PENDING), 'amount');
  if (amount + reserved > held) fail(`หุ้นไม่พอ มีอยู่ ${baht(held)}${reserved ? ` (มีคำขอรออนุมัติอยู่ ${baht(reserved)})` : ''}`);
  const id = crypto.randomUUID();
  ops.push(refundRow(id, 'ขอคืนหุ้น', member, amount, user.name, note, ''), auditOp(user, 'ขอคืนหุ้น', `${member.id} ${baht(amount)}`));
  alert(events, db, 'alert.refund', `มีคำขอคืนหุ้น ${baht(amount)} ของ ${member.name} จาก ${user.name}`, { id, memberId: member.id, amount: bahtNumber(amount), requestedBy: user.name });
  return { id, memberId: member.id, name: member.name, amount, requestedBy: user.name, status: REFUND_PENDING };
}

function cancelRefund(data, { db, user, ops }) {
  const r = refundsOf(db).find((x) => x.id === String(data.id)) || fail('ไม่พบคำขอนี้');
  if (r.status !== REFUND_PENDING) fail(`คำขอนี้${r.status}ไปแล้ว`);
  if (r.requestedBy !== user.name) fail('ยกเลิกได้เฉพาะคำขอที่ตัวเองขอ');
  ops.push(refundRow(r.id, 'ยกเลิกคำขอ', { id: r.memberId, name: r.name }, r.amount, user.name, text(data.note, 100), ''), auditOp(user, 'ยกเลิกคำขอคืนหุ้น', `${r.memberId} ${baht(r.amount)}`));
  return { id: r.id, status: 'ยกเลิกแล้ว' };
}

function decideRefund(data, ctx) {
  const { db, user, ops } = ctx;
  const r = refundsOf(db).find((x) => x.id === String(data.id)) || fail('ไม่พบคำขอนี้');
  if (r.status !== REFUND_PENDING) fail(`คำขอนี้${r.status}ไปแล้ว`);
  // คนขอกับคนอนุมัติต้องเป็นคนละคน ไม่ยกเว้นผู้ดูแลระบบ
  if (r.requestedBy === user.name) fail('ผู้อนุมัติต้องไม่ใช่คนเดียวกับผู้ขอ กรุณาให้อีกคนทำ');
  const member = db.members.find((m) => m.id === r.memberId) || fail('ไม่พบสมาชิก');
  const note = text(data.note, 100);
  if (data.decision === 'reject') {
    required(note, 'กรุณาเขียนเหตุผลที่ไม่อนุมัติ');
    ops.push(refundRow(r.id, 'ไม่อนุมัติ', member, r.amount, user.name, note, ''), auditOp(user, 'ไม่อนุมัติคืนหุ้น', `${member.id} ${baht(r.amount)} / ${note}`));
    return { id: r.id, status: 'ไม่อนุมัติ' };
  }
  if (data.decision !== 'approve') fail('กรุณาเลือกอนุมัติหรือไม่อนุมัติ');
  if (!member.active) fail('สมาชิกคนนี้ปิดบัญชีแล้ว');
  requireOpenDay(db, 'shares');
  const t = {
    label: TYPES.refundShare.label, memberId: member.id, name: member.name, amount: r.amount, note: `ขอโดย ${r.requestedBy} อนุมัติโดย ${user.name}`,
    cash: -r.amount, savings: 0, shares: -r.amount, voids: '', voidedBy: '', box: 'shares'
  };
  // ตรวจหุ้นของสมาชิกและเงินในกล่องเงินหุ้นอีกครั้งตอนอนุมัติ เพราะอาจเปลี่ยนไปหลังจากขอ
  checkBalances(db.txns, member.id, t, 'shares');
  const out = writeTxn(t, ctx);
  ops.push(refundRow(r.id, 'อนุมัติ', member, r.amount, user.name, note, t.uid), auditOp(user, 'อนุมัติคืนหุ้น', `${member.id} ${baht(r.amount)} / ขอโดย ${r.requestedBy}`));
  return { ...out, request: { id: r.id, status: 'อนุมัติแล้ว' } };
}

/* ---------- คำขอเบิกเงิน (ต้องมีอีกคนอนุมัติ) ---------- */

/** สถานะของคำขอ = เหตุการณ์ล่าสุด เหมือนคำขอคืนหุ้น แผ่นนี้เพิ่มแถวได้อย่างเดียว */
function requisitionsOf(db) {
  const rows = ((db.extra || {}).requisitions || { rows: [] }).rows;
  const byId = new Map();
  for (const { cells: c } of rows) {
    const id = String(c[0]), event = String(c[1]);
    if (event === 'ขอเบิกเงิน') {
      byId.set(id, { id, date: String(c[2]), time: String(c[3]), amount: satang(c[4]), requestedBy: String(c[5]), purpose: String(c[6]), note: String(c[7]),
        status: REFUND_PENDING, decidedBy: '', decisionNote: '', txnUid: '', cleared: false, spent: 0, returned: 0, clearedBy: '', clearNote: '' });
    } else if (byId.has(id) && event === 'เคลียร์เงิน') {
      Object.assign(byId.get(id), { cleared: true, spent: satang(c[9]), returned: satang(c[10]), clearedBy: String(c[5]), clearNote: String(c[7]) });
    } else if (byId.has(id) && REFUND_END[event]) {
      Object.assign(byId.get(id), { status: REFUND_END[event], decidedBy: String(c[5]), decisionNote: String(c[7]), txnUid: String(c[8] || '') });
    }
  }
  return [...byId.values()];
}

/** ผู้อนุมัติเห็นทุกคำขอ คนอื่นเห็นเฉพาะที่ตัวเองขอ รายการรออนุมัติขึ้นก่อน */
function visibleRequisitions(db, user, perms) {
  const list = requisitionsOf(db).filter((r) => perms.has('requisition.approve') || r.requestedBy === user.name);
  return [...list.filter((r) => r.status === REFUND_PENDING), ...list.filter((r) => r.status !== REFUND_PENDING).reverse().slice(0, 30)];
}

function requisitionRow(id, event, amount, by, purpose, note, txnUid, spent = '', returned = '') {
  const at = now();
  return { op: 'append', sheet: 'requisitions', rows: [[id, event, at.date, at.time, amount / 100, by, purpose, note, txnUid, spent, returned]] };
}

function requestRequisition(data, { db, user, ops, events }) {
  const amount = parseAmount(data.amount);
  const purpose = required(text(data.purpose, 100), 'กรุณาเขียนว่าเบิกไปทำอะไร');
  // เงินที่ยังไม่ได้จ่ายแต่มีคำขอรออยู่ นับเป็นเงินที่ถูกจองไว้ กันขอเกินเงินที่มี
  const reserved = sum(requisitionsOf(db).filter((r) => r.status === REFUND_PENDING), 'amount');
  const available = cashIn(db.txns, 'shop') - reserved;
  if (amount > available) fail(`เงินในกล่องเงินร้านค้าไม่พอ ขอได้ไม่เกิน ${baht(Math.max(0, available))}${reserved ? ` (มีคำขอรออนุมัติอยู่ ${baht(reserved)})` : ''}`);
  const id = crypto.randomUUID();
  ops.push(requisitionRow(id, 'ขอเบิกเงิน', amount, user.name, purpose, '', ''), auditOp(user, 'ขอเบิกเงิน', `${baht(amount)} / ${purpose}`));
  alert(events, db, 'alert.requisition', `มีคำขอเบิกเงิน ${baht(amount)} จาก ${user.name}: ${purpose}`, { id, amount: bahtNumber(amount), purpose, requestedBy: user.name });
  return { id, amount, purpose, requestedBy: user.name, status: REFUND_PENDING };
}

function cancelRequisition(data, { db, user, ops }) {
  const r = requisitionsOf(db).find((x) => x.id === String(data.id)) || fail('ไม่พบคำขอนี้');
  if (r.status !== REFUND_PENDING) fail(`คำขอนี้${r.status}ไปแล้ว`);
  if (r.requestedBy !== user.name) fail('ยกเลิกได้เฉพาะคำขอที่ตัวเองขอ');
  ops.push(requisitionRow(r.id, 'ยกเลิกคำขอ', r.amount, user.name, r.purpose, text(data.note, 100), ''), auditOp(user, 'ยกเลิกคำขอเบิกเงิน', `${baht(r.amount)} / ${r.purpose}`));
  return { id: r.id, status: 'ยกเลิกแล้ว' };
}

function decideRequisition(data, ctx) {
  const { db, user, ops } = ctx;
  const r = requisitionsOf(db).find((x) => x.id === String(data.id)) || fail('ไม่พบคำขอนี้');
  if (r.status !== REFUND_PENDING) fail(`คำขอนี้${r.status}ไปแล้ว`);
  // คนขอกับคนอนุมัติต้องเป็นคนละคน ไม่ยกเว้นผู้ดูแลระบบ
  if (r.requestedBy === user.name) fail('ผู้อนุมัติต้องไม่ใช่คนเดียวกับผู้ขอ กรุณาให้อีกคนทำ');
  const note = text(data.note, 100);
  if (data.decision === 'reject') {
    required(note, 'กรุณาเขียนเหตุผลที่ไม่อนุมัติ');
    ops.push(requisitionRow(r.id, 'ไม่อนุมัติ', r.amount, user.name, r.purpose, note, ''), auditOp(user, 'ไม่อนุมัติเบิกเงิน', `${baht(r.amount)} / ${note}`));
    return { id: r.id, status: 'ไม่อนุมัติ' };
  }
  if (data.decision !== 'approve') fail('กรุณาเลือกอนุมัติหรือไม่อนุมัติ');
  requireOpenDay(db, 'shop');
  const t = {
    label: TYPES.requisition.label, memberId: '', name: '', amount: r.amount, note: text(`${r.purpose} / ขอโดย ${r.requestedBy} อนุมัติโดย ${user.name}`, 100),
    cash: -r.amount, savings: 0, shares: 0, voids: '', voidedBy: '', box: 'shop'
  };
  // ตรวจเงินในกล่องอีกครั้งตอนอนุมัติ เพราะอาจเปลี่ยนไปหลังจากขอ
  checkBalances(db.txns, '', t, 'shop');
  const out = writeTxn(t, ctx);
  ops.push(requisitionRow(r.id, 'อนุมัติ', r.amount, user.name, r.purpose, note, t.uid), auditOp(user, 'อนุมัติเบิกเงิน', `${baht(r.amount)} / ${r.purpose} / ขอโดย ${r.requestedBy}`));
  return { ...out, request: { id: r.id, status: 'อนุมัติแล้ว' } };
}

/* ---------- กุญแจ API และ API สำหรับระบบภายนอก ---------- */

// ขอบเขตที่กำหนดให้กุญแจแต่ละดอกได้ เพิ่มรายการที่นี่เมื่อมีข้อมูลประเภทใหม่
const API_SCOPES = [
  { key: 'inventory.read', label: 'อ่านรายการสินค้าและยอดสต็อก', area: 'อ่านข้อมูล' },
  { key: 'products.write', label: 'เพิ่มและแก้สินค้า ราคา', area: 'ส่งข้อมูลเข้า' },
  { key: 'stock.write', label: 'บันทึกรับสินค้า นับสต็อก ปรับยอด', area: 'ส่งข้อมูลเข้า' },
  { key: 'sales.write', label: 'บันทึกการขาย (กระทบเงินสดและสต็อก)', area: 'ส่งข้อมูลเข้า' },
  { key: 'purchases.write', label: 'บันทึกการจ่ายเงินซื้อสินค้าเข้า (เงินร้านค้าลดลง ใช้คู่กับสิทธิ์รับสินค้า)', area: 'ส่งข้อมูลเข้า' }
];
const SCOPE_KEYS = API_SCOPES.map((s) => s.key);
const MAX_API_ITEMS = 200;
const MAX_SALES = 50;
const SKU = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
const sha256Hex = async (value) => hex(await crypto.subtle.digest('SHA-256', encoder.encode(value)));

function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** รูปแบบกุญแจ: wrbl_<รหัส 8 ตัว>_<ความลับ 43 ตัว> เก็บเฉพาะค่าแฮชของความลับ ดูกุญแจเต็มได้ครั้งเดียวตอนสร้าง */
function parseApiKey(header) {
  const m = /^Bearer\s+wrbl_([0-9a-f]{8})_([A-Za-z0-9_-]{43})\s*$/.exec(String(header || ''));
  return m ? { id: m[1], secret: m[2] } : null;
}

const publicKey = ({ hash, ...k }) => k;
const keysReply = (keys) => ({ keys: keys.map(publicKey), scopes: API_SCOPES });

function adminOnly(user) { if (!isAdmin(user)) fail(NO_PERM); }

function checkScopes(list) {
  const scopes = [...new Set((Array.isArray(list) ? list : []).filter((s) => SCOPE_KEYS.includes(s)))];
  if (!scopes.length) fail('กรุณาเลือกสิ่งที่กุญแจนี้ทำได้อย่างน้อย 1 อย่าง');
  return scopes;
}

function listApiKeys(data, { db, user }) { adminOnly(user); return keysReply(db.keys); }

async function createApiKey(data, { db, user, ops }) {
  adminOnly(user);
  const name = required(text(data.name, 40), 'กรุณาตั้งชื่อกุญแจ เช่น เครื่องสแกนหน้าร้าน');
  if (db.keys.some((k) => k.name === name)) fail(`มีกุญแจชื่อ "${name}" อยู่แล้ว`);
  const scopes = checkScopes(data.scopes);
  const id = crypto.randomUUID().slice(0, 8);
  const secret = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const record = { id, name, scopes, hash: await sha256Hex(secret), created: now().date, createdBy: user.name, disabled: false };
  ops.push({ op: 'setProp', key: 'key:' + id, value: JSON.stringify(record) }, auditOp(user, 'สร้างกุญแจ API', `${name} / ${scopes.join(',')}`));
  return { ...keysReply([...db.keys, record]), id, name, key: `wrbl_${id}_${secret}` };
}

function updateApiKey(data, { db, user, ops }) {
  adminOnly(user);
  const old = db.keys.find((k) => k.id === String(data.id)) || fail('ไม่พบกุญแจนี้');
  const next = { ...old };
  if (data.scopes !== undefined) next.scopes = checkScopes(data.scopes);
  if (data.disabled !== undefined) next.disabled = Boolean(data.disabled);
  if (data.name !== undefined) {
    next.name = required(text(data.name, 40), 'กรุณาตั้งชื่อกุญแจ');
    if (db.keys.some((k) => k.id !== old.id && k.name === next.name)) fail(`มีกุญแจชื่อ "${next.name}" อยู่แล้ว`);
  }
  ops.push({ op: 'setProp', key: 'key:' + old.id, value: JSON.stringify(next) },
    auditOp(user, 'แก้กุญแจ API', `${old.name}${next.disabled !== old.disabled ? (next.disabled ? ' / ปิดใช้งาน' : ' / เปิดใช้งาน') : ''} / ${next.scopes.join(',')}`));
  return keysReply(db.keys.map((k) => (k.id === old.id ? next : k)));
}

function deleteApiKey(data, { db, user, ops }) {
  adminOnly(user);
  const old = db.keys.find((k) => k.id === String(data.id)) || fail('ไม่พบกุญแจนี้');
  ops.push({ op: 'delProp', key: 'key:' + old.id }, auditOp(user, 'ลบกุญแจ API', old.name));
  return keysReply(db.keys.filter((k) => k.id !== old.id));
}

/* ---------- เส้นทาง /v1 ---------- */

function apiFail(status, message, code = '') {
  throw Object.assign(new Error(message), { userMessage: message, status, code });
}

// ข้อความผิดพลาดของฟังก์ชันเดิม (parseAmount ฯลฯ) เป็นข้อผิดพลาดของผู้เรียก ใส่เลขลำดับรายการให้หาง่าย
function atItem(i, work) {
  try { return work(); } catch (err) {
    if (err.userMessage && !err.status) {
      err.userMessage = err.message = `รายการที่ ${i + 1}: ${err.userMessage}`;
      err.status = 400;
    }
    throw err;
  }
}

const API_ROUTES = {
  'GET /v1/inventory': { scope: 'inventory.read', fn: apiInventory },
  'POST /v1/products': { scope: 'products.write', write: true, fn: apiProducts },
  'POST /v1/stock': { scope: 'stock.write', write: true, fn: apiStock },
  'POST /v1/sales': { scope: 'sales.write', write: true, fn: apiSales },
  'POST /v1/sales/void': { scope: 'sales.write', write: true, fn: apiVoidSales }
};

// รหัสรายการ (UUID) ที่คำสั่งนี้สร้างขึ้น ใส่ในบันทึกคำขอ (รายการเดียว หรือหลายรายการจากการขายหลายใบ)
const txnUidsOf = (result) => (result && typeof result.uid === 'string' ? result.uid : result && Array.isArray(result.sales) ? result.sales.map((s) => s.uid).filter(Boolean).join(',')
  : result && Array.isArray(result.items) ? result.items.map((s) => s.uid).filter(Boolean).join(',')
  : result && Array.isArray(result.voids) ? result.voids.map((s) => s.uid).filter(Boolean).join(',') : '');

const apiStatus = (err) => err.status || (err.userMessage ? 400 : 500);

async function apiFetch(request, env, ctx) {
  const url = new URL(request.url);
  const entry = {
    id: crypto.randomUUID(), ip: text(request.headers.get('CF-Connecting-IP') || 'unknown', 45), action: text(`${request.method} ${url.pathname}`, 40),
    user: '', role: 'api', outcome: '', detail: '', note: '', reason: '', requestId: '', txnUid: '', logged: false
  };
  let status = 200, body;
  try {
    body = { ok: true, data: await runApi(request, url, env, entry) };
    entry.outcome = entry.outcome || 'สำเร็จ';
  } catch (err) {
    status = apiStatus(err);
    const message = err.userMessage || 'ระบบขัดข้อง';
    entry.outcome = status === 401 ? 'ต้องเข้าสู่ระบบ' : status === 403 ? 'ไม่มีสิทธิ์' : status >= 500 ? 'ข้อผิดพลาด' : 'ถูกปฏิเสธ';
    entry.reason = text(message, 300);
    if (!err.userMessage) console.error(err.stack || err);
    body = { ok: false, error: err.userMessage ? message : 'ระบบขัดข้อง กรุณาลองใหม่', code: err.code || '' };
  }
  await record(entry, env, ctx);
  await afterCommit(entry, env, ctx);
  return Response.json(body, { status, headers: SAFE_HEADERS });
}

async function readJsonBody(request) {
  const raw = await request.text();
  if (raw.length > 200000) apiFail(413, 'ข้อมูลยาวเกินไป ส่งทีละไม่เกิน 200 KB');
  let body;
  try { body = JSON.parse(raw); } catch { apiFail(400, 'ข้อมูลที่ส่งมาไม่ใช่ JSON'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) apiFail(400, 'ข้อมูลที่ส่งมาต้องเป็นออบเจ็กต์ JSON');
  return body;
}

async function runApi(request, url, env, entry) {
  const route = API_ROUTES[`${request.method} ${url.pathname}`];
  if (!route) apiFail(404, 'ไม่พบเส้นทางนี้');
  if (!env.APPS_SCRIPT_URL || !env.API_SECRET) apiFail(503, 'ยังไม่ได้เชื่อม Google Sheets');
  const given = parseApiKey(request.headers.get('Authorization'));
  if (!given) apiFail(401, 'ต้องส่ง API key ในหัว Authorization: Bearer wrbl_...');
  const body = request.method === 'POST' ? await readJsonBody(request) : {};
  entry.detail = summarize(request.method === 'POST' ? body : Object.fromEntries(url.searchParams));
  let requestId = '';
  if (route.write) {
    requestId = String(body.requestId || '');
    if (!/^[\w-]{8,64}$/.test(requestId)) apiFail(400, 'ต้องส่ง requestId (8-64 ตัวอักษร) ทุกครั้ง เพื่อกันการบันทึกซ้ำเมื่อส่งใหม่');
    entry.requestId = requestId;
  }
  const secretHash = await sha256Hex(given.secret);
  for (let turn = 0; turn < RETRIES; turn++) {
    const db = await readDb(env, {
      extra: { products: { sheet: 'products', limit: 1000 } },
      ...(route.write ? { requestKey: `req:api:${given.id}:${requestId}` } : {})
    });
    const key = db.keys.find((k) => k.id === given.id);
    if (!key || key.disabled || !safeEqual(String(key.hash), secretHash)) {
      entry.user = key ? `key:${key.name}` : '';
      apiFail(401, 'API key ไม่ถูกต้อง หรือถูกปิดการใช้งานแล้ว');
    }
    entry.user = `key:${key.name}`;
    if (!key.scopes.includes(route.scope)) apiFail(403, `กุญแจนี้ไม่ได้รับสิทธิ์ ${route.scope}`);
    // ผู้ดูแลระบบปิด API หรือปิดร้านค้าไว้ ทุกเส้นทางตอบ 503 ไม่ว่ากุญแจจะถูกต้อง
    for (const f of ['api', 'shop']) if (!featureOn(db, f)) apiFail(503, `ฟีเจอร์ "${FEATURES.find((x) => x.key === f).label}" ถูกปิดใช้งานอยู่`, 'FEATURE_OFF');
    if (db.adapter < 4) apiFail(503, 'ต้องอัปเดต Apps Script เป็นรุ่นล่าสุดก่อนจึงจะใช้สินค้าและสต็อกได้');
    if (db.done) { entry.outcome = 'ซ้ำ (ใช้ผลเดิม)'; return db.done.result; }

    const ops = [];
    const events = [];
    const result = await route.fn(body, { db, ops, env, url, requestId, key, by: { name: entry.user }, entry, events, canPay: key.scopes.includes('purchases.write') });
    entry.txnUid = txnUidsOf(result);
    entry.outcome = 'สำเร็จ';
    const todo = finishOps(ops, entry);
    if (!route.write) return result;
    todo.push({ op: 'append', sheet: 'activity', rows: [logRow(entry)] });
    const outbox = outboxFor(db, events, `api:${key.id}`);
    todo.push(...outbox.ops);
    const saved = await store(env, { op: 'commit', expect: db.version, requestKey: `req:api:${given.id}:${requestId}`, result, ops: todo });
    if (saved.done) { entry.outcome = 'ซ้ำ (ใช้ผลเดิม)'; return saved.done.result; }
    if (!saved.conflict) { entry.logged = true; entry.deliver = outbox.rows; return result; }
  }
  apiFail(409, 'มีการเขียนซ้อนกันหลายครั้ง กรุณาส่งใหม่', 'BUSY');
}

/* ---------- สินค้าและสต็อก ---------- */

const productsOf = (db) => ((db.extra || {}).products || { rows: [] }).rows.map(({ row, cells: c }) => ({
  row, sku: String(c[0]), name: String(c[1]), price: satang(c[2]), unit: String(c[3] || ''), active: String(c[4]) !== 'ปิด', uid: String(c[7] || ''), reorder: Number(c[8]) || 0, barcode: String(c[9] || ''), cost: satang(c[10])
})).filter((p) => p.sku);

const listOf = (body, name, max = MAX_API_ITEMS) => {
  const list = body[name];
  if (!Array.isArray(list) || !list.length) apiFail(400, `ต้องส่ง ${name} เป็นรายการอย่างน้อย 1 รายการ`);
  if (list.length > max) apiFail(400, `ส่ง ${name} ได้ครั้งละไม่เกิน ${max} รายการ`);
  return list;
};

const skuOf = (v, i) => atItem(i, () => {
  const sku = String(v ?? '').trim();
  if (!SKU.test(sku)) fail('รหัสสินค้า (sku) ต้องเป็นตัวอักษรอังกฤษหรือตัวเลข ไม่เกิน 32 ตัว');
  return sku;
});

// บาร์โค้ดของสินค้า (ไม่บังคับ) ตัวอักษรอังกฤษ ตัวเลข . _ - ยาว 3-40 ตัว ส่งค่าว่างเพื่อลบ
const barcodeOf = (v, i) => atItem(i, () => {
  const code = String(v ?? '').trim();
  if (code && !/^[A-Za-z0-9._-]{3,40}$/.test(code)) fail('บาร์โค้ดต้องเป็นตัวอักษรอังกฤษหรือตัวเลข 3-40 ตัว');
  return code;
});

const qtyOf = (v, i, { min = 1, max = 100000 } = {}) => atItem(i, () => {
  const n = typeof v === 'string' && /^-?\d+$/.test(v.trim()) ? Number(v) : v;
  if (!Number.isInteger(n) || n < min || n > max) fail(`จำนวนต้องเป็นจำนวนเต็มตั้งแต่ ${min} ถึง ${max}`);
  return n;
});

/** สต็อกคงเหลือ = ผลรวมของรายการเคลื่อนไหวทั้งหมด ไม่มีตัวเลขที่แก้ตรง ๆ ได้ */
async function stockLevels(env, skus) {
  const where = skus ? [['รหัสสินค้า', 'in', skus]] : [];
  if (adapterVersion >= 5) return (await store(env, { op: 'query', sheet: 'stock', where, groupBy: 'รหัสสินค้า', sum: 'จำนวน' })).groups;
  const found = await store(env, { op: 'query', sheet: 'stock', where, limit: 1000 });
  if (found.total > found.rows.length) apiFail(503, 'ข้อมูลสต็อกมากเกินกว่าที่ Apps Script รุ่นนี้รวมยอดได้ กรุณาอัปเดต Apps Script');
  const groups = {};
  for (const { cells } of found.rows) groups[String(cells[3])] = (groups[String(cells[3])] || 0) + (Number(cells[5]) || 0);
  return groups;
}

const stockRow = (kind, sku, qty, price, ref, by, note, at) => ({ op: 'append', sheet: 'stock', rows: [[crypto.randomUUID(), at.date, at.time, sku, kind, qty, price, ref, by, note]] });
const bahtNumber = (satangAmount) => satangAmount / 100;

async function apiInventory(body, { db, env, url }) {
  const only = url.searchParams.get('sku');
  const levels = await stockLevels(env, only ? [only] : null);
  const products = productsOf(db).filter((p) => !only || p.sku === only);
  if (only && !products.length) apiFail(404, 'ไม่พบสินค้านี้');
  return {
    count: products.length,
    products: products.map((p) => ({ sku: p.sku, name: p.name, price: bahtNumber(p.price), unit: p.unit, active: p.active, reorder: p.reorder, barcode: p.barcode, stock: levels[p.sku] || 0, low: p.reorder > 0 && (levels[p.sku] || 0) <= p.reorder }))
  };
}

function apiProducts(body, { db, ops, by, events }) {
  const items = listOf(body, 'products');
  const have = new Map(productsOf(db).map((p) => [p.sku, p]));
  const seen = new Set();
  const at = now();
  let created = 0, updated = 0, same = 0;
  const changes = [];
  const changed = [];
  const changedNow = [];
  items.forEach((item, i) => {
    if (!item || typeof item !== 'object') apiFail(400, `รายการที่ ${i + 1}: ต้องเป็นออบเจ็กต์`);
    const sku = skuOf(item.sku, i);
    if (seen.has(sku)) apiFail(400, `รายการที่ ${i + 1}: รหัสสินค้า ${sku} ซ้ำในคำขอเดียวกัน`);
    seen.add(sku);
    const old = have.get(sku);
    const name = item.name === undefined && old ? old.name : atItem(i, () => required(text(item.name, 60), 'ต้องมีชื่อสินค้า (name)'));
    const price = item.price === undefined && old ? old.price : atItem(i, () => parseAmount(item.price));
    const unit = item.unit === undefined ? (old ? old.unit : 'ชิ้น') : (text(item.unit, 10) || 'ชิ้น');
    const active = typeof item.active === 'boolean' ? item.active : (old ? old.active : true);
    const reorder = item.reorder === undefined ? (old ? old.reorder : 0) : qtyOf(item.reorder, i, { min: 0 });
    let barcode = old ? old.barcode : '';
    if (item.barcode !== undefined) {
      if (adapterVersion < 7) apiFail(503, `รายการที่ ${i + 1}: ต้องอัปเดต Apps Script เป็นรุ่น 7 ขึ้นไปก่อนจึงจะใช้บาร์โค้ดได้`);
      barcode = barcodeOf(item.barcode, i);
    }
    // บาร์โค้ดต้องไม่ซ้ำกับสินค้าอื่น และไม่ตรงกับรหัสสินค้าของสินค้าอื่น ไม่เช่นนั้นสแกนแล้วไม่รู้ว่าเป็นชิ้นไหน
    for (const other of have.values()) {
      if (other.sku === sku) continue;
      if (barcode && (other.barcode === barcode || other.sku === barcode)) apiFail(400, `รายการที่ ${i + 1}: บาร์โค้ด ${barcode} ซ้ำกับสินค้า ${other.sku}`);
      if (!old && other.barcode === sku) apiFail(400, `รายการที่ ${i + 1}: รหัสสินค้า ${sku} ซ้ำกับบาร์โค้ดของสินค้า ${other.sku}`);
    }
    for (const done of changedNow) if (done.sku !== sku && barcode && done.barcode === barcode) apiFail(400, `รายการที่ ${i + 1}: บาร์โค้ด ${barcode} ซ้ำกับสินค้า ${done.sku} ในคำขอเดียวกัน`);
    if (!old) {
      ops.push({ op: 'append', sheet: 'products', rows: [[sku, name, bahtNumber(price), unit, active ? 'ใช้งาน' : 'ปิด', at.date, at.date, crypto.randomUUID(), reorder, barcode, '']] });
      created++;
      changed.push({ sku, name, price: bahtNumber(price), unit, active, reorder, barcode });
      changedNow.push({ sku, barcode });
      changes.push(`+${sku} ${baht(price)}`);
    } else if (old.name === name && old.price === price && old.unit === unit && old.active === active && old.reorder === reorder && old.barcode === barcode) {
      same++;
    } else {
      ops.push({ op: 'update', sheet: 'products', where: [['รหัสสินค้า', '=', sku]],
        values: { 'ชื่อสินค้า': name, 'ราคา': bahtNumber(price), 'หน่วย': unit, 'สถานะ': active ? 'ใช้งาน' : 'ปิด', 'แก้ไขล่าสุด': at.date, 'จุดสั่งซื้อ': reorder, ...(adapterVersion >= 7 ? { 'บาร์โค้ด': barcode } : {}) } });
      updated++;
      changed.push({ sku, name, price: bahtNumber(price), unit, active, reorder, barcode });
      changedNow.push({ sku, barcode });
      changes.push(old.price !== price ? `${sku} ${baht(old.price)} → ${baht(price)}` : old.active !== active ? `${sku} ${active ? 'เปิด' : 'ปิด'}` : `${sku} แก้ไข`);
    }
  });
  // ส่งต่อรูปแบบเดียวกับ POST /v1/products (ทุกช่อง จึงรับซ้ำได้โดยไม่เพี้ยน)
  if (changed.length) emit(events, 'products', { products: changed });
  if (created || updated) ops.push(auditOp(by, 'นำเข้าสินค้า', `เพิ่ม ${created} แก้ ${updated}: ${changes.join('; ')}`.slice(0, 300)));
  return { created, updated, unchanged: same };
}

const STOCK_KINDS = { receive: 'รับเข้า', count: 'นับสต็อก', adjust: 'ปรับยอด' };

async function apiStock(body, { db, ops, env, requestId, by, canPay, events }) {
  const items = listOf(body, 'items');
  // ส่งซ้ำด้วย requestId เดิม ไม่ว่าผ่านไปนานเท่าไรก็ไม่บันทึกซ้ำ ตรวจจากแผ่นสต็อกโดยตรง ไม่พึ่งแคชที่หมดอายุใน 1 ชั่วโมง
  if (adapterVersion >= 4) {
    const seen = await store(env, { op: 'query', sheet: 'stock', where: [['อ้างอิง', '=', requestId]], limit: 1 });
    if (seen.total) return { items: [], repeated: true };
  }
  const have = new Map(productsOf(db).map((p) => [p.sku, p]));
  const skus = [...new Set(items.map((it, i) => skuOf(it && it.sku, i)))];
  const level = await stockLevels(env, skus);
  const at = now();
  const out = [];
  const sentItems = [];
  items.forEach((item, i) => {
    const sku = skuOf(item.sku, i);
    if (!have.has(sku)) apiFail(400, `รายการที่ ${i + 1}: ไม่พบสินค้า ${sku} ให้เพิ่มสินค้าก่อน`);
    if (!Object.hasOwn(STOCK_KINDS, item.kind)) apiFail(400, `รายการที่ ${i + 1}: kind ต้องเป็น receive, count หรือ adjust`);
    const note = text(item.note, 100);
    const before = level[sku] || 0;
    let delta;
    let paid = null;
    if (item.kind === 'receive') {
      delta = qtyOf(item.qty, i);
      // รับสินค้าพร้อมจ่ายเงินซื้อ: เงินออกจากกล่องร้านค้าเป็นรายจ่าย ในคำสั่งเดียวกับสต็อก
      if (item.cost !== undefined) {
        if (!canPay) apiFail(403, `รายการที่ ${i + 1}: ไม่มีสิทธิ์บันทึกการจ่ายเงินซื้อสินค้า`);
        const amount = atItem(i, () => parseAmount(item.cost));
        try { requireOpenDay(db, 'shop'); checkBalances(db.txns, '', { cash: -amount, savings: 0, shares: 0 }, 'shop'); } catch (err) { err.status = 409; throw err; }
        const t = { label: TYPES.expense.label, memberId: '', name: '', amount, note: text(`ซื้อสินค้า ${sku} × ${delta}`, 100), cash: -amount, savings: 0, shares: 0, voids: '', voidedBy: '', box: 'shop' };
        writeTxn(t, { db, user: by, ops, requestId: `${requestId}:buy${i}` });
        t.requestId = `${requestId}:buy${i}`;
        db.txns.push(t);
        paid = { amount, no: t.no, uid: t.uid };
      }
    } else if (item.kind === 'count') delta = qtyOf(item.qty, i, { min: 0 }) - before;
    else {
      delta = qtyOf(item.qty, i, { min: -100000 });
      if (delta === 0) apiFail(400, `รายการที่ ${i + 1}: จำนวนปรับยอดต้องไม่เป็นศูนย์`);
      if (!note) apiFail(400, `รายการที่ ${i + 1}: การปรับยอดต้องเขียนเหตุผลใน note`);
    }
    if (before + delta < 0) apiFail(409, `รายการที่ ${i + 1}: สินค้า ${sku} มีในสต็อก ${before} ไม่พอให้ลด ${-delta}`);
    if (delta !== 0) ops.push(stockRow(STOCK_KINDS[item.kind], sku, delta, paid ? bahtNumber(paid.amount) / delta : '', requestId, by.name, paid ? `ซื้อ เลขที่ ${paid.no}` : note, at));
    level[sku] = before + delta;
    out.push({ sku, kind: item.kind, previous: before, change: delta, stock: before + delta, ...(paid ? { paid: bahtNumber(paid.amount), no: paid.no, uid: paid.uid } : {}) });
    // ส่งต่อรูปแบบเดียวกับ POST /v1/stock: นับสต็อกส่งเป็นจำนวนที่นับได้จริง (ไม่ใช่ส่วนต่าง) จึงปรับให้ตรงกันได้แม้ส่งซ้ำ
    if (delta !== 0) sentItems.push(item.kind === 'count' ? { sku, kind: 'count', qty: before + delta } : item.kind === 'receive' ? { sku, kind: 'receive', qty: delta } : { sku, kind: 'adjust', qty: delta, note });
  });
  if (sentItems.length) emit(events, 'stock', { items: sentItems });
  ops.push(auditOp(by, 'บันทึกสต็อก', `${out.length} รายการ${out.some((o) => o.paid) ? ' / จ่ายเงินซื้อ ' + baht(sum(out.map((o) => ({ v: Math.round((o.paid || 0) * 100) })), 'v')) : ''}`));
  return { items: out };
}

async function apiSales(body, { db, ops, env, requestId, key, by, events }) {
  const sales = listOf(body, 'sales', MAX_SALES);
  const products = new Map(productsOf(db).map((p) => [p.sku, p]));
  const prepared = [], results = [], wanted = {};
  let levelBefore = {};
  sales.forEach((sale, i) => {
    if (!sale || typeof sale !== 'object') apiFail(400, `รายการที่ ${i + 1}: ต้องเป็นออบเจ็กต์`);
    const externalId = sale.externalId === undefined ? '' : String(sale.externalId);
    if (externalId && !/^[\w.-]{1,40}$/.test(externalId)) apiFail(400, `รายการที่ ${i + 1}: externalId ต้องเป็นตัวอักษร ตัวเลข . _ - ไม่เกิน 40 ตัว`);
    // ส่งซ้ำด้วย externalId เดิม จะได้รายการเดิม แม้ผ่านไปนานแล้ว เพราะตรวจจากชีตโดยตรง
    const reqId = externalId ? `api:${key.id}:${externalId}` : `${requestId}:${i}`;
    const found = db.txns.find((t) => t.requestId === reqId);
    if (found) { results.push({ externalId, no: found.no, uid: found.uid, amount: bahtNumber(found.amount), repeated: true }); return; }
    const lines = listOf(sale, 'lines', 30);
    let amount = 0;
    const cleaned = lines.map((line, j) => {
      // ระบุสินค้าด้วยรหัสสินค้า (sku) หรือบาร์โค้ด (barcode) อย่างใดอย่างหนึ่ง เครื่องสแกนหน้าร้านส่งบาร์โค้ดมาได้เลย
      const given = line && line.sku === undefined && line.barcode !== undefined ? String(line.barcode).trim() : '';
      const byCode = given ? [...products.values()].find((x) => x.barcode === given) : null;
      if (given && !byCode) apiFail(400, `รายการที่ ${i + 1}: ไม่พบสินค้าที่มีบาร์โค้ด ${given}`);
      const sku = byCode ? byCode.sku : skuOf(line && line.sku, i);
      const p = products.get(sku);
      if (!p) apiFail(400, `รายการที่ ${i + 1}: ไม่พบสินค้า ${sku}`);
      if (!p.active) apiFail(400, `รายการที่ ${i + 1}: สินค้า ${sku} ปิดการขายแล้ว`);
      const qty = qtyOf(line.qty, i, { max: 1000 });
      amount += p.price * qty;
      wanted[sku] = (wanted[sku] || 0) + qty;
      return { sku, qty, price: p.price };
    });
    // ยอดเงินคำนวณที่เซิร์ฟเวอร์จากราคาในระบบ ค่าที่ส่งมาเป็นราคาหรือยอดรวมไม่มีผล
    if (amount <= 0 || amount > MAX_BAHT * 100) apiFail(400, `รายการที่ ${i + 1}: ยอดรวมต้องมากกว่า 0 และไม่เกิน ${baht(MAX_BAHT * 100)}`);
    let member = null;
    if (sale.memberId) {
      member = atItem(i, () => findMember(db, sale.memberId));
      if (!member.active) apiFail(400, `รายการที่ ${i + 1}: สมาชิกคนนี้ปิดบัญชีแล้ว`);
    }
    const payment = sale.payment === undefined || sale.payment === '' ? 'cash' : String(sale.payment);
    if (!Object.hasOwn(PAYMENTS, payment)) apiFail(400, `รายการที่ ${i + 1}: payment ต้องเป็น cash หรือ transfer`);
    if (payment === 'transfer' && adapterVersion < 4) apiFail(503, 'การขายแบบโอนต้องอัปเดต Apps Script เป็นรุ่น 4 ขึ้นไป', 'OLD_SCRIPT');
    // ส่วนลดเป็นจำนวนเงิน ต้องมากกว่า 0 และน้อยกว่ายอดรวม ยอดที่บันทึกคือยอดหลังลด ส่วนสต็อกกับราคาต่อหน่วยยังเป็นราคาเดิม
    const discount = sale.discount === undefined || sale.discount === '' || sale.discount === null ? 0 : atItem(i, () => parseAmount(sale.discount, true));
    if (discount) {
      if (!featureOn(db, 'discounts')) apiFail(400, `รายการที่ ${i + 1}: ฟีเจอร์ส่วนลดถูกปิดใช้งานอยู่`, 'FEATURE_OFF');
      if (discount >= amount) apiFail(400, `รายการที่ ${i + 1}: ส่วนลดต้องน้อยกว่ายอดรวม`);
    }
    prepared.push({ i, externalId, reqId, cleaned, amount: amount - discount, discount, member, payment });
  });
  if (prepared.length) {
    // ส่งซ้ำรายการเดิมหลังปิดยอดแล้วยังได้ผลเดิม แต่ขายใหม่ไม่ได้ (409 = สถานะของระบบไม่ให้ทำ ไม่ใช่ข้อมูลผิด)
    try { requireOpenDay(db, 'shop'); } catch (err) { err.status = 409; err.code = 'CLOSED'; throw err; }
    const level = await stockLevels(env, Object.keys(wanted));
    levelBefore = level;
    for (const [sku, qty] of Object.entries(wanted)) {
      if ((level[sku] || 0) < qty) apiFail(409, `สินค้า ${sku} มีในสต็อก ${level[sku] || 0} ไม่พอขาย ${qty}`, 'STOCK');
    }
  }
  const at = now();
  const sentSales = [];
  for (const s of prepared) {
    const t = {
      label: TYPES.sale.label, memberId: s.member ? s.member.id : '', name: s.member ? s.member.name : '',
      amount: s.amount, note: [s.externalId ? 'อ้างอิง ' + s.externalId : '', s.discount ? 'ส่วนลด ' + baht(s.discount) : ''].filter(Boolean).join(' / '), cash: s.payment === 'transfer' ? 0 : s.amount, savings: 0, shares: 0, voids: '', voidedBy: '', box: 'shop',
      payment: adapterVersion >= 4 ? PAYMENTS[s.payment] : ''
    };
    const saved = writeTxn(t, { db, user: by, ops, requestId: s.reqId });
    t.requestId = s.reqId;
    db.txns.push(t);
    for (const line of s.cleaned) ops.push(stockRow('ขาย', line.sku, -line.qty, bahtNumber(line.price), t.uid, by.name, '', at));
    results.push({ externalId: s.externalId, no: t.no, uid: t.uid, amount: bahtNumber(s.amount), ...(s.discount ? { discount: bahtNumber(s.discount) } : {}), lines: s.cleaned.length });
    // ส่งต่อรูปแบบเดียวกับ POST /v1/sales โดยใช้รหัสรายการ (UUID) เป็น externalId ไว้ใช้อ้างถึงตอนยกเลิก
    sentSales.push({ externalId: t.uid, ...(s.member ? { memberId: s.member.id } : {}), ...(s.payment === 'transfer' ? { payment: 'transfer' } : {}), ...(s.discount ? { discount: bahtNumber(s.discount) } : {}), lines: s.cleaned.map((l) => ({ sku: l.sku, qty: l.qty })) });
  }
  if (sentSales.length) emit(events, 'sales', { sales: sentSales });
  // สินค้าที่เพิ่งลดลงถึงจุดสั่งซื้อจากการขายครั้งนี้ (ข้ามจุดเพียงครั้งเดียว ไม่แจ้งซ้ำทุกบิล)
  for (const [sku, qty] of Object.entries(wanted)) {
    const p = products.get(sku), before = levelBefore[sku] || 0;
    if (p && p.reorder > 0 && before > p.reorder && before - qty <= p.reorder) {
      alert(events, db, 'alert.stock', `${p.name} เหลือ ${before - qty} ${p.unit} ถึงจุดสั่งซื้อ (${p.reorder}) แล้ว`, { sku, name: p.name, stock: before - qty, reorder: p.reorder });
    }
  }
  if (prepared.length) ops.push(auditOp(by, 'บันทึกการขายผ่าน API', `${prepared.length} รายการ รวม ${baht(prepared.reduce((n, s) => n + s.amount, 0))}`));
  return { sales: results };
}

/** สรุปร้านค้าของเดือน: ยอดขาย ซื้อสินค้าเข้า สินค้าขายดี และสินค้าใกล้หมด (ไม่มีสินค้าในระบบก็ไม่แสดง) */
async function shopReport(db, env, month, inMonth) {
  const products = productsOf(db);
  if (adapterVersion < 4 || !products.length || !featureOn(db, 'shop')) return null;
  const sales = inMonth.filter((t) => t.label === TYPES.sale.label && !t.voidedBy);
  const purchases = inMonth.filter((t) => t.label === TYPES.expense.label && !t.voidedBy && t.note.startsWith('ซื้อสินค้า'));
  const where = [['วันที่', 'prefix', month], ['ประเภท', 'in', ['ขาย', 'ยกเลิกขาย']]];
  let net = {};
  if (adapterVersion >= 5) net = (await store(env, { op: 'query', sheet: 'stock', where, groupBy: 'รหัสสินค้า', sum: 'จำนวน' })).groups;
  else for (const { cells } of (await store(env, { op: 'query', sheet: 'stock', where, limit: 1000 })).rows) net[String(cells[3])] = (net[String(cells[3])] || 0) + (Number(cells[5]) || 0);
  const nameOf = new Map(products.map((p) => [p.sku, p.name]));
  const levels = await stockLevels(env, null);
  return {
    sales: { count: sales.length, total: sum(inMonth, 'sale'), transfer: sum(inMonth, 'transfer') },
    purchases: sum(purchases, 'amount'),
    profit: featureOn(db, 'profit') ? profitEstimate(products, net) : null,
    topProducts: Object.entries(net).map(([sku, n]) => ({ sku, name: nameOf.get(sku) || sku, sold: -n })).filter((p) => p.sold > 0).sort((a, b) => b.sold - a.sold).slice(0, 10),
    lowStock: products.filter((p) => p.active && p.reorder > 0 && (levels[p.sku] || 0) <= p.reorder).map((p) => ({ sku: p.sku, name: p.name, stock: levels[p.sku] || 0, reorder: p.reorder }))
  };
}

/* ---------- ส่งข้อมูลไปแอปอื่น (รูปแบบเดียวกับ API ขาเข้า) ---------- */

// เนื้อหาที่ส่งออกคือรูปแบบเดียวกับที่รับเข้าทาง /v1 ทุกประการ แอปปลายทางที่เข้าใจ /v1 ของระบบนี้จึงรับได้ทันที
// และส่งกลับมาในรูปแบบเดียวกันได้ (สองทิศทาง) ส่วนชนิดเหตุการณ์กับเส้นทางที่เทียบเท่าอยู่ในหัว X-WRBL-Event และ X-WRBL-Path
const HOOK_EVENTS = [
  { key: 'products', label: 'สินค้าและราคา', path: '/v1/products' },
  { key: 'stock', label: 'สต็อก (รับเข้า นับ ปรับยอด)', path: '/v1/stock' },
  { key: 'sales', label: 'การขาย', path: '/v1/sales' },
  { key: 'sales.void', label: 'การยกเลิกการขาย', path: '/v1/sales/void' },
  // แจ้งเตือน (ข้อความสำหรับคน): ส่งเมื่อเปิดฟีเจอร์ "แจ้งเตือนไปแอปอื่น" ใช้ต่อกับบอทแชตหรือระบบแจ้งเตือนได้ ไม่มีเส้นทางขาเข้าที่ตรงกัน
  { key: 'alert.requisition', label: 'แจ้งเตือน: มีคำขอเบิกเงินใหม่', path: '/v1/alerts' },
  { key: 'alert.refund', label: 'แจ้งเตือน: มีคำขอคืนหุ้นใหม่', path: '/v1/alerts' },
  { key: 'alert.stock', label: 'แจ้งเตือน: สินค้าถึงจุดสั่งซื้อ', path: '/v1/alerts' }
];
const HOOK_KEYS = HOOK_EVENTS.map((e) => e.key);
const MAX_HOOKS = 10;
const MAX_ATTEMPTS = 8;
const BACKOFF_MINUTES = [1, 5, 15, 60, 180, 360, 720, 1440];
const SENT = 'ส่งแล้ว', WAITING = 'รอส่ง', FAILED = 'ล้มเหลว';

/** วันที่เวลาตามเขตเวลาของระบบ รูปแบบ yyyy-MM-dd HH:mm เรียงตามตัวอักษรได้ตรงกับเรียงตามเวลา */
function tzStamp(ms = Date.now()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
}

/** ความลับสำหรับเซ็นข้อมูลของแต่ละการเชื่อมต่อ คำนวณจากรหัสลับของระบบ จึงไม่ต้องเก็บไว้ที่ไหนเลย แสดงเต็มครั้งเดียวตอนสร้างหรือเปลี่ยน */
async function hookSecret(env, hook) {
  const key = await hmacKey('hook-secret:' + env.API_SECRET);
  return 'whsec_' + hex(await crypto.subtle.sign('HMAC', key, encoder.encode(`${hook.id}|${hook.secretVersion || 1}`)));
}

async function signBody(secret, timestamp, body) {
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return 'sha256=' + hex(await crypto.subtle.sign('HMAC', key, encoder.encode(`${timestamp}.${body}`)));
}

/** ที่อยู่ปลายทางต้องเป็น https ชื่อโดเมนจริง ไม่ใช่ IP ไม่ใช่เครื่องภายใน และไม่มีรหัสผ่านฝังในลิงก์ */
function checkHookUrl(value) {
  let url;
  try { url = new URL(String(value || '').trim()); } catch { fail('ที่อยู่ปลายทางไม่ถูกต้อง'); }
  const host = url.hostname.toLowerCase();
  if (url.protocol !== 'https:') fail('ที่อยู่ปลายทางต้องขึ้นต้นด้วย https://');
  if (url.username || url.password) fail('ห้ามใส่ชื่อผู้ใช้หรือรหัสผ่านในที่อยู่ ให้ใช้ความลับสำหรับเซ็นข้อมูลแทน');
  if (!host.includes('.') || /^[\d.]+$/.test(host) || host.includes(':') || /(^|\.)(localhost|local|internal|lan|home|corp)$/.test(host)) fail('ที่อยู่ปลายทางต้องเป็นชื่อเว็บบนอินเทอร์เน็ต ไม่ใช่ IP หรือเครื่องภายใน');
  if (url.port && url.port !== '443') fail('ใช้ได้เฉพาะพอร์ตมาตรฐานของ https');
  url.hash = '';
  return url.toString();
}

const publicHook = ({ secretVersion, ...h }) => h;
const hooksReply = (hooks) => ({ hooks: hooks.map(publicHook), events: HOOK_EVENTS });

/** รวมเหตุการณ์ที่เกิดในคำสั่งนี้ เป็นแถวในคิวส่งออกของแต่ละการเชื่อมต่อที่รับเหตุการณ์นั้น (ไม่ส่งกลับไปหาผู้ที่เป็นต้นทางของการเปลี่ยนแปลง) */
function outboxFor(db, events, source) {
  if (!events.length || !featureOn(db, 'webhooks') || adapterVersion < 4) return { ops: [], rows: [] };
  const ops = [], rows = [];
  const at = now();
  for (const hook of db.hooks) {
    if (!hook.enabled) continue;
    for (const ev of events) {
      if (!hook.events.includes(ev.type)) continue;
      // กัน "สะท้อนกลับ": การเปลี่ยนแปลงที่แอปนี้ส่งเข้ามาทางกุญแจ API ดอกนั้น ไม่ส่งกลับไปให้แอปเดิม
      if (hook.ignoreKeyId && source === `api:${hook.ignoreKeyId}`) continue;
      const id = crypto.randomUUID();
      const body = JSON.stringify({ requestId: id, ...ev.data });
      ops.push({ op: 'append', sheet: 'outbox', rows: [[id, at.date, at.time, hook.id, hook.name, ev.type, body, WAITING, 0, '', '', source]] });
      rows.push({ id, hook, type: ev.type, body, attempts: 0 });
    }
  }
  return { ops, rows };
}

const emit = (events, type, data) => { if (events) events.push({ type, data }); };
/** แจ้งเตือนเป็นข้อความหนึ่งบรรทัดพร้อมข้อมูลประกอบ ส่งเฉพาะเมื่อเปิดฟีเจอร์แจ้งเตือน */
const alert = (events, db, type, message, fields) => { if (featureOn(db, 'alerts')) emit(events, type, { alerts: [{ type, text: message, ...fields }] }); };

/** หลังบันทึกสำเร็จ ส่งเหตุการณ์ที่เพิ่งเข้าคิวไปปลายทางทันที (หลังตอบผู้ใช้แล้ว) ถ้าส่งไม่สำเร็จ Cron จะลองใหม่ให้ */
async function afterCommit(entry, env, ctx) {
  if (!entry.deliver || !entry.deliver.length) return;
  const pending = deliverRows(env, entry.deliver).catch((err) => console.error('deliver failed: ' + (err && err.message)));
  if (ctx && ctx.waitUntil) ctx.waitUntil(pending); else await pending;
}

async function postHook(env, hook, type, body, id) {
  const secret = await hookSecret(env, hook);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const path = (HOOK_EVENTS.find((e) => e.key === type) || {}).path || '';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  const started = Date.now();
  try {
    const res = await fetch(hook.url, {
      method: 'POST', redirect: 'manual', signal: controller.signal,
      headers: {
        'Content-Type': 'application/json', 'User-Agent': 'wrbl-webhook/1', 'X-WRBL-Event': type, 'X-WRBL-Path': path,
        'X-WRBL-Delivery': id, 'X-WRBL-Timestamp': timestamp, 'X-WRBL-Signature': await signBody(secret, timestamp, body)
      },
      body
    });
    return { ok: res.status >= 200 && res.status < 300, status: res.status, ms: Date.now() - started, message: res.status >= 200 && res.status < 300 ? 'สำเร็จ' : (res.status >= 300 && res.status < 400 ? 'ปลายทางตอบเปลี่ยนเส้นทาง (ไม่ตาม)' : 'ปลายทางตอบผิดพลาด') };
  } catch (err) {
    return { ok: false, status: 0, ms: Date.now() - started, message: err && err.name === 'AbortError' ? 'ปลายทางไม่ตอบใน 10 วินาที' : 'เชื่อมต่อปลายทางไม่ได้' };
  } finally { clearTimeout(timer); }
}

/** ส่งหนึ่งแถว แล้วบันทึกผลลงคิว สำเร็จก็จบ ไม่สำเร็จก็นัดส่งใหม่ตามลำดับเวลา (1, 5, 15 นาที ... สูงสุด 8 ครั้ง) */
async function deliverRow(env, row) {
  const result = row.hook.enabled === false ? { ok: false, status: 0, message: 'การเชื่อมต่อนี้ปิดอยู่' } : await postHook(env, row.hook, row.type, row.body, row.id);
  const attempts = row.attempts + 1;
  const status = result.ok ? SENT : attempts >= MAX_ATTEMPTS ? FAILED : WAITING;
  const next = status === WAITING ? tzStamp(Date.now() + BACKOFF_MINUTES[Math.min(attempts - 1, BACKOFF_MINUTES.length - 1)] * 60000) : '';
  try {
    await store(env, { op: 'commit', ops: [{ op: 'update', sheet: 'outbox', where: [['รหัสการส่ง (UUID)', '=', row.id]],
      values: { 'สถานะ': status, 'ครั้งที่ส่ง': attempts, 'ส่งครั้งต่อไป': next, 'ผลล่าสุด': text(`${result.status || '-'} ${result.message}`, 120) } }] });
  } catch (err) { console.error('outbox update failed: ' + (err.userMessage || err.message)); }
  return { ...result, attempts, status };
}

async function deliverRows(env, rows) {
  for (const row of rows) await deliverRow(env, row);
}

/** รันทุก 5 นาทีจาก Cron Trigger: ส่งรายการที่ถึงเวลาส่งใหม่ */
async function runDue(env) {
  if (!env.APPS_SCRIPT_URL || !env.API_SECRET) return 0;
  const db = await readDb(env, {});
  if (adapterVersion < 4 || !featureOn(db, 'webhooks')) return 0;
  const waiting = await store(env, { op: 'query', sheet: 'outbox', where: [['สถานะ', '=', WAITING]], limit: 50 });
  const nowStamp = tzStamp();
  const due = waiting.rows.map(({ cells: c }) => ({ id: String(c[0]), hook: db.hooks.find((h) => h.id === String(c[3])), type: String(c[5]), body: String(c[6]), attempts: Number(c[8]) || 0, next: String(c[9]) }))
    .filter((r) => (!r.next || r.next <= nowStamp));
  let sent = 0;
  for (const row of due) {
    if (!row.hook) { await store(env, { op: 'commit', ops: [{ op: 'update', sheet: 'outbox', where: [['รหัสการส่ง (UUID)', '=', row.id]], values: { 'สถานะ': FAILED, 'ผลล่าสุด': 'การเชื่อมต่อนี้ถูกลบแล้ว', 'ส่งครั้งต่อไป': '' } }] }); continue; }
    if ((await deliverRow(env, row)).ok) sent++;
  }
  return sent;
}

/* ----- คำสั่งของผู้ดูแลระบบ ----- */

function listHooks(data, { db, user }) { adminOnly(user); return hooksReply(db.hooks); }

async function createHook(data, { db, user, ops, env }) {
  adminOnly(user);
  needFeature(db, 'webhooks');
  if (db.hooks.length >= MAX_HOOKS) fail(`สร้างได้ไม่เกิน ${MAX_HOOKS} การเชื่อมต่อ`);
  const name = required(text(data.name, 40), 'กรุณาตั้งชื่อการเชื่อมต่อ เช่น ระบบสต็อกกลาง');
  if (db.hooks.some((h) => h.name === name)) fail(`มีการเชื่อมต่อชื่อ "${name}" อยู่แล้ว`);
  const events = [...new Set((Array.isArray(data.events) ? data.events : []).filter((e) => HOOK_KEYS.includes(e)))];
  if (!events.length) fail('กรุณาเลือกข้อมูลที่จะส่งอย่างน้อย 1 อย่าง');
  const ignoreKeyId = data.ignoreKeyId ? checkKeyRef(db, data.ignoreKeyId) : '';
  const hook = { id: crypto.randomUUID().slice(0, 8), name, url: checkHookUrl(data.url), events, ignoreKeyId, enabled: true, secretVersion: 1, created: now().date, createdBy: user.name };
  ops.push({ op: 'setProp', key: 'hook:' + hook.id, value: JSON.stringify(hook) }, auditOp(user, 'สร้างการเชื่อมต่อแอปอื่น', `${name} / ${new URL(hook.url).hostname} / ${events.join(',')}`));
  return { ...hooksReply([...db.hooks, hook]), id: hook.id, name, secret: await hookSecret(env, hook) };
}

function checkKeyRef(db, id) {
  if (!db.keys.some((k) => k.id === String(id))) fail('ไม่พบกุญแจ API ที่เลือก');
  return String(id);
}

async function updateHook(data, { db, user, ops, env }) {
  adminOnly(user);
  const old = db.hooks.find((h) => h.id === String(data.id)) || fail('ไม่พบการเชื่อมต่อนี้');
  const next = { ...old };
  if (data.name !== undefined) {
    next.name = required(text(data.name, 40), 'กรุณาตั้งชื่อการเชื่อมต่อ');
    if (db.hooks.some((h) => h.id !== old.id && h.name === next.name)) fail(`มีการเชื่อมต่อชื่อ "${next.name}" อยู่แล้ว`);
  }
  if (data.url !== undefined) next.url = checkHookUrl(data.url);
  if (data.events !== undefined) {
    next.events = [...new Set((Array.isArray(data.events) ? data.events : []).filter((e) => HOOK_KEYS.includes(e)))];
    if (!next.events.length) fail('กรุณาเลือกข้อมูลที่จะส่งอย่างน้อย 1 อย่าง');
  }
  if (data.ignoreKeyId !== undefined) next.ignoreKeyId = data.ignoreKeyId ? checkKeyRef(db, data.ignoreKeyId) : '';
  if (data.enabled !== undefined) next.enabled = data.enabled === true;
  const rotated = data.rotateSecret === true;
  if (rotated) next.secretVersion = (old.secretVersion || 1) + 1;
  ops.push({ op: 'setProp', key: 'hook:' + old.id, value: JSON.stringify(next) },
    auditOp(user, 'แก้การเชื่อมต่อแอปอื่น', `${old.name}${next.enabled !== old.enabled ? (next.enabled ? ' / เปิด' : ' / ปิด') : ''}${rotated ? ' / เปลี่ยนความลับ' : ''}`));
  return { ...hooksReply(db.hooks.map((h) => (h.id === old.id ? next : h))), ...(rotated ? { secret: await hookSecret(env, next), id: old.id, name: next.name } : {}) };
}

function deleteHook(data, { db, user, ops }) {
  adminOnly(user);
  const old = db.hooks.find((h) => h.id === String(data.id)) || fail('ไม่พบการเชื่อมต่อนี้');
  ops.push({ op: 'delProp', key: 'hook:' + old.id }, auditOp(user, 'ลบการเชื่อมต่อแอปอื่น', old.name));
  return hooksReply(db.hooks.filter((h) => h.id !== old.id));
}

/** ส่งข้อความทดสอบไปปลายทางทันที ไม่เข้าคิว ใช้ตรวจว่าลิงก์และการตรวจลายเซ็นฝั่งปลายทางถูกต้อง */
async function testHook(data, { db, user, env }) {
  adminOnly(user);
  const hook = db.hooks.find((h) => h.id === String(data.id)) || fail('ไม่พบการเชื่อมต่อนี้');
  const id = crypto.randomUUID();
  const r = await postHook(env, hook, 'ping', JSON.stringify({ requestId: id, ping: true, hook: hook.name }), id);
  return { ok: r.ok, status: r.status, ms: r.ms, message: r.message };
}

async function listDeliveries(data, { user, env }) {
  adminOnly(user);
  const where = data.hookId ? [['รหัสการเชื่อมต่อ', '=', String(data.hookId)]] : [];
  const found = await store(env, { op: 'query', sheet: 'outbox', where, order: 'desc', limit: Math.min(Number(data.limit) || 50, 200) });
  return { total: found.total, rows: found.rows.map(({ cells: c }) => ({ id: String(c[0]), date: String(c[1]), time: String(c[2]), hookId: String(c[3]), hook: String(c[4]), type: String(c[5]), status: String(c[7]), attempts: Number(c[8]) || 0, next: String(c[9]), result: String(c[10]), source: String(c[11]) })) };
}

/** ส่งซ้ำทันทีสำหรับรายการที่ล้มเหลวหรือรออยู่ (เช่น หลังแก้ปัญหาที่ปลายทางแล้ว) */
async function retryDelivery(data, { db, user, env }) {
  adminOnly(user);
  const found = await store(env, { op: 'query', sheet: 'outbox', where: [['รหัสการส่ง (UUID)', '=', String(data.id)]], limit: 1 });
  if (!found.rows.length) fail('ไม่พบรายการนี้');
  const c = found.rows[0].cells;
  if (String(c[7]) === SENT) fail('รายการนี้ส่งสำเร็จไปแล้ว');
  const hook = db.hooks.find((h) => h.id === String(c[3])) || fail('การเชื่อมต่อของรายการนี้ถูกลบแล้ว');
  const r = await deliverRow(env, { id: String(c[0]), hook, type: String(c[5]), body: String(c[6]), attempts: Math.min(Number(c[8]) || 0, MAX_ATTEMPTS - 1) });
  return { ok: r.ok, status: r.status, message: r.message, state: r.status === 0 ? r.message : r.status, outcome: r.ok ? SENT : WAITING };
}

/* ---------- ฐานข้อมูลหลัก SQLite และสำเนา Google Sheets ---------- */

const SQLITE_ERRORS = {
  already: 'ใช้ SQLite เป็นฐานข้อมูลหลักอยู่แล้ว',
  'not-primary': 'ยังใช้ Google Sheets เป็นฐานข้อมูลหลักอยู่',
  'script-unreachable': 'เชื่อมต่อ Apps Script ไม่ได้ ลองใหม่อีกครั้ง',
  pending: 'ยังมีรายการรอส่งไป Google Sheets',
  nothing: 'ไม่มีรายการที่ติดค้าง'
};

function sqliteStatus(data, { env, user }) {
  adminOnly(user);
  if (!env.DB) return { available: false };
  return callStore(env, { op: 'sqlStatus' }).then((r) => ({ available: true, ...r.data }));
}

/** คำสั่งของผู้ดูแลต่อฐานข้อมูลหลัก ผลลัพธ์เป็นข้อความอ่านได้ ไม่ทำให้ระบบขัดข้องเมื่อไม่สำเร็จ */
async function sqliteCommand({ env, user }, op, label) {
  adminOnly(user);
  if (!env.DB) fail('ยังไม่ได้ผูก Durable Object (DB) ใน Cloudflare ดูขั้นตอนใน README');
  const reply = await callStore(env, { op });
  if (!reply.ok) fail(`${label}ไม่สำเร็จ: ${reply.message || SQLITE_ERRORS[reply.error] || reply.error}`);
  return { available: true, ...reply.data };
}

/* ---------- อัปเดตโค้ด Apps Script อัตโนมัติ ---------- */

const LOCK_KEY = 'scriptsync';
const SETTING_NAMES = { GOOGLE_CLIENT_ID: 'GOOGLE_CLIENT_ID (ใน Cloudflare)', GOOGLE_CLIENT_SECRET: 'GOOGLE_CLIENT_SECRET (ใน Cloudflare)', GOOGLE_REFRESH_TOKEN: 'การเชื่อมบัญชี Google', APPS_SCRIPT_ID: 'Script ID', APPS_SCRIPT_DEPLOYMENT_ID: 'Deployment ID (อ่านจากที่อยู่เว็บแอปไม่ได้ ใส่เองในหน้านี้)' };
const LOCK_STALE_MS = 5 * 60 * 1000;
let lastScriptCheck = 0;

const lockBusy = (db) => Boolean(db.scriptLock && Date.now() - Number(db.scriptLock.at || 0) < LOCK_STALE_MS);

/** บันทึกเหตุการณ์ของระบบเองลงบันทึกทุกคำขอ (ผู้ใช้ = system) */
async function logSystem(env, action, outcome, detail) {
  await writeLog(env, { id: crypto.randomUUID(), ip: '', action, user: 'system', role: 'system', outcome, detail: text(detail, 300), note: '', reason: '', requestId: '', txnUid: '' });
}

const googleMessage = (err) => (err instanceof GoogleError ? err.message : 'อัปเดตไม่สำเร็จ: ' + ((err && (err.userMessage || err.message)) || 'ไม่ทราบสาเหตุ'));

/** อัปเดตสคริปต์หนึ่งรอบ มีกุญแจกันทำซ้อน คืนผลเป็นข้อความที่เจ้าของอ่านได้ ไม่โยนข้อผิดพลาดของ Google ออกไป */
/** ค่าที่ใช้คุยกับ Google: ตัวแปรใน Cloudflare ถ้ามี ไม่งั้นใช้ที่เชื่อมจากหน้าเว็บ (refresh token ถอดรหัสด้วย API_SECRET) รหัส deployment อ่านจากที่อยู่เว็บแอป */
async function scriptEnv(env, db) {
  const auth = db.googleAuth;
  const token = env.GOOGLE_REFRESH_TOKEN || (auth && auth.sealed ? await link.open(env.API_SECRET, auth.sealed) : '');
  return { ...env, GOOGLE_REFRESH_TOKEN: token, APPS_SCRIPT_ID: env.APPS_SCRIPT_ID || (auth && auth.scriptId) || '', APPS_SCRIPT_DEPLOYMENT_ID: env.APPS_SCRIPT_DEPLOYMENT_ID || (auth && auth.deploymentId) || link.deploymentIdOf(env.APPS_SCRIPT_URL) };
}

async function runScriptSync(rawEnv, db, { force = false, by = 'system' } = {}) {
  const env = await scriptEnv(rawEnv, db);
  const missing = missingSettings(env);
  if (missing.length) return { status: 'not-configured', missing, message: 'ยังตั้งค่าไม่ครบ: ' + missing.map((k) => SETTING_NAMES[k] || k).join(', ') };
  if (lockBusy(db)) return { status: 'busy', message: 'กำลังอัปเดตอยู่ รอสักครู่แล้วดูสถานะอีกครั้ง' };
  await store(env, { op: 'commit', ops: [{ op: 'setProp', key: LOCK_KEY, value: JSON.stringify({ at: Date.now(), by }) }] });
  try {
    const result = await updateScript(env, {
      force,
      verify: async () => (await store(env, { op: 'scriptInfo' })).adapter, // ถามสคริปต์จริง ไม่ใช่ฐานข้อมูลหลัก
      wait: (ms) => new Promise((r) => setTimeout(r, env.SCRIPT_VERIFY_WAIT_MS !== undefined ? Number(env.SCRIPT_VERIFY_WAIT_MS) : ms))
    });
    if (result.status !== 'current') await logSystem(env, 'อัปเดต Apps Script', result.status === 'updated' ? 'สำเร็จ' : 'ย้อนกลับ', `${by}: เวอร์ชัน ${result.from} -> ${result.to}, adapter ${result.adapter}${result.message ? ', ' + result.message : ''}`);
    return result;
  } catch (err) {
    const message = googleMessage(err);
    await logSystem(env, 'อัปเดต Apps Script', 'ล้มเหลว', `${by}: ${message}`);
    return { status: 'error', message };
  } finally {
    await store(env, { op: 'commit', ops: [{ op: 'delProp', key: LOCK_KEY }] }).catch(() => {});
  }
}

async function scriptStatus(data, { env: rawEnv, db, user }) {
  adminOnly(user);
  const env = await scriptEnv(rawEnv, db);
  const missing = missingSettings(env);
  const base = { enabled: featureOn(db, 'autoUpdate'), configured: !missing.length, missing, required: SCRIPT_SETTINGS,
    needsClient: !(rawEnv.GOOGLE_CLIENT_ID && rawEnv.GOOGLE_CLIENT_SECRET), connected: Boolean(env.GOOGLE_REFRESH_TOKEN && env.APPS_SCRIPT_ID), connectedBy: db.googleAuth ? db.googleAuth.by : '', latest: { adapter: SCRIPT_ADAPTER, marker: marker() }, running: Number(db.adapter) || 0, busy: lockBusy(db) };
  if (missing.length) return base;
  try { return { ...base, deployed: await deployedStatus(env) }; } catch (err) { return { ...base, error: googleMessage(err) }; }
}

async function syncScript(data, { env, db, user }) {
  adminOnly(user);
  const result = await runScriptSync(env, db, { force: data.force === true, by: user.name });
  if (result.status === 'error') fail(result.message);
  return result;
}

/** เรียกจาก Cron: ตรวจทุก SCRIPT_CHECK_MINUTES นาที (ค่าเริ่มต้น 30) แล้วอัปเดตถ้ายังไม่ใช่รุ่นล่าสุด */
async function autoUpdateScript(env) {
  if (!env.APPS_SCRIPT_URL || !env.API_SECRET || !env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) return 'skip';
  const every = (env.SCRIPT_CHECK_MINUTES !== undefined ? Number(env.SCRIPT_CHECK_MINUTES) : 30) * 60000;
  if (Date.now() - lastScriptCheck < every) return 'throttled';
  lastScriptCheck = Date.now();
  const db = await readDb(env, {});
  if (!featureOn(db, 'autoUpdate')) return 'off';
  return (await runScriptSync(env, db, { by: 'system' })).status; // ถ้ายังไม่ได้เชื่อมบัญชี Google ผลคือ not-configured และไม่แตะอะไร
}

/** ผู้ดูแลกดเชื่อมบัญชี Google: คืนลิงก์ไปหน้าอนุญาตของ Google (state ลงลายเซ็น หมดอายุ 10 นาที) */
async function googleConnect(data, { env, user }) {
  adminOnly(user);
  if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) fail('ยังไม่ได้ใส่ GOOGLE_CLIENT_ID และ GOOGLE_CLIENT_SECRET ใน Cloudflare (ดูขั้นตอนใน README)');
  const scriptId = String(data.scriptId || '').trim();
  if (!/^[\w-]{20,100}$/.test(scriptId)) fail('Script ID ไม่ถูกต้อง (ดูที่ Apps Script > Project Settings > IDs)');
  let origin;
  try { const u = new URL(String(data.origin || '')); if (u.protocol !== 'https:') throw new Error(); origin = u.origin; } catch { fail('เปิดหน้าเว็บผ่าน https เท่านั้น'); }
  const deploymentId = String(data.deploymentId || '').trim();
  if (deploymentId && !link.validDeploymentId(deploymentId)) fail('Deployment ID ไม่ถูกต้อง (ดูที่ Deploy > Manage deployments)');
  const redirect = origin + link.CALLBACK_PATH;
  const state = await link.signState(env.API_SECRET, { scriptId, user: user.name, ...(deploymentId ? { deploymentId } : {}) });
  return { url: link.authUrl({ clientId: env.GOOGLE_CLIENT_ID, redirect, state }), redirect };
}

/** ใส่หรือแก้ Deployment ID ของบัญชีที่เชื่อมไว้แล้ว (ใช้เมื่อระบบอ่านจากที่อยู่เว็บแอปไม่ได้) ไม่ต้องเชื่อมบัญชีใหม่ */
function googleSaveSettings(data, { db, user, ops }) {
  adminOnly(user);
  if (!db.googleAuth) fail('ยังไม่ได้เชื่อมบัญชี Google');
  const deploymentId = String(data.deploymentId || '').trim();
  if (!link.validDeploymentId(deploymentId)) fail('Deployment ID ไม่ถูกต้อง (ดูที่ Deploy > Manage deployments)');
  ops.push({ op: 'setProp', key: 'google:auth', value: JSON.stringify({ ...db.googleAuth, deploymentId }) }, auditOp(user, 'ตั้ง Deployment ID ของ Apps Script', ''));
  return { saved: true };
}

function googleDisconnect(data, { user, ops }) {
  adminOnly(user);
  ops.push({ op: 'delProp', key: 'google:auth' }, auditOp(user, 'ยกเลิกการเชื่อมบัญชี Google', ''));
  return { disconnected: true };
}

const htmlPage = (title, message) => new Response(`<!doctype html><html lang="th"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><body style="font-family:sans-serif;max-width:32rem;margin:2rem auto;padding:0 1rem"><h1>${title}</h1><p>${message.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c])}</p><p><a href="/">กลับไปหน้าเว็บ</a></p></body></html>`,
  { status: 200, headers: { ...SAFE_HEADERS, 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'" } });

/** Google ส่งผู้ดูแลกลับมาที่นี่พร้อม code แลกเป็น refresh token แล้วเก็บแบบเข้ารหัส (ไม่แสดงและไม่บันทึก token ที่ไหนเลย) */
async function googleCallback(request, env) {
  const url = new URL(request.url);
  try {
    if (!env.APPS_SCRIPT_URL || !env.API_SECRET || !env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) throw new Error('ยังตั้งค่าระบบไม่ครบ');
    const state = await link.readState(env.API_SECRET, url.searchParams.get('state'));
    if (!state) throw new Error('ลิงก์หมดอายุหรือไม่ถูกต้อง กลับไปกดเชื่อมบัญชี Google ใหม่');
    if (url.searchParams.get('error') || !url.searchParams.get('code')) throw new Error('Google ไม่ได้อนุญาต: ' + (url.searchParams.get('error') || 'ไม่ได้รับรหัส'));
    // ผู้ที่กดเชื่อมต้องยังเป็นผู้ดูแลระบบอยู่ ณ ตอนนี้ (ถ้าถูกลดสิทธิ์หรือลบระหว่างทาง ไม่เก็บอะไร)
    const who = (await readDb(env, {})).users.find((u) => u.name === state.user);
    if (!who || !isAdmin(who)) throw new Error('เฉพาะผู้ดูแลระบบเท่านั้นที่เชื่อมบัญชี Google ได้');
    const token = await link.exchangeCode({ clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET, code: url.searchParams.get('code'), redirect: url.origin + link.CALLBACK_PATH });
    const record = { scriptId: state.scriptId, ...(state.deploymentId ? { deploymentId: state.deploymentId } : {}), sealed: await link.seal(env.API_SECRET, token), by: state.user, at: now().date };
    await store(env, { op: 'commit', ops: [{ op: 'setProp', key: 'google:auth', value: JSON.stringify(record) }] });
    await logSystem(env, 'เชื่อมบัญชี Google', 'สำเร็จ', `โดย ${state.user}`);
    return htmlPage('เชื่อมบัญชี Google แล้ว', 'ระบบจะอัปเดต Apps Script ให้เอง กลับไปที่เว็บ เมนูบัญชี > อัปเดต Apps Script แล้วกดอัปเดตตอนนี้ได้เลย');
  } catch (err) {
    await logSystem(env, 'เชื่อมบัญชี Google', 'ล้มเหลว', (err && err.message) || '').catch(() => {});
    return htmlPage('เชื่อมบัญชี Google ไม่สำเร็จ', (err && (err.userMessage || err.message)) || 'ไม่ทราบสาเหตุ');
  }
}

/* ---------- เปิด/ปิดฟีเจอร์ (ผู้ดูแลระบบ) ---------- */

// ฟีเจอร์ที่ผู้ดูแลระบบเปิดปิดได้ ค่าเริ่มต้นเปิดทั้งหมด ปิดแล้วทั้งหน้าเว็บ API และคำสั่งฝั่งเซิร์ฟเวอร์ใช้ไม่ได้ ข้อมูลเดิมยังอยู่ครบ
const FEATURES = [
  { key: 'savings', label: 'เงินฝากสมาชิก', description: 'ฝากเงิน ถอนเงิน และยอดเงินฝากของสมาชิก' },
  { key: 'shares', label: 'หุ้นและเงินหุ้น', description: 'ซื้อหุ้น ขอคืนหุ้น อนุมัติคืนหุ้น และกล่องเงินหุ้น' },
  { key: 'shop', label: 'ร้านค้า', description: 'สินค้า สต็อก การขาย ทั้งหน้าเว็บและ API' },
  { key: 'api', label: 'API สำหรับระบบภายนอก', description: 'ให้โปรแกรมหรืออุปกรณ์ส่งข้อมูลเข้าระบบด้วยกุญแจ API' },
  { key: 'webhooks', label: 'ส่งข้อมูลไปแอปอื่น', description: 'ส่งการเปลี่ยนแปลงสินค้า สต็อก และการขายไปยังแอปอื่นโดยอัตโนมัติ (รูปแบบเดียวกับ API ขาเข้า)' },
  { key: 'requisition', label: 'เบิกเงิน', description: 'ขอเบิกเงินจากกล่องเงินร้านค้า ต้องมีอีกคนอนุมัติก่อนจ่าย' },
  { key: 'export', label: 'ส่งออกข้อมูล (CSV)', description: 'ดาวน์โหลดสมาชิก รายการเงิน และการปิดยอดเป็นไฟล์ไว้สำรองหรือเปิดในโปรแกรมตาราง' },
  { key: 'statement', label: 'ใบสรุปบัญชีสมาชิก', description: 'หน้าสรุปรายการและยอดคงเหลือของสมาชิกแต่ละคน พิมพ์ได้' },
  { key: 'denominations', label: 'นับเงินตามชนิดธนบัตรและเหรียญ', description: 'ตอนปิดยอดกรอกจำนวนแบงก์และเหรียญแต่ละชนิด ระบบรวมยอดและเก็บรายละเอียดไว้' },
  { key: 'yearEnd', label: 'เครื่องมือปลายปี', description: 'นำเข้ารายชื่อสมาชิก เลื่อนชั้นทั้งห้อง และปิดบัญชีสมาชิกที่จบการศึกษา' },
  { key: 'requisitionClearing', label: 'เคลียร์เงินเบิก', description: 'หลังเบิกเงินไปใช้ ให้อีกคนบันทึกยอดใช้จริงและรับเงินทอนคืนเข้ากล่องเงินร้านค้า' },
  { key: 'shareChart', label: 'สัดส่วนการถือหุ้น', description: 'ในรายงาน แสดงสัดส่วนหุ้นของสมาชิกแต่ละคนเป็นเปอร์เซ็นต์' },
  { key: 'dayReport', label: 'สรุปประจำวัน (พิมพ์)', description: 'หน้าสรุปยอดขาย รายรับรายจ่าย เบิกเงิน และการปิดยอดของวันหนึ่ง พิมพ์ให้ครูหรือคณะกรรมการดูได้' },
  { key: 'reorderList', label: 'รายการสินค้าที่ต้องสั่งซื้อ', description: 'รายการสินค้าที่ถึงจุดสั่งซื้อ พร้อมจำนวนที่แนะนำ พิมพ์ไปซื้อของได้' },
  { key: 'profit', label: 'ต้นทุนและกำไรโดยประมาณ', description: 'ตั้งต้นทุนต่อหน่วยของสินค้า และดูกำไรโดยประมาณของร้านในรายงานรายเดือน' },
  { key: 'discounts', label: 'ส่วนลดตอนขาย', description: 'ผู้มีสิทธิ์ให้ส่วนลดเป็นจำนวนเงินในบิลหน้าร้าน' },
  { key: 'alerts', label: 'แจ้งเตือนไปแอปอื่น', description: 'ส่งข้อความแจ้งเตือนเมื่อมีคำขอรออนุมัติหรือสินค้าถึงจุดสั่งซื้อ ผ่านการเชื่อมต่อแอปอื่น (เลือกชนิดแจ้งเตือนที่การเชื่อมต่อนั้น)' },
  { key: 'sessions', label: 'การเข้าใช้งานและออกจากระบบทุกเครื่อง', description: 'ดูเวลาเข้าใช้ล่าสุดของแต่ละคน และบังคับออกจากระบบทุกเครื่องหรือเฉพาะบางคน' },
  { key: 'autoUpdate', label: 'อัปเดต Apps Script อัตโนมัติ', description: 'ระบบอัปเดตโค้ด Apps Script ให้เองเมื่อมีรุ่นใหม่ (ต้องตั้งค่าบัญชี Google ก่อน ดูใน README)' },
  { key: 'memberLogin', label: 'สมาชิกเข้าดูข้อมูลตัวเอง', description: 'สมาชิกเข้าสู่ระบบเพื่อดูยอดและรายการของตัวเอง (ผู้ใช้ที่ทำงานได้ไม่ถูกกระทบ)' }
];
const MEMBER_LOGIN_OFF = 'ขณะนี้ปิดไม่ให้สมาชิกเข้าดูข้อมูล กรุณาสอบถามผู้ดูแลระบบ';

const featureOn = (db, key) => !(db.features && db.features.get(key) === false);

function needFeature(db, key) {
  if (!featureOn(db, key)) fail(`ฟีเจอร์ "${FEATURES.find((f) => f.key === key).label}" ถูกปิดใช้งานอยู่ ให้ผู้ดูแลระบบเปิดที่เมนูบัญชี > เปิด-ปิดฟีเจอร์`, 'FEATURE_OFF');
}

const featuresReply = (db) => ({ features: FEATURES.map((f) => ({ ...f, enabled: featureOn(db, f.key) })) });

function setFeature(data, { db, user, ops }) {
  adminOnly(user);
  const feature = FEATURES.find((f) => f.key === String(data.key)) || fail('ไม่รู้จักฟีเจอร์นี้');
  const enabled = data.enabled === true;
  // ปิดฟีเจอร์ที่ยังมีเงินหรือหุ้นค้างอยู่ไม่ได้ ไม่เช่นนั้นยอดเหล่านั้นจะเหลือค้างโดยไม่มีทางจัดการ
  if (!enabled) {
    if (feature.key === 'savings' && sum(db.txns, 'savings') !== 0) fail('ยังมีเงินฝากของสมาชิกอยู่ ต้องถอนให้หมดก่อนจึงจะปิดได้');
    if (feature.key === 'shares') {
      if (sum(db.txns, 'shares') !== 0) fail('ยังมีหุ้นของสมาชิกอยู่ ต้องคืนหุ้นให้หมดก่อนจึงจะปิดได้');
      if (cashIn(db.txns, 'shares') !== 0) fail('เงินในกล่องเงินหุ้นยังไม่เป็นศูนย์ ต้องจัดการให้เหลือศูนย์ก่อนจึงจะปิดได้');
      if (refundsOf(db).some((r) => r.status === REFUND_PENDING)) fail('ยังมีคำขอคืนหุ้นรออนุมัติ ต้องจัดการให้เสร็จก่อนจึงจะปิดได้');
    }
    if (feature.key === 'requisition' && requisitionsOf(db).some((r) => r.status === REFUND_PENDING)) fail('ยังมีคำขอเบิกเงินรออนุมัติ ต้องจัดการให้เสร็จก่อนจึงจะปิดได้');
  }
  ops.push({ op: 'setProp', key: 'feature:' + feature.key, value: JSON.stringify({ key: feature.key, enabled, by: user.name, at: now().date }) },
    auditOp(user, enabled ? 'เปิดฟีเจอร์' : 'ปิดฟีเจอร์', feature.label));
  db.features.set(feature.key, enabled);
  return featuresReply(db);
}

/** ยกเลิกการขาย (รูปแบบเดียวกับที่ส่งออก): POST /v1/sales/void { requestId, voids: [{ externalId, reason }] } */
async function apiVoidSales(body, { db, ops, env, requestId, key, by, events }) {
  const voids = listOf(body, 'voids', MAX_SALES);
  const results = [];
  for (const [i, v] of voids.entries()) {
    const externalId = String(v && v.externalId !== undefined ? v.externalId : '');
    if (!/^[\w.-]{1,40}$/.test(externalId)) apiFail(400, `รายการที่ ${i + 1}: ต้องมี externalId`);
    // หาจาก externalId ที่ระบบนี้รับไว้ หรือจากรหัสรายการ (UUID) ที่ระบบนี้ส่งออกไป
    const sale = db.txns.find((x) => x.label === TYPES.sale.label && (x.requestId === `api:${key.id}:${externalId}` || x.uid === externalId));
    if (!sale) apiFail(404, `รายการที่ ${i + 1}: ไม่พบการขาย ${externalId}`);
    if (sale.voidedBy) { results.push({ externalId, no: sale.no, repeated: true }); continue; }
    const reason = text(v.reason, 100) || 'ยกเลิกจากระบบอื่น';
    try {
      const out = await voidTxn({ no: sale.no, reason }, { db, user: by, ops, env, requestId: `${requestId}:v${i}`, events });
      sale.voidedBy = out.no;
      results.push({ externalId, no: sale.no, voidedBy: out.no, uid: out.uid });
    } catch (err) {
      if (err.userMessage && !err.status) { err.status = 409; err.message = err.userMessage = `รายการที่ ${i + 1}: ${err.userMessage}`; }
      throw err;
    }
  }
  return { voids: results };
}

/* ---------- ร้านค้าที่หน้าเว็บ (ใช้ตรรกะเดียวกับ API ด้านบน) ---------- */

function needShop() {
  if (adapterVersion < 4) fail('ต้องอัปเดต Apps Script เป็นรุ่นล่าสุดก่อนจึงจะใช้ร้านค้าได้');
}

async function webInventory(data, ctx) {
  needShop();
  const out = await apiInventory({}, { ...ctx, url: new URL('https://x/?') });
  // คนขายเลือกสมาชิกใส่ในใบขายได้ จึงส่งเฉพาะชื่อและชั้น (ไม่มียอดเงิน)
  if (featureOn(ctx.db, 'profit') && ctx.perms.has('shop.products')) {
    const cost = new Map(productsOf(ctx.db).map((p) => [p.sku, p.cost]));
    out.products = out.products.map((p) => ({ ...p, cost: bahtNumber(cost.get(p.sku) || 0) }));
  }
  out.today = shiftToday(ctx.db, ctx.perms.has('cash.view'));
  out.members = ctx.perms.has('shop.sell') ? ctx.db.members.filter((m) => m.active).map((m) => ({ id: m.id, name: m.name, room: m.room })) : [];
  return out;
}

function webSell(data, ctx) {
  needShop();
  const lines = Array.isArray(data.lines) ? data.lines : [];
  if (data.discount && !ctx.perms.has('shop.discount')) fail(NO_PERM);
  return apiSales({ sales: [{ lines, memberId: data.memberId || undefined, payment: data.payment, discount: data.discount }] }, { ...ctx, key: { id: 'web' }, by: { name: ctx.user.name } });
}

function webStock(data, ctx) {
  needShop();
  return apiStock(data, { ...ctx, by: { name: ctx.user.name }, canPay: ctx.perms.has('txn.expense') });
}

function webProducts(data, ctx) {
  needShop();
  return apiProducts(data, { ...ctx, by: { name: ctx.user.name } });
}
