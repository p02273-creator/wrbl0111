/**
 * ระบบการเงินสหกรณ์โรงเรียน: ส่วนที่อยู่ใน Google Sheets
 *
 * ติดตั้ง: เปิด Google Sheets > ส่วนขยาย > Apps Script วางไฟล์นี้ แล้วเรียกใช้ฟังก์ชัน setup หนึ่งครั้ง
 * ลืม PIN ของครูผู้ดูแล: เรียกใช้ฟังก์ชัน newSetupCode แล้วนำรหัสไปตั้งผู้ดูแลใหม่ในหน้าเว็บ
 */

var TZ = 'Asia/Bangkok';
var SESSION_SECONDS = 6 * 60 * 60;
var MAX_FAILS = 5;
var LOCKOUT_SECONDS = 15 * 60;
var MAX_BAHT = 1000000;

var SHEETS = {
  members: { name: 'สมาชิก', head: ['รหัส', 'ชื่อ', 'ชั้น', 'สถานะ', 'วันที่สมัคร'], numeric: [] },
  txns: {
    name: 'รายการเงิน',
    head: ['เลขที่', 'วันที่', 'เวลา', 'ประเภท', 'รหัสสมาชิก', 'ชื่อ', 'จำนวนเงิน', 'หมายเหตุ', 'ผู้บันทึก',
      'ผลต่อเงินสด', 'ผลต่อเงินฝาก', 'ผลต่อหุ้น', 'ยกเลิกเลขที่', 'รหัสคำขอ'],
    numeric: [7, 10, 11, 12]
  },
  closings: {
    name: 'ปิดยอดรายวัน',
    head: ['วันที่', 'เวลา', 'ยอดตามระบบ', 'นับได้จริง', 'ผลต่าง', 'หมายเหตุ', 'ผู้ปิดยอด', 'สถานะ'],
    numeric: [3, 4, 5]
  },
  audit: { name: 'ประวัติการใช้งาน', head: ['วันที่', 'เวลา', 'ผู้ใช้', 'การกระทำ', 'รายละเอียด'], numeric: [] }
};

// cash / savings / shares คือทิศทางที่รายการแต่ละประเภทมีผลต่อยอดนั้น
var TYPES = {
  deposit: { label: 'ฝากเงิน', member: true, cash: 1, savings: 1, shares: 0 },
  withdraw: { label: 'ถอนเงิน', member: true, cash: -1, savings: -1, shares: 0 },
  buyShare: { label: 'ซื้อหุ้น', member: true, cash: 1, savings: 0, shares: 1 },
  refundShare: { label: 'คืนหุ้น', member: true, cash: -1, savings: 0, shares: -1 },
  income: { label: 'รายรับอื่น', member: false, cash: 1, savings: 0, shares: 0, note: true },
  expense: { label: 'รายจ่าย', member: false, cash: -1, savings: 0, shares: 0, note: true },
  opening: { label: 'เงินสดตั้งต้น', member: false, cash: 1, savings: 0, shares: 0, admin: true }
};
var VOID_LABEL = 'ยกเลิกรายการ';

var ACTIONS = {
  login: { fn: login_, open: true },
  createFirstAdmin: { fn: createFirstAdmin_, open: true },
  logout: { fn: logout_ },
  load: { fn: load_ },
  addTxn: { fn: addTxn_, write: true },
  closeDay: { fn: closeDay_, write: true },
  report: { fn: report_ },
  memberHistory: { fn: memberHistory_ },
  voidTxn: { fn: voidTxn_, admin: true, write: true },
  reopenDay: { fn: reopenDay_, admin: true, write: true },
  addMembers: { fn: addMembers_, admin: true, write: true },
  updateMember: { fn: updateMember_, admin: true, write: true },
  listUsers: { fn: listUsers_, admin: true },
  saveUser: { fn: saveUser_, admin: true, write: true },
  deleteUser: { fn: deleteUser_, admin: true, write: true }
};

/* ---------- ติดตั้ง ---------- */

