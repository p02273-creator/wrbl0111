/**
 * ตัวเชื่อมระหว่าง Cloudflare Worker กับ Google Sheets
 * ตรรกะการเงินอยู่ใน worker/index.js ไฟล์นี้ทำแค่อ่านและเขียน
 *
 * ติดตั้ง: เปิด Google Sheets > ส่วนขยาย > Apps Script วางไฟล์นี้ แล้วเรียกใช้ฟังก์ชัน setup หนึ่งครั้ง
 * ลืม PIN ของครูผู้ดูแล: เรียกใช้ฟังก์ชัน newSetupCode แล้วนำรหัสไปตั้งผู้ดูแลใหม่ในหน้าเว็บ
 */

var TZ = 'Asia/Bangkok';
// เลข 3 = รู้จักรหัสรายการ (UUID) และบันทึกทุกคำขอ  เลข 4 = Worker กำหนดแผ่นงานและคอลัมน์เองได้ (migrate, query, update)
// เลข 5 = query รวมยอดตามกลุ่มได้ (groupBy + sum) ใช้คำนวณสต็อกจากรายการเคลื่อนไหวทั้งหมด
// เลข 6 = ลายเซ็นต่อเนื่องไม่จำเป็นต้องอยู่คอลัมน์สุดท้าย (sigCol) จึงเพิ่มคอลัมน์ต่อท้ายแผ่นบันทึกได้
// เลข 7 = คอลัมน์ที่เพิ่มต่อท้ายแผ่นเดิมถูกตั้งรูปแบบเป็นข้อความ (กันบาร์โค้ดที่ขึ้นต้นด้วย 0 กลายเป็นตัวเลข)
// Worker ใช้เลขนี้ตัดสินว่าจะส่งอะไรเพิ่มได้บ้าง จึงอัปเดต Worker ก่อนหรือหลังสคริปต์ก็ไม่ทำให้ระบบล้ม
// เลข 8 = มีคำสั่ง dump อ่านแผ่นงานทีละหน้า ใช้ตอนย้ายข้อมูลเข้า SQLite (ฐานข้อมูลหลัก) ชีตกลายเป็นสำเนาที่ซิงค์ตาม
var ADAPTER = 8;
var MAX_FAILS = 5;
var LOCKOUT_SECONDS = 15 * 60;

var SHEETS = {
  members: { name: 'สมาชิก', head: ['รหัส', 'ชื่อ', 'ชั้น', 'สถานะ', 'วันที่สมัคร'], numeric: [], timeCols: [] },
  txns: {
    name: 'รายการเงิน',
    head: ['เลขที่', 'วันที่', 'เวลา', 'ประเภท', 'รหัสสมาชิก', 'ชื่อ', 'จำนวนเงิน', 'หมายเหตุ', 'ผู้บันทึก',
      'ผลต่อเงินสด', 'ผลต่อเงินฝาก', 'ผลต่อหุ้น', 'ยกเลิกเลขที่', 'รหัสคำขอ', 'รหัสรายการ (UUID)'],
    numeric: [7, 10, 11, 12],
    timeCols: [2],
    appendOnly: true // รายการเงินแก้หรือเขียนทับไม่ได้ แก้ด้วยรายการกลับยอดเท่านั้น
  },
  closings: {
    name: 'ปิดยอดรายวัน',
    head: ['วันที่', 'เวลา', 'ยอดตามระบบ', 'นับได้จริง', 'ผลต่าง', 'หมายเหตุ', 'ผู้ปิดยอด', 'สถานะ'],
    numeric: [3, 4, 5],
    timeCols: [1]
  },
  audit: { name: 'ประวัติการใช้งาน', head: ['วันที่', 'เวลา', 'ผู้ใช้', 'การกระทำ', 'รายละเอียด'], numeric: [], timeCols: [1], appendOnly: true, archived: true },
  // บันทึกทุกคำขอ รวมการดู การถูกปฏิเสธ และการเข้าสู่ระบบที่ผิด คอลัมน์สุดท้ายเป็นลายเซ็นต่อเนื่อง
  // ถ้ามีคนแก้หรือลบแถวในชีต ลายเซ็นของแถวนั้นและแถวถัดไปจะไม่ตรง
  activity: {
    name: 'บันทึกทุกคำขอ',
    head: ['รหัสบันทึก (UUID)', 'วันที่', 'เวลา', 'ผู้ใช้', 'ประเภทบัญชี', 'ที่อยู่ IP', 'การกระทำ', 'ผลลัพธ์', 'รายละเอียด',
      'รหัสคำขอ', 'รหัสรายการ (UUID)', 'ลายเซ็นต่อเนื่อง'],
    numeric: [],
    timeCols: [2],
    appendOnly: true,
    chain: true,
    lazy: true
  }
};

