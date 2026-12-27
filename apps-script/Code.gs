/**
 * ตัวเชื่อมระหว่าง Cloudflare Worker กับ Google Sheets
 * ตรรกะการเงินอยู่ใน worker/index.js ไฟล์นี้ทำแค่อ่านและเขียน
 *
 * ติดตั้ง: เปิด Google Sheets > ส่วนขยาย > Apps Script วางไฟล์นี้ แล้วเรียกใช้ฟังก์ชัน setup หนึ่งครั้ง
 * ลืม PIN ของครูผู้ดูแล: เรียกใช้ฟังก์ชัน newSetupCode แล้วนำรหัสไปตั้งผู้ดูแลใหม่ในหน้าเว็บ
 */

var TZ = 'Asia/Bangkok';
// เลข 3 = รู้จักรหัสรายการ (UUID) และบันทึกทุกคำขอ Worker ใช้เลขนี้ตัดสินว่าจะส่งคอลัมน์และบันทึกเพิ่มหรือไม่
var ADAPTER = 3;
var MAX_FAILS = 5;
var LOCKOUT_SECONDS = 15 * 60;

var SHEETS = {
  members: { name: 'สมาชิก', head: ['รหัส', 'ชื่อ', 'ชั้น', 'สถานะ', 'วันที่สมัคร'], numeric: [] },
  txns: {
    name: 'รายการเงิน',
    head: ['เลขที่', 'วันที่', 'เวลา', 'ประเภท', 'รหัสสมาชิก', 'ชื่อ', 'จำนวนเงิน', 'หมายเหตุ', 'ผู้บันทึก',
      'ผลต่อเงินสด', 'ผลต่อเงินฝาก', 'ผลต่อหุ้น', 'ยกเลิกเลขที่', 'รหัสคำขอ', 'รหัสรายการ (UUID)'],
    numeric: [7, 10, 11, 12]
  },
  closings: {
    name: 'ปิดยอดรายวัน',
    head: ['วันที่', 'เวลา', 'ยอดตามระบบ', 'นับได้จริง', 'ผลต่าง', 'หมายเหตุ', 'ผู้ปิดยอด', 'สถานะ'],
    numeric: [3, 4, 5]
  },
  audit: { name: 'ประวัติการใช้งาน', head: ['วันที่', 'เวลา', 'ผู้ใช้', 'การกระทำ', 'รายละเอียด'], numeric: [] },
  // บันทึกทุกคำขอ รวมการดู การถูกปฏิเสธ และการเข้าสู่ระบบที่ผิด คอลัมน์สุดท้ายเป็นลายเซ็นต่อเนื่อง
  // ถ้ามีคนแก้หรือลบแถวในชีต ลายเซ็นของแถวนั้นและแถวถัดไปจะไม่ตรง
  activity: {
    name: 'บันทึกทุกคำขอ',
    head: ['รหัสบันทึก (UUID)', 'วันที่', 'เวลา', 'ผู้ใช้', 'ประเภทบัญชี', 'ที่อยู่ IP', 'การกระทำ', 'ผลลัพธ์', 'รายละเอียด',
      'รหัสคำขอ', 'รหัสรายการ (UUID)', 'ลายเซ็นต่อเนื่อง'],
    numeric: []
  }
};

/* ---------- ติดตั้ง ---------- */

function setup() {
  var book = SpreadsheetApp.getActiveSpreadsheet();
  props_().setProperty('sheetId', book.getId());
  book.setSpreadsheetTimeZone(TZ);
  Object.keys(SHEETS).forEach(function (key) {
    var def = SHEETS[key];
    var existing = book.getSheetByName(def.name);
    if (existing) {
      // ชีตเดิมที่เพิ่มคอลัมน์ใหม่ ให้เติมหัวคอลัมน์ที่ยังว่าง
      var headRange = existing.getRange(1, 1, 1, def.head.length);
      var current = headRange.getValues()[0], changed = false;
      def.head.forEach(function (title, i) { if (!current[i]) { current[i] = title; changed = true; } });
      if (changed) headRange.setValues([current]).setFontWeight('bold');
      return;
    }
    createSheet_(book, def);
  });
  if (!book.getSheetByName('ยอดคงเหลือ')) {
    var sum = book.insertSheet('ยอดคงเหลือ');
    sum.getRange(1, 1, 1, 4).setValues([['รหัส', 'ชื่อ', 'เงินฝาก', 'หุ้น']]).setFontWeight('bold');
    sum.getRange('A2').setFormula("=ARRAYFORMULA('สมาชิก'!A2:B)");
    sum.getRange('C2').setFormula("=ARRAYFORMULA(IF('สมาชิก'!A2:A=\"\",\"\",SUMIF('รายการเงิน'!E2:E,'สมาชิก'!A2:A,'รายการเงิน'!K2:K)))");
    sum.getRange('D2').setFormula("=ARRAYFORMULA(IF('สมาชิก'!A2:A=\"\",\"\",SUMIF('รายการเงิน'!E2:E,'สมาชิก'!A2:A,'รายการเงิน'!L2:L)))");
    sum.setFrozenRows(1);
  }
  var secret = props_().getProperty('apiSecret');
  if (!secret) {
    secret = (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, '');
    props_().setProperty('apiSecret', secret);
  }
  console.log('API_SECRET (ใส่ใน Cloudflare เท่านั้น ห้ามส่งให้ใคร): ' + secret);
  if (!users_().length) return newSetupCode();
  console.log('ติดตั้งแล้ว และมีผู้ใช้อยู่แล้ว');
}