function setup() {
  var book = SpreadsheetApp.getActiveSpreadsheet();
  PropertiesService.getScriptProperties().setProperty('sheetId', book.getId());
  book.setSpreadsheetTimeZone(TZ);
  Object.keys(SHEETS).forEach(function (key) {
    var def = SHEETS[key];
    if (book.getSheetByName(def.name)) return;
    var sheet = book.insertSheet(def.name);
    sheet.getRange(1, 1, sheet.getMaxRows(), def.head.length).setNumberFormat('@');
    def.numeric.forEach(function (col) {
      sheet.getRange(2, col, sheet.getMaxRows() - 1, 1).setNumberFormat('#,##0.00');
    });
    sheet.getRange(1, 1, 1, def.head.length).setValues([def.head]).setFontWeight('bold');
    sheet.setFrozenRows(1);
  });
  if (!book.getSheetByName('ยอดคงเหลือ')) {
    var sum = book.insertSheet('ยอดคงเหลือ');
    sum.getRange(1, 1, 1, 4).setValues([['รหัส', 'ชื่อ', 'เงินฝาก', 'หุ้น']]).setFontWeight('bold');
    sum.getRange('A2').setFormula("=ARRAYFORMULA('สมาชิก'!A2:B)");
    sum.getRange('C2').setFormula("=ARRAYFORMULA(IF('สมาชิก'!A2:A=\"\",\"\",SUMIF('รายการเงิน'!E2:E,'สมาชิก'!A2:A,'รายการเงิน'!K2:K)))");
    sum.getRange('D2').setFormula("=ARRAYFORMULA(IF('สมาชิก'!A2:A=\"\",\"\",SUMIF('รายการเงิน'!E2:E,'สมาชิก'!A2:A,'รายการเงิน'!L2:L)))");
    sum.setFrozenRows(1);
  }
  if (!allUsers_().length) return newSetupCode();
  console.log('ติดตั้งแล้ว และมีผู้ใช้อยู่แล้ว');
}

function newSetupCode() {
  var code = Utilities.getUuid().replace(/-/g, '').slice(0, 10).toUpperCase();
  PropertiesService.getScriptProperties().setProperty('setupCode', code);
  console.log('รหัสติดตั้ง (ใช้ได้ครั้งเดียว): ' + code);
  return code;
}

/* ---------- รับคำขอจากเว็บ ---------- */

function doGet() {
  return json_({ ok: true, data: 'ระบบสหกรณ์พร้อมใช้งาน' });
}

function doPost(e) {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) return json_({ ok: false, error: 'มีคนใช้งานพร้อมกันหลายคน กรุณาลองใหม่' });
  try {
    return json_({ ok: true, data: handle_(JSON.parse(e.postData.contents)) });
  } catch (err) {
    if (err.userMessage) return json_({ ok: false, error: err.userMessage, code: err.code || '' });
    console.error(err && err.stack || err);
    return json_({ ok: false, error: 'ระบบขัดข้อง กรุณาลองใหม่ หรือแจ้งครูผู้ดูแล' });
  } finally {
    SpreadsheetApp.flush();
    lock.releaseLock();
  }
}