/* ---------- ติดตั้ง ---------- */

function setup() {
  var book = SpreadsheetApp.getActiveSpreadsheet();
  props_().setProperty('sheetId', book.getId());
  book.setSpreadsheetTimeZone(TZ);
  var defs = schema_();
  Object.keys(defs).forEach(function (key) {
    var def = defs[key];
    var existing = book.getSheetByName(def.name);
    if (!existing && def.archived) return; // แผ่นเก็บประวัติเดิม ไม่สร้างใหม่ในที่ติดตั้งใหม่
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
    if (req.op === 'verifyLog') return json_({ ok: true, data: verify_('activity') });
    if (req.op === 'info') return json_({ ok: true, data: { adapter: ADAPTER, schemaHash: props_().getProperty('schemaHash') || '', version: version_() } });
    if (req.op === 'migrate') return json_({ ok: true, data: migrate_(req) });
    if (req.op === 'query') return json_({ ok: true, data: query_(req) });
    if (req.op === 'verify') return json_({ ok: true, data: verify_(String(req.sheet)) });
    if (req.op === 'dump') return json_({ ok: true, data: dump_(req) });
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

/* ---------- แผนผังแผ่นงาน (Worker เป็นผู้กำหนด) ---------- */

// SHEETS ด้านบนเป็นค่าเริ่มต้นสำหรับติดตั้งครั้งแรก หลังจากนั้น Worker ส่งแผนผังมาเองด้วย migrate
// เก็บไว้ใน Script Properties คีย์ schema:<ชื่อ> เพิ่มแผ่นหรือคอลัมน์ใหม่จึงไม่ต้องแก้สคริปต์นี้
function schema_() {
  var all = props_().getProperties();
  var out = {};
  Object.keys(SHEETS).forEach(function (k) { out[k] = SHEETS[k]; });
  Object.keys(all).forEach(function (k) {
    if (k.indexOf('schema:') === 0) out[k.slice(7)] = JSON.parse(all[k]);
  });
  return out;
}

function def_(key) {
  var found = schema_()[key];
  if (!found) throw new Error('ไม่รู้จักแผ่นงาน ' + key);
  return found;
}

function sheet_(key) {
  var def = def_(key);
  var id = props_().getProperty('sheetId');
  var book = id && SpreadsheetApp.openById(id);
  var sheet = book && book.getSheetByName(def.name);
  // แผ่นที่ระบุ lazy สร้างเองได้ ถ้ายังไม่เคยเรียกใช้ setup หลังอัปเดต แผ่นอื่นหายแล้วต้องแจ้ง ไม่สร้างเงียบ ๆ
  if (!sheet && book && def.lazy) sheet = createSheet_(book, def);
  if (!sheet) throw new Error('ไม่พบแผ่นงาน ' + def.name);
  return sheet;
}

// ส่งวันที่และเวลาเป็นข้อความเสมอ แม้ Sheets จะแปลงช่องเป็นชนิดวันที่
function rows_(key) {
  var sheet = sheet_(key);
  var last = sheet.getLastRow();
  if (last < 2) return [];
  var def = def_(key);
  return sheet.getRange(2, 1, last - 1, def.head.length).getValues().map(function (row) {
    return row.map(function (v, i) {
      if (!(v instanceof Date)) return v;
      return Utilities.formatDate(v, TZ, (def.timeCols || []).indexOf(i) >= 0 ? 'HH:mm' : 'yyyy-MM-dd');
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
    schemaHash: props_().getProperty('schemaHash') || '',
    version: version_(),
    locked: locked,
    done: done ? JSON.parse(done) : null,
    revoked: Boolean(req.revokedKey && cache.get(req.revokedKey)),
    members: rows_('members'),
    txns: rows_('txns'),
    closings: rows_('closings'),
    users: users_(),
    groups: groups_(),
    setupCode: props_().getProperty('setupCode') || '',
    // Worker ขอข้อมูลเพิ่มเองได้ โดยไม่ต้องแก้สคริปต์: extra คือคำค้นหาจากแผ่นงาน props คือกลุ่มค่าที่ขึ้นต้นด้วยคำที่ระบุ
    extra: runQueries_(req.extra),
    props: propGroups_(req.props)
  };
}

var SECRET_PROPS = ['apiSecret', 'sheetId', 'version', 'schemaHash'];

function runQueries_(list) {
  var out = {};
  Object.keys(list || {}).forEach(function (alias) { out[alias] = query_(list[alias]); });
  return out;
}

function propGroups_(list) {
  var all = props_().getProperties(), out = {};
  Object.keys(list || {}).forEach(function (alias) {
    var prefix = String(list[alias]);
    if (!prefix) throw new Error('ต้องระบุคำขึ้นต้น');
    out[alias] = Object.keys(all).filter(function (k) { return k.indexOf(prefix) === 0 && SECRET_PROPS.indexOf(k) < 0 && k !== 'setupCode'; })
      .map(function (k) { try { return JSON.parse(all[k]); } catch (err) { return all[k]; } });
  });
  return out;
}

/* ---------- คำค้นหาและการแก้ไขแบบทั่วไป ---------- */

function colIndex_(def, col) {
  if (typeof col === 'number') {
    if (col < 1 || col > def.head.length) throw new Error('คอลัมน์เกินช่วง');
    return col - 1;
  }
  var i = def.head.indexOf(String(col));
  if (i < 0) throw new Error('ไม่พบคอลัมน์ ' + col);
  return i;
}

function compare_(a, b) {
  var x = Number(a), y = Number(b);
  if (a !== '' && b !== '' && !isNaN(x) && !isNaN(y)) return x < y ? -1 : x > y ? 1 : 0;
  a = String(a); b = String(b);
  return a < b ? -1 : a > b ? 1 : 0;
}

function match_(cell, op, value) {
  if (op === '=') return String(cell) === String(value);
  if (op === '!=') return String(cell) !== String(value);
  if (op === '>') return compare_(cell, value) > 0;
  if (op === '>=') return compare_(cell, value) >= 0;
  if (op === '<') return compare_(cell, value) < 0;
  if (op === '<=') return compare_(cell, value) <= 0;
  if (op === 'in') return (value || []).map(String).indexOf(String(cell)) >= 0;
  if (op === 'prefix') return String(cell).indexOf(String(value)) === 0;
  throw new Error('เงื่อนไขไม่ถูกต้อง ' + op);
}

// where คือรายการ [คอลัมน์ (ชื่อหัวหรือเลขที่ 1..), เงื่อนไข, ค่า] ต้องตรงทุกข้อ
function matching_(key, where) {
  var def = def_(key), conds = (where || []).map(function (w) { return [colIndex_(def, w[0]), w[1], w[2]]; });
  var out = [];
  rows_(key).forEach(function (cells, i) {
    if (conds.every(function (c) { return match_(cells[c[0]], c[1], c[2]); })) out.push({ row: i + 2, cells: cells });
  });
  return out;
}

function query_(req) {
  var found = matching_(String(req.sheet), req.where);
  // รวมยอดตามกลุ่ม เช่น สต็อกของแต่ละสินค้า = ผลรวมของจำนวนที่เคลื่อนไหว ไม่เก็บตัวเลขที่แก้ได้ไว้ที่ไหน
  if (req.groupBy !== undefined) {
    var d = def_(String(req.sheet)), g = colIndex_(d, req.groupBy), s = colIndex_(d, req.sum), groups = {};
    found.forEach(function (r) {
      var k = String(r.cells[g]);
      groups[k] = (groups[k] || 0) + (Number(r.cells[s]) || 0);
    });
    return { total: found.length, groups: groups };
  }
  if (req.order === 'desc') found.reverse();
  var limit = Math.min(Number(req.limit) || 200, 1000);
  return { head: def_(String(req.sheet)).head, total: found.length, rows: found.slice(0, limit) };
}

function updateRows_(o) {
  var def = def_(String(o.sheet));
  if (def.appendOnly || def.chain) throw new Error('แผ่นนี้เพิ่มได้อย่างเดียว แก้ไม่ได้: ' + def.name);
  var found = matching_(String(o.sheet), o.where);
  if (found.length !== 1) throw new Error('คำสั่งแก้ต้องตรงกับหนึ่งแถว แต่พบ ' + found.length);
  var sheet = sheet_(String(o.sheet));
  Object.keys(o.values || {}).forEach(function (col) {
    sheet.getRange(found[0].row, colIndex_(def, col) + 1, 1, 1).setValues([[o.values[col]]]);
  });
}

/* ---------- Worker กำหนดแผ่นงานเอง ---------- */

function cleanDef_(key, d) {
  if (!/^[a-z][A-Za-z0-9]{0,30}$/.test(key)) throw new Error('ชื่อแผ่น (key) ไม่ถูกต้อง: ' + key);
  var head = (d.head || []).map(String);
  if (!d.name || String(d.name).length > 60 || /[\[\]*?:\/\\]/.test(String(d.name))) throw new Error('ชื่อแผ่นงานไม่ถูกต้อง: ' + key);
  if (!head.length || head.length > 60) throw new Error('จำนวนคอลัมน์ไม่ถูกต้อง: ' + key);
  var seen = {};
  head.forEach(function (h) { if (!h || seen[h]) throw new Error('หัวคอลัมน์ว่างหรือซ้ำ: ' + key); seen[h] = true; });
  var out = {
    name: String(d.name), head: head,
    numeric: (d.numeric || []).map(Number), timeCols: (d.timeCols || []).map(Number),
    appendOnly: Boolean(d.appendOnly || d.chain), chain: Boolean(d.chain), lazy: Boolean(d.lazy), archived: Boolean(d.archived)
  };
  if (d.sigCol !== undefined) {
    out.sigCol = Number(d.sigCol);
    if (!out.chain || !(out.sigCol >= 0 && out.sigCol < head.length)) throw new Error('sigCol ไม่ถูกต้อง: ' + key);
  }
  return out;
}

// เพิ่มแผ่นหรือคอลัมน์ท้ายตารางได้ แต่ไม่เปลี่ยนชื่อ ไม่สลับลำดับ ไม่ลบคอลัมน์เดิม และไม่ปลดข้อห้าม (เพิ่มได้อย่างเดียว/ลายเซ็น)
function migrate_(req) {
  var book = SpreadsheetApp.openById(props_().getProperty('sheetId'));
  var current = schema_(), changed = [], warnings = [], names = {};
  Object.keys(current).forEach(function (k) { names[current[k].name] = k; });
  Object.keys(req.sheets || {}).forEach(function (key) {
    var next = cleanDef_(key, req.sheets[key]), old = current[key];
    if (names[next.name] && names[next.name] !== key) { warnings.push(key + ': ชื่อแผ่นซ้ำกับ ' + names[next.name]); return; }
    if (old) {
      var same = old.name === next.name && old.head.every(function (h, i) { return next.head[i] === h; }) &&
        (!old.appendOnly || next.appendOnly) && (!old.chain || next.chain) && (!old.chain || sigAt_(old) === sigAt_(next));
      if (!same) { warnings.push(key + ': เปลี่ยนคอลัมน์เดิมหรือลดข้อห้ามไม่ได้ ข้ามไป'); return; }
    }
    var text = JSON.stringify(next);
    if (!old || JSON.stringify(old) !== text) {
      props_().setProperty('schema:' + key, text);
      changed.push(key);
    }
    names[next.name] = key;
    var sheet = book.getSheetByName(next.name);
    if (!sheet) { if (!next.archived) createSheet_(book, next); }
    else {
      var range = sheet.getRange(1, 1, 1, next.head.length), cur = range.getValues()[0], dirty = false;
      next.head.forEach(function (title, i) {
        if (!cur[i]) {
          cur[i] = title;
          dirty = true;
          // คอลัมน์ใหม่ตั้งรูปแบบตามนิยาม (ตัวเลขหรือข้อความ) ไม่ปล่อยให้ Sheets เดาเอง
          sheet.getRange(2, i + 1, sheet.getMaxRows() - 1, 1).setNumberFormat(next.numeric.indexOf(i + 1) >= 0 ? '#,##0.00' : '@');
        }
      });
      if (dirty) range.setValues([cur]).setFontWeight('bold');
    }
  });
  if (req.hash) props_().setProperty('schemaHash', String(req.hash));
  return { changed: changed, warnings: warnings, schemaHash: props_().getProperty('schemaHash') || '' };
}

function commit_(req) {
  var cache = CacheService.getScriptCache();
  if (req.requestKey) {
    var done = cache.get(req.requestKey);
    if (done) return { done: JSON.parse(done) };
  }
  // มีคนเขียนแทรกหลังจากที่ Worker อ่านไป ต้องอ่านใหม่แล้วตรวจยอดอีกครั้ง
  if (req.expect !== undefined && req.expect !== version_()) return { conflict: true };
  // ตรวจทุกคำสั่งก่อนเขียนจริง ถ้ามีข้อใดไม่ผ่านจะไม่เขียนอะไรเลย
  req.ops.forEach(precheck_);
  req.ops.forEach(apply_);
  if (req.expect !== undefined) props_().setProperty('version', String(req.expect + 1));
  if (req.requestKey) cache.put(req.requestKey, JSON.stringify({ result: req.result }), 3600);
  return {};
}

function precheck_(o) {
  if (o.op === 'append') {
    var d = def_(o.sheet);
    (o.rows || []).forEach(function (r) { if (!Array.isArray(r) || r.length > d.head.length) throw new Error('จำนวนช่องในแถวไม่ตรงกับแผ่น ' + d.name); });
  } else if (o.op === 'set') {
    var s = def_(o.sheet);
    if (s.appendOnly || s.chain) throw new Error('แผ่นนี้เพิ่มได้อย่างเดียว แก้ไม่ได้: ' + s.name);
  } else if (o.op === 'update') {
    var u = def_(String(o.sheet));
    if (u.appendOnly || u.chain) throw new Error('แผ่นนี้เพิ่มได้อย่างเดียว แก้ไม่ได้: ' + u.name);
    var n = matching_(String(o.sheet), o.where).length;
    if (n !== 1) throw new Error('คำสั่งแก้ต้องตรงกับหนึ่งแถว แต่พบ ' + n);
  } else if (o.op === 'setProp') {
    if (SECRET_PROPS.indexOf(o.key) >= 0 || o.key === 'setupCode' || String(o.key).indexOf('schema:') === 0) throw new Error('คีย์นี้ตั้งผ่านคำสั่งทั่วไปไม่ได้');
  } else if (o.op === 'delProp') {
    if (SECRET_PROPS.indexOf(o.key) >= 0 || String(o.key).indexOf('schema:') === 0) throw new Error('คีย์นี้ลบผ่านคำสั่งทั่วไปไม่ได้');
  } else if (o.op !== 'cachePut' && o.op !== 'cacheDel') {
    throw new Error('คำสั่งเขียนไม่ถูกต้อง');
  }
}

function apply_(o) {
  var cache = CacheService.getScriptCache();
  if (o.op === 'append') return append_(o.sheet, o.rows);
  if (o.op === 'set') {
    var d = def_(o.sheet);
    if (d.appendOnly || d.chain) throw new Error('แผ่นนี้เพิ่มได้อย่างเดียว แก้ไม่ได้: ' + d.name);
    return sheet_(o.sheet).getRange(o.row, o.col, 1, o.values.length).setValues([o.values]);
  }
  if (o.op === 'update') return updateRows_(o);
  // รหัสลับและการตั้งค่าของระบบ แก้ผ่านคำสั่งทั่วไปไม่ได้
  if (o.op === 'setProp') {
    if (SECRET_PROPS.indexOf(o.key) >= 0 || o.key === 'setupCode' || String(o.key).indexOf('schema:') === 0) throw new Error('คีย์นี้ตั้งผ่านคำสั่งทั่วไปไม่ได้');
    return props_().setProperty(o.key, o.value);
  }
  if (o.op === 'delProp') {
    if (SECRET_PROPS.indexOf(o.key) >= 0 || String(o.key).indexOf('schema:') === 0) throw new Error('คีย์นี้ลบผ่านคำสั่งทั่วไปไม่ได้');
    return props_().deleteProperty(o.key);
  }
  if (o.op === 'cachePut') return cache.put(o.key, '1', o.ttl);
  if (o.op === 'cacheDel') return cache.remove(o.key);
  throw new Error('คำสั่งเขียนไม่ถูกต้อง');
}

// ลายเซ็นต่อเนื่อง: HMAC ของแถวนี้รวมกับลายเซ็นแถวก่อนหน้า ใช้รหัสลับของระบบเป็นกุญแจ
// คนที่เข้าไปแก้ชีตโดยไม่มีรหัสลับ จึงคำนวณลายเซ็นใหม่ให้ตรงไม่ได้
// คอลัมน์ลายเซ็น (เริ่มที่ 0) ถ้าไม่ระบุ sigCol คือคอลัมน์สุดท้าย (แผ่นรุ่นเดิม)
function sigAt_(def) { return def.sigCol !== undefined ? def.sigCol : def.head.length - 1; }

// ช่องว่างท้ายแถวไม่นับ แถวเก่าที่ยังไม่มีคอลัมน์ใหม่จึงได้ลายเซ็นเท่าเดิม และตรวจผ่านต่อไป
function chainSig_(prev, cells) {
  var parts = cells.map(String);
  while (parts.length && parts[parts.length - 1] === '') parts.pop();
  var text = prev + '|' + parts.join('|');
  return Utilities.base64Encode(Utilities.computeHmacSha256Signature(text, props_().getProperty('apiSecret')));
}

// ลายเซ็นรุ่นเดิม (ก่อน adapter 6): ไม่ตัดช่องว่างท้ายแถว และใช้เฉพาะคอลัมน์ก่อนลายเซ็น (ตอนนั้นลายเซ็นอยู่คอลัมน์สุดท้ายของแผ่น)
// แถวเก่าที่ช่องสุดท้ายว่าง (เช่นรหัสรายการ) จึงได้ลายเซ็นต่างจากวิธีใหม่ ตรวจต้องรับทั้งสองแบบ
function legacySig_(prev, cells) {
  var text = prev + '|' + cells.map(String).join('|');
  return Utilities.base64Encode(Utilities.computeHmacSha256Signature(text, props_().getProperty('apiSecret')));
}

function activityRows_() {
  var sheet = sheet_('activity');
  var last = sheet.getLastRow();
  if (last < 2) return [];
  return sheet.getRange(2, 1, last - 1, def_('activity').head.length).getValues().map(function (row) { return row.map(String); });
}

// อ่านแถวทั้งหมดของแผ่นทีละหน้า (from นับจาก 0) ไม่รวมแถวหัวตาราง ใช้ตอนย้ายข้อมูลเข้าฐานข้อมูลหลัก
function dump_(req) {
  var key = String(req.sheet);
  def_(key);
  var all = rows_(key), from = Math.max(0, Number(req.from) || 0), limit = Math.min(Number(req.limit) || 1000, 2000);
  return { total: all.length, rows: all.slice(from, from + limit) };
}

function logTail_(limit) {
  var rows = activityRows_();
  return { total: rows.length, rows: rows.slice(-Math.min(limit, 500)).reverse() };
}

function verify_(key) {
  var def = def_(key);
  if (!def.chain) throw new Error('แผ่นนี้ไม่มีลายเซ็นต่อเนื่อง');
  var sheet = sheet_(key), last = sheet.getLastRow();
  var rows = last < 2 ? [] : sheet.getRange(2, 1, last - 1, def.head.length).getValues().map(function (row) { return row.map(String); });
  var prev = 'GENESIS', at = sigAt_(def);
  for (var i = 0; i < rows.length; i++) {
    var cells = rows[i].filter(function (_, c) { return c !== at; });
    var sig = chainSig_(prev, cells);
    if (rows[i][at] !== sig) {
      sig = legacySig_(prev, rows[i].slice(0, at));
      if (rows[i][at] !== sig) return { total: rows.length, ok: false, badRow: i + 2 };
    }
    prev = sig;
  }
  return { total: rows.length, ok: true, badRow: 0 };
}

// เติมรหัสรายการ (UUID) ให้รายการเก่าที่ยังไม่มี เรียกใช้เองครั้งเดียวหลังอัปเดต ไม่แก้ข้อมูลอื่นในแถว
function backfillTxnIds() {
  var sheet = sheet_('txns');
  var last = sheet.getLastRow();
  if (last < 2) return 0;
  var col = def_('txns').head.indexOf('รหัสรายการ (UUID)') + 1; // ไม่ใช่คอลัมน์สุดท้ายเสมอไป (มีคอลัมน์ช่องทางชำระต่อท้าย)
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
  var def = def_(key);
  if (def.chain) {
    var at = sigAt_(def);
    var prev = start > 2 ? String(sheet.getRange(start - 1, at + 1).getValues()[0][0]) : 'GENESIS';
    rows = rows.map(function (r) {
      var row = r.slice(0, def.head.length);
      while (row.length < def.head.length) row.push('');
      var sig = chainSig_(prev, row.filter(function (_, c) { return c !== at; }));
      prev = sig;
      row[at] = sig;
      return row;
    });
  }
  var missing = start + rows.length - 1 - sheet.getMaxRows();
  if (missing > 0) sheet.insertRowsAfter(sheet.getMaxRows(), missing + 200);
  // แถวที่สั้นกว่าหัวตารางเติมช่องว่างให้ครบ (Sheets ไม่ยอมรับแถวที่ความกว้างไม่เท่ากับช่วง)
  rows = rows.map(function (r) { var row = r.slice(0, def.head.length); while (row.length < def.head.length) row.push(''); return row; });
  var range = sheet.getRange(start, 1, rows.length, def.head.length);
  range.setNumberFormats(rows.map(function () {
    return def.head.map(function (_, i) { return def.numeric.indexOf(i + 1) >= 0 ? '#,##0.00' : '@'; });
  }));
  range.setValues(rows);
}