function newSetupCode() {
  var code = Utilities.getUuid().replace(/-/g, '').slice(0, 10).toUpperCase();
  props_().setProperty('setupCode', code);
  console.log('รหัสติดตั้ง (ใช้ได้ครั้งเดียว): ' + code);
  return code;
}

/* ---------- รับคำขอจาก Worker ---------- */

function doGet() {
  return json_({ ok: true, data: 'ตัวเชื่อมสหกรณ์พร้อมใช้งาน' });
}

function doPost(e) {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) return json_({ ok: false, error: 'busy' });
  try {
    var req = JSON.parse(e.postData.contents);
    var secret = props_().getProperty('apiSecret');
    if (!secret || req.secret !== secret) return json_({ ok: false, error: 'secret' });
    if (req.op === 'read') return json_({ ok: true, data: read_(req) });
    if (req.op === 'commit') return json_({ ok: true, data: commit_(req) });
    if (req.op === 'logTail') return json_({ ok: true, data: logTail_(Number(req.limit) || 100) });
    if (req.op === 'verifyLog') return json_({ ok: true, data: verifyLog_() });
    return json_({ ok: false, error: 'op' });
  } catch (err) {
    console.error(err && err.stack || err);
    return json_({ ok: false, error: 'script' });
  } finally {
    SpreadsheetApp.flush();
    lock.releaseLock();
  }
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function props_() { return PropertiesService.getScriptProperties(); }

function users_() {
  var all = props_().getProperties();
  return Object.keys(all).filter(function (k) { return k.indexOf('user:') === 0; })
    .map(function (k) { return JSON.parse(all[k]); });
}

function groups_() {
  var all = props_().getProperties();
  return Object.keys(all).filter(function (k) { return k.indexOf('group:') === 0; })
    .map(function (k) { return JSON.parse(all[k]); });
}

function version_() { return Number(props_().getProperty('version') || 0); }

function createSheet_(book, def) {
  var sheet = book.insertSheet(def.name);
  sheet.getRange(1, 1, sheet.getMaxRows(), def.head.length).setNumberFormat('@');
  def.numeric.forEach(function (col) {
    sheet.getRange(2, col, sheet.getMaxRows() - 1, 1).setNumberFormat('#,##0.00');
  });
  sheet.getRange(1, 1, 1, def.head.length).setValues([def.head]).setFontWeight('bold');
  sheet.setFrozenRows(1);
  return sheet;
}

function sheet_(key) {
  var id = props_().getProperty('sheetId');
  var book = id && SpreadsheetApp.openById(id);
  var sheet = book && book.getSheetByName(SHEETS[key].name);
  // แผ่นบันทึกทุกคำขอสร้างเองได้ ถ้ายังไม่เคยเรียกใช้ setup หลังอัปเดต
  if (!sheet && book && key === 'activity') sheet = createSheet_(book, SHEETS[key]);
  if (!sheet) throw new Error('ไม่พบแผ่นงาน ' + SHEETS[key].name);
  return sheet;
}

// ส่งวันที่และเวลาเป็นข้อความเสมอ แม้ Sheets จะแปลงช่องเป็นชนิดวันที่
function rows_(key) {
  var sheet = sheet_(key);
  var last = sheet.getLastRow();
  if (last < 2) return [];
  return sheet.getRange(2, 1, last - 1, SHEETS[key].head.length).getValues().map(function (row) {
    return row.map(function (v, i) {
      if (!(v instanceof Date)) return v;
      return Utilities.formatDate(v, TZ, key !== 'members' && i === (key === 'txns' ? 2 : 1) ? 'HH:mm' : 'yyyy-MM-dd');
    });
  });
}

function read_(req) {
  var cache = CacheService.getScriptCache();
  var locked = false;
  // นับก่อนตรวจ PIN เพื่อไม่ให้ยิงพร้อมกันหลายคำขอแล้วเดาได้เกินจำนวน
  // attempts คือรายการ [คีย์, จำนวนครั้งสูงสุด] ถ้าตัวใดเต็มจะล็อก
  (req.attempts || []).forEach(function (a) {
    var n = Number(cache.get('fail:' + a[0]) || 0);
    if (n >= Number(a[1])) locked = true;
    else cache.put('fail:' + a[0], String(n + 1), LOCKOUT_SECONDS);
  });
  var done = req.requestKey ? cache.get(req.requestKey) : null;
  return {
    adapter: ADAPTER,
    version: version_(),
    locked: locked,
    done: done ? JSON.parse(done) : null,
    revoked: Boolean(req.revokedKey && cache.get(req.revokedKey)),
    members: rows_('members'),
    txns: rows_('txns'),
    closings: rows_('closings'),
    users: users_(),
    groups: groups_(),
    setupCode: props_().getProperty('setupCode') || ''
  };
}