function handle_(req) {
  var action = Object.prototype.hasOwnProperty.call(ACTIONS, req.action) ? ACTIONS[req.action] : null;
  if (!action) fail_('ไม่รู้จักคำสั่งนี้');
  var data = req.data || {};
  if (action.open) return action.fn(data);

  var user = userFromToken_(req.token);
  if (action.admin && user.role !== 'admin') fail_('เฉพาะครูผู้ดูแลเท่านั้น');
  if (!action.write) return action.fn(data, user, req);

  // กดซ้ำหรือเน็ตหลุดแล้วส่งใหม่ จะได้ผลเดิม ไม่บันทึกซ้ำ
  var id = String(req.requestId || '');
  if (!/^[\w-]{8,64}$/.test(id)) fail_('คำขอไม่สมบูรณ์ กรุณาเปิดหน้าเว็บใหม่');
  var cache = CacheService.getScriptCache();
  var key = 'req:' + user.name + ':' + id;
  var done = cache.get(key);
  if (done) return JSON.parse(done);
  var result = action.fn(data, user, req);
  cache.put(key, JSON.stringify(result), 3600);
  return result;
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function fail_(message, code) {
  var err = new Error(message);
  err.userMessage = message;
  err.code = code;
  throw err;
}

/* ---------- ผู้ใช้และ PIN (เก็บใน Script Properties ไม่อยู่ในตาราง) ---------- */

function props_() { return PropertiesService.getScriptProperties(); }

function getUser_(name) {
  var raw = props_().getProperty('user:' + name);
  return raw ? JSON.parse(raw) : null;
}

function allUsers_() {
  var all = props_().getProperties();
  return Object.keys(all).filter(function (k) { return k.indexOf('user:') === 0; })
    .map(function (k) { return JSON.parse(all[k]); });
}

function hashPin_(pin, salt) {
  var out = salt + pin;
  for (var i = 0; i < 100; i++) {
    out = Utilities.base64Encode(Utilities.computeHmacSha256Signature(out, salt));
  }
  return out;
}

function putUser_(name, role, pin) {
  if (!/^\d{6,12}$/.test(pin)) fail_('PIN ต้องเป็นตัวเลข 6 ถึง 12 หลัก');
  if (/^(\d)\1+$/.test(pin) || '01234567890123'.indexOf(pin) >= 0) fail_('PIN นี้เดาง่ายเกินไป กรุณาเปลี่ยน');
  var salt = Utilities.getUuid();
  var user = { name: name, role: role, salt: salt, hash: hashPin_(pin, salt) };
  props_().setProperty('user:' + name, JSON.stringify(user));
  return user;
}

function guard_(who, check) {
  var cache = CacheService.getScriptCache();
  var key = 'fail:' + who;
  var fails = Number(cache.get(key) || 0);
  if (fails >= MAX_FAILS) fail_('ใส่รหัสผิดหลายครั้ง กรุณารอ 15 นาที');
  if (check()) { cache.remove(key); return; }
  cache.put(key, String(fails + 1), LOCKOUT_SECONDS);
  fail_('ชื่อหรือรหัสไม่ถูกต้อง');
}

function login_(data) {
  var name = text_(data.name, 30);
  var user = getUser_(name);
  guard_(name, function () { return user && hashPin_(String(data.pin), user.salt) === user.hash; });
  audit_(user, 'เข้าสู่ระบบ', '');
  return session_(user);
}

function createFirstAdmin_(data) {
  var code = props_().getProperty('setupCode');
  guard_('#setup', function () { return code && String(data.code).trim().toUpperCase() === code; });
  var name = required_(text_(data.name, 30), 'กรุณาใส่ชื่อผู้ใช้');
  var user = putUser_(name, 'admin', String(data.pin));
  props_().deleteProperty('setupCode');
  audit_(user, 'ตั้งครูผู้ดูแล', name);
  return session_(user);
}

function session_(user) {
  var token = Utilities.getUuid() + Utilities.getUuid();
  CacheService.getScriptCache().put('token:' + token,
    JSON.stringify({ name: user.name, salt: user.salt }), SESSION_SECONDS);
  return { token: token, name: user.name, role: user.role };
}

function userFromToken_(token) {
  var raw = CacheService.getScriptCache().get('token:' + String(token || '').slice(0, 100));
  var saved = raw && JSON.parse(raw);
  var user = saved && getUser_(saved.name);
  // salt เปลี่ยนทุกครั้งที่ตั้ง PIN ใหม่ การเข้าสู่ระบบเดิมจึงใช้ไม่ได้ทันที
  if (!user || user.salt !== saved.salt) fail_('กรุณาเข้าสู่ระบบใหม่', 'LOGIN');
  return user;
}

function logout_(data, user, req) {
  CacheService.getScriptCache().remove('token:' + req.token);
  return true;
}

function listUsers_() {
  return allUsers_().map(function (u) { return { name: u.name, role: u.role }; });
}

function saveUser_(data, user) {
  var name = required_(text_(data.name, 30), 'กรุณาใส่ชื่อผู้ใช้');
  var role = data.role === 'admin' ? 'admin' : 'staff';
  if (name === user.name && role !== 'admin') fail_('ลดสิทธิ์ของตัวเองไม่ได้');
  putUser_(name, role, String(data.pin));
  audit_(user, 'ตั้งผู้ใช้', name + ' / ' + (role === 'admin' ? 'ครูผู้ดูแล' : 'เจ้าหน้าที่'));
  return listUsers_();
}

function deleteUser_(data, user) {
  var name = text_(data.name, 30);
  if (name === user.name) fail_('ลบบัญชีของตัวเองไม่ได้');
  if (!getUser_(name)) fail_('ไม่พบผู้ใช้นี้');
  props_().deleteProperty('user:' + name);
  audit_(user, 'ลบผู้ใช้', name);
  return listUsers_();
}

/* ---------- อ่านและเขียนตาราง ---------- */

function sheet_(key) {
  var id = props_().getProperty('sheetId');
  var sheet = id && SpreadsheetApp.openById(id).getSheetByName(SHEETS[key].name);
  if (!sheet) fail_('ยังไม่ได้ติดตั้ง หรือแผ่นงาน "' + SHEETS[key].name + '" ถูกเปลี่ยนชื่อ');
  return sheet;
}

function rows_(key) {
  var sheet = sheet_(key);
  var last = sheet.getLastRow();
  return last < 2 ? [] : sheet.getRange(2, 1, last - 1, SHEETS[key].head.length).getValues();
}

function append_(key, rows) {
  var sheet = sheet_(key);
  var start = sheet.getLastRow() + 1;
  var def = SHEETS[key];
  var missing = start + rows.length - 1 - sheet.getMaxRows();
  if (missing > 0) sheet.insertRowsAfter(sheet.getMaxRows(), missing + 200);
  var range = sheet.getRange(start, 1, rows.length, def.head.length);
  range.setNumberFormats(rows.map(function () {
    return def.head.map(function (_, i) { return def.numeric.indexOf(i + 1) >= 0 ? '#,##0.00' : '@'; });
  }));
  range.setValues(rows);
}

function audit_(user, action, detail) {
  var t = now_();
  append_('audit', [[t.date, t.time, user.name, action, detail]]);
}

function now_() {
  var d = new Date();
  return { date: Utilities.formatDate(d, TZ, 'yyyy-MM-dd'), time: Utilities.formatDate(d, TZ, 'HH:mm') };
}

function str_(v, pattern) {
  return v instanceof Date ? Utilities.formatDate(v, TZ, pattern || 'yyyy-MM-dd') : String(v);
}

/** ตัดช่องว่าง และตัดเครื่องหมายนำหน้าที่ Google Sheets จะตีความเป็นสูตร */
function text_(v, max) {
  return String(v === undefined || v === null ? '' : v).replace(/\s+/g, ' ').replace(/^[\s=+\-@']+/, '').trim().slice(0, max);
}

function required_(v, message) {
  if (!v) fail_(message);
  return v;
}

// คำนวณเป็นสตางค์เสมอ เพื่อไม่ให้ทศนิยมคลาดเคลื่อน
function satang_(baht) { return Math.round(Number(baht || 0) * 100); }

function parseAmount_(v, allowZero) {
  var s = String(v === undefined || v === null ? '' : v).replace(/,/g, '').trim();
  if (!/^\d+(\.\d{1,2})?$/.test(s)) fail_('กรุณาใส่จำนวนเงินเป็นตัวเลข ทศนิยมไม่เกิน 2 ตำแหน่ง');
  var amount = satang_(s);
  if (!allowZero && amount === 0) fail_('จำนวนเงินต้องมากกว่า 0');
  if (amount > MAX_BAHT * 100) fail_('จำนวนเงินมากเกินไป กรุณาตรวจอีกครั้ง');
  return amount;
}

function baht_(satang) {
  return (satang / 100).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',') + ' บาท';
}

function members_() {
  return rows_('members').filter(function (r) { return r[0]; }).map(function (r) {
    return { id: str_(r[0]), name: str_(r[1]), room: str_(r[2]), active: str_(r[3]) !== 'ปิด', savings: 0, shares: 0 };
  });
}

function txns_() {
  var list = rows_('txns').filter(function (r) { return r[0]; }).map(function (r) {
    return {
      no: str_(r[0]), date: str_(r[1]), time: str_(r[2], 'HH:mm'), label: str_(r[3]), memberId: str_(r[4]),
      name: str_(r[5]), amount: satang_(r[6]), note: str_(r[7]), by: str_(r[8]), cash: satang_(r[9]),
      savings: satang_(r[10]), shares: satang_(r[11]), voids: str_(r[12]), requestId: str_(r[13]), voidedBy: ''
    };
  });
  var byNo = {};
  list.forEach(function (t) { byNo[t.no] = t; });
  list.forEach(function (t) { if (t.voids && byNo[t.voids]) byNo[t.voids].voidedBy = t.no; });
  return list;
}

function sum_(list, field) {
  return list.reduce(function (total, t) { return total + t[field]; }, 0);
}

function closings_() {
  return rows_('closings').filter(function (r) { return r[0]; }).map(function (r, i) {
    return {
      row: i + 2, date: str_(r[0]), time: str_(r[1], 'HH:mm'), expected: satang_(r[2]), counted: satang_(r[3]),
      diff: satang_(r[4]), note: str_(r[5]), by: str_(r[6]), closed: str_(r[7]) === 'ปิดแล้ว'
    };
  });
}

function closedToday_() {
  var today = now_().date;
  return closings_().filter(function (c) { return c.date === today && c.closed; })[0] || null;
}

function requireOpenDay_() {
  if (closedToday_()) fail_('วันนี้ปิดยอดแล้ว ให้ครูผู้ดูแลเปิดวันอีกครั้งก่อน');
}

/* ---------- คำสั่งจากหน้าเว็บ ---------- */

function publicTxn_(t) {
  return {
    no: t.no, date: t.date, time: t.time, label: t.label, memberId: t.memberId, name: t.name, amount: t.amount,
    note: t.note, by: t.by, cash: t.cash, voids: t.voids, voidedBy: t.voidedBy
  };
}

function load_(data, user) {
  var today = now_().date;
  var txns = txns_();
  var members = members_();
  var byId = {};
  members.forEach(function (m) { byId[m.id] = m; });
  txns.forEach(function (t) {
    if (!byId[t.memberId]) return;
    byId[t.memberId].savings += t.savings;
    byId[t.memberId].shares += t.shares;
  });
  return {
    user: { name: user.name, role: user.role }, today: today, cash: sum_(txns, 'cash'), members: members,
    todayTxns: txns.filter(function (t) { return t.date === today; }).map(publicTxn_).reverse(),
    closed: closedToday_(), closings: closings_().reverse().slice(0, 15)
  };
}

function nextNo_(txns, date) {
  var prefix = String(Number(date.slice(0, 4)) + 543) + '-';
  var max = 0;
  txns.forEach(function (t) {
    if (t.no.indexOf(prefix) === 0) max = Math.max(max, Number(t.no.slice(prefix.length)) || 0);
  });
  return prefix + ('0000' + (max + 1)).slice(-Math.max(4, String(max + 1).length));
}

function checkBalances_(txns, memberId, change) {
  if (sum_(txns, 'cash') + change.cash < 0) {
    fail_('เงินสดในระบบไม่พอ มีอยู่ ' + baht_(sum_(txns, 'cash')));
  }
  if (!memberId) return;
  var own = txns.filter(function (t) { return t.memberId === memberId; });
  if (sum_(own, 'savings') + change.savings < 0) fail_('เงินฝากไม่พอ มีอยู่ ' + baht_(sum_(own, 'savings')));
  if (sum_(own, 'shares') + change.shares < 0) fail_('หุ้นไม่พอ มีอยู่ ' + baht_(sum_(own, 'shares')));
}

function writeTxn_(txns, t, requestId, user) {
  var at = now_();
  t.no = nextNo_(txns, at.date);
  t.date = at.date;
  t.time = at.time;
  t.by = user.name;
  append_('txns', [[t.no, t.date, t.time, t.label, t.memberId, t.name, t.amount / 100, t.note, t.by,
    t.cash / 100, t.savings / 100, t.shares / 100, t.voids, requestId]]);
  var own = txns.concat([t]).filter(function (x) { return t.memberId && x.memberId === t.memberId; });
  var out = publicTxn_(t);
  out.savingsAfter = sum_(own, 'savings');
  out.sharesAfter = sum_(own, 'shares');
  return out;
}

function findMember_(id) {
  var m = members_().filter(function (x) { return x.id === String(id); })[0];
  if (!m) fail_('กรุณาเลือกสมาชิก');
  return m;
}

function addTxn_(data, user, req) {
  var type = Object.prototype.hasOwnProperty.call(TYPES, data.type) ? TYPES[data.type] : null;
  if (!type) fail_('กรุณาเลือกประเภทรายการ');
  if (type.admin && user.role !== 'admin') fail_('เฉพาะครูผู้ดูแลเท่านั้น');
  var txns = txns_();
  var same = txns.filter(function (t) { return t.requestId === req.requestId; })[0];
  if (same) return publicTxn_(same);
  requireOpenDay_();
  var amount = parseAmount_(data.amount);
  var note = text_(data.note, 100);
  if (type.note) required_(note, 'กรุณาเขียนว่าเป็นค่าอะไร');
  var member = type.member ? findMember_(data.memberId) : null;
  if (member && !member.active) fail_('สมาชิกคนนี้ปิดบัญชีแล้ว');
  var t = {
    label: type.label, memberId: member ? member.id : '', name: member ? member.name : '', amount: amount, note: note,
    cash: type.cash * amount, savings: type.savings * amount, shares: type.shares * amount, voids: '', voidedBy: ''
  };
  checkBalances_(txns, t.memberId, t);
  return writeTxn_(txns, t, req.requestId, user);
}

/** ไม่ลบแถวเดิม แต่ลงรายการกลับยอด เพื่อให้ตรวจย้อนหลังได้ */
function voidTxn_(data, user, req) {
  requireOpenDay_();
  var reason = required_(text_(data.reason, 100), 'กรุณาเขียนเหตุผลที่ยกเลิก');
  var txns = txns_();
  var old = txns.filter(function (t) { return t.no === String(data.no); })[0];
  if (!old) fail_('ไม่พบรายการนี้');
  if (old.voids) fail_('รายการนี้เป็นรายการยกเลิกอยู่แล้ว');
  if (old.voidedBy) fail_('รายการนี้ถูกยกเลิกไปแล้ว');
  var t = {
    label: VOID_LABEL, memberId: old.memberId, name: old.name, amount: old.amount, note: reason,
    cash: -old.cash, savings: -old.savings, shares: -old.shares, voids: old.no, voidedBy: ''
  };
  checkBalances_(txns, t.memberId, t);
  var out = writeTxn_(txns, t, req.requestId, user);
  audit_(user, 'ยกเลิกรายการ', old.no + ' / ' + reason);
  return out;
}

function closeDay_(data, user) {
  requireOpenDay_();
  var counted = parseAmount_(data.counted, true);
  var expected = sum_(txns_(), 'cash');
  var diff = counted - expected;
  var note = text_(data.note, 100);
  if (diff !== 0) required_(note, 'เงินไม่ตรง ' + baht_(Math.abs(diff)) + ' กรุณานับอีกครั้ง หรือเขียนสาเหตุ');
  var at = now_();
  append_('closings', [[at.date, at.time, expected / 100, counted / 100, diff / 100, note, user.name, 'ปิดแล้ว']]);
  audit_(user, 'ปิดยอด', 'ผลต่าง ' + (diff < 0 ? '-' : '') + baht_(Math.abs(diff)));
  return closedToday_();
}

function reopenDay_(data, user) {
  var c = closedToday_();
  if (!c) fail_('วันนี้ยังไม่ได้ปิดยอด');
  sheet_('closings').getRange(c.row, 8).setValue('เปิดใหม่');
  audit_(user, 'เปิดวันอีกครั้ง', c.date);
  return true;
}

function addMembers_(data, user) {
  var list = (Array.isArray(data.members) ? data.members : []).map(function (m) {
    return { name: text_(m.name, 60), room: text_(m.room, 20) };
  }).filter(function (m) { return m.name; });
  if (!list.length) fail_('กรุณาใส่ชื่อสมาชิก');
  if (list.length > 200) fail_('เพิ่มได้ครั้งละไม่เกิน 200 คน');
  var existing = members_();
  var seen = {};
  existing.forEach(function (m) { seen[m.name + '|' + m.room] = true; });
  list.forEach(function (m) {
    if (seen[m.name + '|' + m.room]) fail_('มี "' + m.name + '" อยู่แล้ว');
    seen[m.name + '|' + m.room] = true;
  });
  var max = existing.reduce(function (n, m) { return Math.max(n, Number(m.id.replace(/\D/g, '')) || 0); }, 0);
  var today = now_().date;
  append_('members', list.map(function (m, i) {
    var n = String(max + i + 1);
    return ['M' + ('000' + n).slice(-Math.max(3, n.length)), m.name, m.room, 'ใช้งาน', today];
  }));
  audit_(user, 'เพิ่มสมาชิก', list.length + ' คน');
  return list.length;
}

function updateMember_(data, user) {
  var m = findMember_(data.id);
  var name = required_(text_(data.name, 60), 'กรุณาใส่ชื่อสมาชิก');
  var active = data.active !== false;
  if (!active) {
    var own = txns_().filter(function (t) { return t.memberId === m.id; });
    if (sum_(own, 'savings') || sum_(own, 'shares')) fail_('ต้องถอนเงินฝากและคืนหุ้นให้หมดก่อนปิดบัญชี');
  }
  var index = rows_('members').map(function (r) { return str_(r[0]); }).indexOf(m.id);
  var room = text_(data.room, 20);
  sheet_('members').getRange(index + 2, 2, 1, 3).setValues([[name, room, active ? 'ใช้งาน' : 'ปิด']]);
  audit_(user, 'แก้ไขสมาชิก', m.id + ': ' + m.name + ' ' + m.room + ' > ' + name + ' ' + room + (active ? '' : ' (ปิด)'));
  return true;
}

function memberHistory_(data) {
  var id = findMember_(data.id).id;
  return txns_().filter(function (t) { return t.memberId === id; }).map(publicTxn_).reverse().slice(0, 100);
}

function report_(data) {
  var month = String(data.month);
  if (!/^\d{4}-\d{2}$/.test(month)) fail_('กรุณาเลือกเดือน');
  var txns = txns_();
  var labelOf = {};
  txns.forEach(function (t) { labelOf[t.no] = t.label; });
  var before = txns.filter(function (t) { return t.date.slice(0, 7) < month; });
  var inMonth = txns.filter(function (t) { return t.date.slice(0, 7) === month; });
  var upTo = before.concat(inMonth);
  var totals = Object.keys(TYPES).map(function (key) {
    var type = TYPES[key];
    // รายการยกเลิกหักออกจากประเภทเดิมของมัน
    var cash = sum_(inMonth.filter(function (t) { return (t.voids ? labelOf[t.voids] : t.label) === type.label; }), 'cash');
    return { key: key, label: type.label, cash: cash };
  });
  var cashOf = {};
  totals.forEach(function (t) { cashOf[t.key] = t.cash; });
  return {
    month: month, cashBefore: sum_(before, 'cash'), cashAfter: sum_(upTo, 'cash'), totals: totals,
    net: cashOf.income + cashOf.expense, savings: sum_(upTo, 'savings'), shares: sum_(upTo, 'shares'),
    count: inMonth.length,
    closings: closings_().filter(function (c) { return c.date.slice(0, 7) === month && c.closed; })
  };
}