function commit_(req) {
  var cache = CacheService.getScriptCache();
  if (req.requestKey) {
    var done = cache.get(req.requestKey);
    if (done) return { done: JSON.parse(done) };
  }
  // มีคนเขียนแทรกหลังจากที่ Worker อ่านไป ต้องอ่านใหม่แล้วตรวจยอดอีกครั้ง
  if (req.expect !== undefined && req.expect !== version_()) return { conflict: true };
  req.ops.forEach(apply_);
  if (req.expect !== undefined) props_().setProperty('version', String(req.expect + 1));
  if (req.requestKey) cache.put(req.requestKey, JSON.stringify({ result: req.result }), 3600);
  return {};
}

function apply_(o) {
  var cache = CacheService.getScriptCache();
  if (o.op === 'append') return append_(o.sheet, o.rows);
  if (o.op === 'set') return sheet_(o.sheet).getRange(o.row, o.col, 1, o.values.length).setValues([o.values]);
  if (o.op === 'setProp') return props_().setProperty(o.key, o.value);
  if (o.op === 'delProp') return props_().deleteProperty(o.key);
  if (o.op === 'cachePut') return cache.put(o.key, '1', o.ttl);
  if (o.op === 'cacheDel') return cache.remove(o.key);
  throw new Error('คำสั่งเขียนไม่ถูกต้อง');
}

// ลายเซ็นต่อเนื่อง: HMAC ของแถวนี้รวมกับลายเซ็นแถวก่อนหน้า ใช้รหัสลับของระบบเป็นกุญแจ
// คนที่เข้าไปแก้ชีตโดยไม่มีรหัสลับ จึงคำนวณลายเซ็นใหม่ให้ตรงไม่ได้
function chainSig_(prev, cells) {
  var text = prev + '|' + cells.map(String).join('|');
  return Utilities.base64Encode(Utilities.computeHmacSha256Signature(text, props_().getProperty('apiSecret')));
}

function activityRows_() {
  var sheet = sheet_('activity');
  var last = sheet.getLastRow();
  if (last < 2) return [];
  return sheet.getRange(2, 1, last - 1, SHEETS.activity.head.length).getValues().map(function (row) { return row.map(String); });
}

function logTail_(limit) {
  var rows = activityRows_();
  return { total: rows.length, rows: rows.slice(-Math.min(limit, 500)).reverse() };
}

function verifyLog_() {
  var rows = activityRows_(), prev = 'GENESIS';
  for (var i = 0; i < rows.length; i++) {
    var cells = rows[i].slice(0, rows[i].length - 1);
    var sig = chainSig_(prev, cells);
    if (rows[i][rows[i].length - 1] !== sig) return { total: rows.length, ok: false, badRow: i + 2 };
    prev = sig;
  }
  return { total: rows.length, ok: true, badRow: 0 };
}

// เติมรหัสรายการ (UUID) ให้รายการเก่าที่ยังไม่มี เรียกใช้เองครั้งเดียวหลังอัปเดต ไม่แก้ข้อมูลอื่นในแถว
function backfillTxnIds() {
  var sheet = sheet_('txns');
  var last = sheet.getLastRow();
  if (last < 2) return 0;
  var col = SHEETS.txns.head.length;
  var range = sheet.getRange(2, col, last - 1, 1);
  var made = 0;
  var values = range.getValues().map(function (row) {
    if (row[0]) return row;
    made++;
    return [Utilities.getUuid()];
  });
  if (made) range.setValues(values);
  console.log('เติมรหัสรายการ ' + made + ' แถว');
  return made;
}

function append_(key, rows) {
  var sheet = sheet_(key);
  var start = sheet.getLastRow() + 1;
  var def = SHEETS[key];
  if (key === 'activity') {
    var prev = start > 2 ? String(sheet.getRange(start - 1, def.head.length).getValues()[0][0]) : 'GENESIS';
    rows = rows.map(function (r) {
      var cells = r.slice(0, def.head.length - 1);
      var sig = chainSig_(prev, cells);
      prev = sig;
      return cells.concat([sig]);
    });
  }
  var missing = start + rows.length - 1 - sheet.getMaxRows();
  if (missing > 0) sheet.insertRowsAfter(sheet.getMaxRows(), missing + 200);
  var range = sheet.getRange(start, 1, rows.length, def.head.length);
  range.setNumberFormats(rows.map(function () {
    return def.head.map(function (_, i) { return def.numeric.indexOf(i + 1) >= 0 ? '#,##0.00' : '@'; });
  }));
  range.setValues(rows);
}
