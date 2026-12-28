/**
 * ฐานข้อมูลหลักแบบ SQLite: ทำงานเหมือน Apps Script ตัวเชื่อม (apps-script/Code.gs) ทุกคำสั่ง
 * (read, commit, query, migrate, verify, info, logTail, verifyLog) แต่เก็บข้อมูลใน SQLite
 * Worker จึงเรียกใช้ได้เหมือนเดิมโดยไม่ต้องแก้กฎการเงินแม้แต่บรรทัดเดียว
 *
 * โครงสร้าง: แผ่นงานทุกแผ่นเก็บเป็นตาราง rows(sheet, n, cells) โดย n คือเลขแถวเดียวกับในชีต
 * ใช้ได้ทั้งใน Durable Object (ctx.storage.sql) และใน Node (node:sqlite) ผ่านตัวห่อ { all, run, tx }
 * ไฟล์นี้ไม่มีโค้ดของ Cloudflare จึงทดสอบใน Node ได้
 */
export const STORE_ADAPTER = 8;
const MAX_LOCK_SECONDS = 15 * 60;
const SECRET_PROPS = ['apiSecret', 'sheetId', 'version', 'schemaHash'];
const enc = new TextEncoder();

const clientError = (message) => Object.assign(new Error(message), { client: true });

const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));

/** ตัวห่อ node:sqlite ให้เป็นรูปแบบเดียวกับที่ SqlStore ใช้ */
export function nodeSql(db) {
  return {
    all: (q, p = []) => db.prepare(q).all(...p).map((r) => ({ ...r })),
    run: (q, p = []) => { db.prepare(q).run(...p); },
    exec: (q) => db.exec(q),
    tx: (fn) => { db.exec('BEGIN'); try { const out = fn(); db.exec('COMMIT'); return out; } catch (err) { db.exec('ROLLBACK'); throw err; } }
  };
}

/** ตัวห่อ ctx.storage ของ Durable Object */
export function durableSql(storage) {
  return {
    all: (q, p = []) => storage.sql.exec(q, ...p).toArray(),
    run: (q, p = []) => { storage.sql.exec(q, ...p); },
    // แยกทีละคำสั่ง ไม่พึ่งว่า exec รองรับหลายคำสั่งในข้อความเดียวหรือไม่
    exec: (q) => { for (const statement of q.split(';').map((x) => x.trim()).filter(Boolean)) storage.sql.exec(statement); },
    tx: (fn) => storage.transactionSync(fn)
  };
}

export class SqlStore {
  /** defs = แผนผังเริ่มต้น (worker/schema.js) ใช้เมื่อยังไม่เคยมีแผนผังในฐานข้อมูล */
  constructor(sql, { secret, defs, now = () => Date.now() }) {
    this.sql = sql;
    this.secret = secret;
    this.now = now;
    this.queue = Promise.resolve();
    sql.exec(`
      CREATE TABLE IF NOT EXISTS rows (sheet TEXT NOT NULL, n INTEGER NOT NULL, cells TEXT NOT NULL, PRIMARY KEY (sheet, n));
      CREATE TABLE IF NOT EXISTS props (k TEXT PRIMARY KEY, v TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS cache (k TEXT PRIMARY KEY, v TEXT NOT NULL, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sheet_defs (k TEXT PRIMARY KEY, def TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS mirror (id INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT NOT NULL, at INTEGER NOT NULL, tries INTEGER NOT NULL DEFAULT 0, error TEXT NOT NULL DEFAULT '');
    `);
    if (!sql.all('SELECT k FROM sheet_defs LIMIT 1').length) {
      for (const [key, def] of Object.entries(defs || {})) sql.run('INSERT INTO sheet_defs (k, def) VALUES (?, ?)', [key, JSON.stringify(def)]);
    }
  }

  /** คำขอทีละรายการตามลำดับ (กันสองคำขอแทรกกันตอนรอการคำนวณลายเซ็น) */
  serial(fn) {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => {});
    return run;
  }

  /* ---------- meta, props, cache ---------- */

  meta(key, fallback = '') { const r = this.sql.all('SELECT v FROM meta WHERE k = ?', [key]); return r.length ? r[0].v : fallback; }
  setMeta(key, value) { this.sql.run('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v', [key, String(value)]); }
  version() { return Number(this.meta('version', '0')); }

  prop(key) { const r = this.sql.all('SELECT v FROM props WHERE k = ?', [key]); return r.length ? r[0].v : null; }
  setProp(key, value) { this.sql.run('INSERT INTO props (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v', [key, String(value)]); }
  delProp(key) { this.sql.run('DELETE FROM props WHERE k = ?', [key]); }
  propsWithPrefix(prefix) { return this.sql.all('SELECT k, v FROM props WHERE substr(k, 1, ?) = ? ORDER BY k', [prefix.length, prefix]); }

  cacheGet(key) {
    const r = this.sql.all('SELECT v, expires FROM cache WHERE k = ?', [key]);
    if (!r.length) return null;
    if (r[0].expires <= this.now()) { this.sql.run('DELETE FROM cache WHERE k = ?', [key]); return null; }
    return r[0].v;
  }
  cachePut(key, value, seconds) { this.sql.run('INSERT INTO cache (k, v, expires) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v, expires = excluded.expires', [key, String(value), this.now() + Number(seconds || 60) * 1000]); }
  cacheDel(key) { this.sql.run('DELETE FROM cache WHERE k = ?', [key]); }

  /* ---------- แผนผังแผ่นงาน ---------- */

  defs() { return Object.fromEntries(this.sql.all('SELECT k, def FROM sheet_defs').map((r) => [r.k, JSON.parse(r.def)])); }
  def(key) { const r = this.sql.all('SELECT def FROM sheet_defs WHERE k = ?', [String(key)]); if (!r.length) throw clientError('ไม่รู้จักแผ่นงาน ' + key); return JSON.parse(r[0].def); }

  /* ---------- แถว ---------- */

  rawRows(key) { return this.sql.all('SELECT n, cells FROM rows WHERE sheet = ? ORDER BY n', [key]).map((r) => ({ n: r.n, cells: JSON.parse(r.cells) })); }
  padded(cells, width) { const out = cells.slice(0, width); while (out.length < width) out.push(''); return out; }
  rows(key) { const w = this.def(key).head.length; return this.rawRows(key).map((r) => this.padded(r.cells, w)); }
  lastRow(key) { const r = this.sql.all('SELECT MAX(n) AS m FROM rows WHERE sheet = ?', [key]); return r[0].m || 1; }

  colIndex(def, col) {
    if (typeof col === 'number') { if (col < 1 || col > def.head.length) throw clientError('คอลัมน์เกินช่วง'); return col - 1; }
    const i = def.head.indexOf(String(col));
    if (i < 0) throw clientError('ไม่พบคอลัมน์ ' + col);
    return i;
  }

  static compare(a, b) {
    const x = Number(a), y = Number(b);
    if (a !== '' && b !== '' && !Number.isNaN(x) && !Number.isNaN(y)) return x < y ? -1 : x > y ? 1 : 0;
    const s = String(a), t = String(b);
    return s < t ? -1 : s > t ? 1 : 0;
  }

  static match(cell, op, value) {
    if (op === '=') return String(cell) === String(value);
    if (op === '!=') return String(cell) !== String(value);
    if (op === '>') return SqlStore.compare(cell, value) > 0;
    if (op === '>=') return SqlStore.compare(cell, value) >= 0;
    if (op === '<') return SqlStore.compare(cell, value) < 0;
    if (op === '<=') return SqlStore.compare(cell, value) <= 0;
    if (op === 'in') return (value || []).map(String).includes(String(cell));
    if (op === 'prefix') return String(cell).startsWith(String(value));
    throw clientError('เงื่อนไขไม่ถูกต้อง ' + op);
  }

  matching(key, where) {
    const def = this.def(key);
    const conds = (where || []).map((w) => [this.colIndex(def, w[0]), w[1], w[2]]);
    const out = [];
    this.rows(key).forEach((cells, i) => { if (conds.every((c) => SqlStore.match(cells[c[0]], c[1], c[2]))) out.push({ row: i + 2, cells }); });
    return out;
  }

  query(req) {
    const key = String(req.sheet);
    const found = this.matching(key, req.where);
    if (req.groupBy !== undefined) {
      const d = this.def(key), g = this.colIndex(d, req.groupBy), s = this.colIndex(d, req.sum), groups = {};
      for (const r of found) { const k = String(r.cells[g]); groups[k] = (groups[k] || 0) + (Number(r.cells[s]) || 0); }
      return { total: found.length, groups };
    }
    if (req.order === 'desc') found.reverse();
    const limit = Math.min(Number(req.limit) || 200, 1000);
    return { head: this.def(key).head, total: found.length, rows: found.slice(0, limit) };
  }

  /* ---------- อ่าน ---------- */

  read(req) {
    let locked = false;
    for (const a of req.attempts || []) {
      const n = Number(this.cacheGet('fail:' + a[0]) || 0);
      if (n >= Number(a[1])) locked = true; else this.cachePut('fail:' + a[0], String(n + 1), MAX_LOCK_SECONDS);
    }
    const done = req.requestKey ? this.cacheGet(req.requestKey) : null;
    const parsed = (prefix) => this.propsWithPrefix(prefix).map((r) => { try { return JSON.parse(r.v); } catch { return r.v; } });
    const extra = {};
    for (const [alias, q] of Object.entries(req.extra || {})) extra[alias] = this.query(q);
    const groups = {};
    for (const [alias, prefix] of Object.entries(req.props || {})) {
      if (!String(prefix)) throw clientError('ต้องระบุคำขึ้นต้น');
      groups[alias] = this.propsWithPrefix(String(prefix)).filter((r) => !SECRET_PROPS.includes(r.k) && r.k !== 'setupCode' && !r.k.startsWith('schema:'))
        .map((r) => { try { return JSON.parse(r.v); } catch { return r.v; } });
    }
    return {
      adapter: STORE_ADAPTER, schemaHash: this.meta('schemaHash'), version: this.version(), locked,
      done: done ? JSON.parse(done) : null, revoked: Boolean(req.revokedKey && this.cacheGet(req.revokedKey)),
      members: this.rows('members'), txns: this.rows('txns'), closings: this.rows('closings'),
      users: parsed('user:'), groups: parsed('group:'), setupCode: this.prop('setupCode') || '', extra, props: groups
    };
  }

  /* ---------- ลายเซ็นต่อเนื่อง ---------- */

  async sig(prev, cells) {
    const parts = cells.map(String);
    while (parts.length && parts[parts.length - 1] === '') parts.pop();
    const key = await crypto.subtle.importKey('raw', enc.encode(this.secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    return b64(await crypto.subtle.sign('HMAC', key, enc.encode(prev + '|' + parts.join('|'))));
  }

  static sigAt(def) { return def.sigCol !== undefined ? def.sigCol : def.head.length - 1; }

  /** ลายเซ็นรุ่นเดิม (ก่อน adapter 6): ไม่ตัดช่องว่างท้ายแถว ใช้เฉพาะคอลัมน์ก่อนลายเซ็น */
  async legacySig(prev, cells) {
    const key = await crypto.subtle.importKey('raw', enc.encode(this.secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    return b64(await crypto.subtle.sign('HMAC', key, enc.encode(prev + '|' + cells.map(String).join('|'))));
  }

  async verify(key) {
    const def = this.def(key);
    if (!def.chain) throw clientError('แผ่นนี้ไม่มีลายเซ็นต่อเนื่อง');
    const rows = this.rows(key).map((r) => r.map(String));
    let prev = 'GENESIS';
    const at = SqlStore.sigAt(def);
    // แถวที่ชีตตรวจผ่านแล้วตอนย้ายข้อมูล (จุดยึด) ไม่ต้องคำนวณใหม่ ตรวจเฉพาะว่าแถวสุดท้ายของส่วนนั้นยังเหมือนตอนย้าย แล้วตรวจต่อจากนั้นไป
    let from = 0;
    const anchor = this.meta('anchor:' + key);
    if (anchor) {
      const { n, sig } = JSON.parse(anchor);
      if (rows.length < n || (n > 0 && rows[n - 1][at] !== sig)) return { total: rows.length, ok: false, badRow: Math.max(2, Math.min(rows.length, n) + 1) };
      prev = n > 0 ? sig : 'GENESIS';
      from = n;
    }
    for (let i = from; i < rows.length; i++) {
      let sig = await this.sig(prev, rows[i].filter((_, c) => c !== at));
      if (rows[i][at] !== sig) {
        sig = await this.legacySig(prev, rows[i].slice(0, at));
        if (rows[i][at] !== sig) return { total: rows.length, ok: false, badRow: i + 2 };
      }
      prev = sig;
    }
    return { total: rows.length, ok: true, badRow: 0 };
  }

  logTail(limit) {
    const rows = this.rows('activity').map((r) => r.map(String));
    return { total: rows.length, rows: rows.slice(-Math.min(limit, 500)).reverse() };
  }

  /* ---------- คิวส่งต่อไป Google Sheets (ฐานข้อมูลสำรองที่ซิงค์ตาม) ---------- */

  mirrorOn() { return this.meta('mirror') === 'on'; }

  /** คำสั่งที่ต้องไปอยู่ในชีตด้วย: แถวและค่าตั้งค่า (ตัวนับล็อกอิน ตัวล็อกการอัปเดตสคริปต์ และกุญแจชั่วคราวไม่ต้อง) */
  static mirrored(ops) {
    return ops.filter((o) => ['append', 'set', 'update'].includes(o.op) || ((o.op === 'setProp' || o.op === 'delProp') && o.key !== 'scriptsync'));
  }

  enqueueMirror(entry) { this.sql.run('INSERT INTO mirror (body, at) VALUES (?, ?)', [JSON.stringify(entry), this.now()]); }

  /* ---------- เขียน ---------- */

  precheck(o) {
    const protectedKey = (k) => SECRET_PROPS.includes(k) || k === 'setupCode' || String(k).startsWith('schema:');
    if (o.op === 'append') {
      const d = this.def(o.sheet);
      for (const r of o.rows || []) if (!Array.isArray(r) || r.length > d.head.length) throw clientError('จำนวนช่องในแถวไม่ตรงกับแผ่น ' + d.name);
    } else if (o.op === 'set') {
      const s = this.def(o.sheet);
      if (s.appendOnly || s.chain) throw clientError('แผ่นนี้เพิ่มได้อย่างเดียว แก้ไม่ได้: ' + s.name);
    } else if (o.op === 'update') {
      const u = this.def(String(o.sheet));
      if (u.appendOnly || u.chain) throw clientError('แผ่นนี้เพิ่มได้อย่างเดียว แก้ไม่ได้: ' + u.name);
      const n = this.matching(String(o.sheet), o.where).length;
      if (n !== 1) throw clientError('คำสั่งแก้ต้องตรงกับหนึ่งแถว แต่พบ ' + n);
    } else if (o.op === 'setProp') {
      if (protectedKey(o.key)) throw clientError('คีย์นี้ตั้งผ่านคำสั่งทั่วไปไม่ได้');
    } else if (o.op === 'delProp') {
      if (SECRET_PROPS.includes(o.key) || String(o.key).startsWith('schema:')) throw clientError('คีย์นี้ลบผ่านคำสั่งทั่วไปไม่ได้');
    } else if (o.op !== 'cachePut' && o.op !== 'cacheDel') throw clientError('คำสั่งเขียนไม่ถูกต้อง');
  }

  writeRow(key, n, cells) { this.sql.run('INSERT INTO rows (sheet, n, cells) VALUES (?, ?, ?) ON CONFLICT(sheet, n) DO UPDATE SET cells = excluded.cells', [key, n, JSON.stringify(cells)]); }

  setCells(key, n, col, values) {
    const width = this.def(key).head.length;
    const existing = this.sql.all('SELECT cells FROM rows WHERE sheet = ? AND n = ?', [key, n]);
    const cells = existing.length ? this.padded(JSON.parse(existing[0].cells), Math.max(width, col - 1 + values.length)) : Array(Math.max(width, col - 1 + values.length)).fill('');
    values.forEach((v, i) => { cells[col - 1 + i] = v; });
    this.writeRow(key, n, cells);
  }

  /** แถวที่จะต่อท้าย (ถ้าแผ่นมีลายเซ็นต่อเนื่อง คำนวณลายเซ็นให้ ต้องทำก่อนเริ่มเขียนเพราะต้องรอการคำนวณ) */
  async prepareAppend(def, key, rows) {
    const width = def.head.length;
    if (!def.chain) return rows.map((r) => this.padded(r, width));
    const at = SqlStore.sigAt(def);
    const last = this.lastRow(key);
    let prev = last > 1 ? String(this.padded(this.rawRows(key).at(-1).cells, width)[at]) : 'GENESIS';
    const out = [];
    for (const r of rows) {
      const row = this.padded(r, width);
      const sig = await this.sig(prev, row.filter((_, c) => c !== at));
      prev = sig;
      row[at] = sig;
      out.push(row);
    }
    return out;
  }

  async commit(req) {
    if (req.requestKey) { const done = this.cacheGet(req.requestKey); if (done) return { done: JSON.parse(done) }; }
    if (req.expect !== undefined && req.expect !== this.version()) return { conflict: true };
    for (const o of req.ops) this.precheck(o);
    // ต่อท้ายหลายครั้งในแผ่นลายเซ็นเดียวกันในคำสั่งเดียว ต้องต่อจากแถวที่เพิ่งเพิ่ม จึงคำนวณทีละคำสั่งตามลำดับ
    const prepared = [];
    const pending = new Map();
    for (const o of req.ops) {
      if (o.op !== 'append') { prepared.push(null); continue; }
      const def = this.def(o.sheet);
      const prior = pending.get(o.sheet);
      let rows;
      if (def.chain && prior) {
        // ต่อจากลายเซ็นของแถวสุดท้ายที่ยังไม่ได้เขียน
        const width = def.head.length, at = SqlStore.sigAt(def);
        let prev = String(prior.at(-1)[at]);
        rows = [];
        for (const r of o.rows) {
          const row = this.padded(r, width);
          const sig = await this.sig(prev, row.filter((_, c) => c !== at));
          prev = sig; row[at] = sig; rows.push(row);
        }
      } else rows = await this.prepareAppend(def, o.sheet, o.rows || []);
      pending.set(o.sheet, [...(pending.get(o.sheet) || []), ...rows]);
      prepared.push(rows);
    }
    this.sql.tx(() => {
      req.ops.forEach((o, i) => {
        if (o.op === 'append') {
          let n = this.lastRow(o.sheet);
          for (const row of prepared[i]) this.writeRow(o.sheet, ++n, row);
        } else if (o.op === 'set') this.setCells(o.sheet, o.row, o.col, o.values);
        else if (o.op === 'update') {
          const def = this.def(String(o.sheet));
          const found = this.matching(String(o.sheet), o.where);
          for (const [col, value] of Object.entries(o.values || {})) this.setCells(String(o.sheet), found[0].row, this.colIndex(def, col) + 1, [value]);
        } else if (o.op === 'setProp') this.setProp(o.key, o.value);
        else if (o.op === 'delProp') this.delProp(o.key);
        else if (o.op === 'cachePut') this.cachePut(o.key, '1', o.ttl);
        else if (o.op === 'cacheDel') this.cacheDel(o.key);
      });
      if (req.expect !== undefined) this.setMeta('version', req.expect + 1);
      if (req.requestKey) this.cachePut(req.requestKey, JSON.stringify({ result: req.result }), 3600);
      const toSheet = SqlStore.mirrored(req.ops);
      if (this.mirrorOn() && toSheet.length) this.enqueueMirror({ kind: 'commit', ops: toSheet });
    });
    return {};
  }

  /* ---------- แผนผังแผ่นงาน ---------- */

  static cleanDef(key, d) {
    if (!/^[a-z][A-Za-z0-9]{0,30}$/.test(key)) throw clientError('ชื่อแผ่น (key) ไม่ถูกต้อง: ' + key);
    const head = (d.head || []).map(String);
    if (!d.name || String(d.name).length > 60 || /[[\]*?:/\\]/.test(String(d.name))) throw clientError('ชื่อแผ่นงานไม่ถูกต้อง: ' + key);
    if (!head.length || head.length > 60) throw clientError('จำนวนคอลัมน์ไม่ถูกต้อง: ' + key);
    const seen = {};
    for (const h of head) { if (!h || seen[h]) throw clientError('หัวคอลัมน์ว่างหรือซ้ำ: ' + key); seen[h] = true; }
    const out = {
      name: String(d.name), head, numeric: (d.numeric || []).map(Number), timeCols: (d.timeCols || []).map(Number),
      appendOnly: Boolean(d.appendOnly || d.chain), chain: Boolean(d.chain), lazy: Boolean(d.lazy), archived: Boolean(d.archived)
    };
    if (d.sigCol !== undefined) {
      out.sigCol = Number(d.sigCol);
      if (!out.chain || !(out.sigCol >= 0 && out.sigCol < head.length)) throw clientError('sigCol ไม่ถูกต้อง: ' + key);
    }
    return out;
  }

  /** กติกาเดียวกับ Apps Script: เพิ่มแผ่นหรือคอลัมน์ท้ายตารางได้ ไม่เปลี่ยนชื่อ ไม่สลับ ไม่ลบ ไม่ลดข้อห้าม */
  migrate(req) {
    const current = this.defs(), changed = [], warnings = [], names = {};
    for (const [k, v] of Object.entries(current)) names[v.name] = k;
    for (const [key, raw] of Object.entries(req.sheets || {})) {
      const next = SqlStore.cleanDef(key, raw), old = current[key];
      if (names[next.name] && names[next.name] !== key) { warnings.push(key + ': ชื่อแผ่นซ้ำกับ ' + names[next.name]); continue; }
      if (old) {
        const same = old.name === next.name && old.head.every((h, i) => next.head[i] === h) && (!old.appendOnly || next.appendOnly) && (!old.chain || next.chain)
          && (!old.chain || SqlStore.sigAt(old) === SqlStore.sigAt(next));
        if (!same) { warnings.push(key + ': เปลี่ยนคอลัมน์เดิมหรือลดข้อห้ามไม่ได้ ข้ามไป'); continue; }
      }
      if (!old || JSON.stringify(old) !== JSON.stringify(next)) {
        this.sql.run('INSERT INTO sheet_defs (k, def) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET def = excluded.def', [key, JSON.stringify(next)]);
        changed.push(key);
      }
      names[next.name] = key;
    }
    if (req.hash) this.setMeta('schemaHash', req.hash);
    if (this.mirrorOn() && (changed.length || req.hash)) this.enqueueMirror({ kind: 'migrate', sheets: req.sheets, hash: req.hash });
    return { changed, warnings, schemaHash: this.meta('schemaHash') };
  }

  /* ---------- ตัวรับคำสั่ง (รูปแบบเดียวกับ doPost ของ Apps Script) ---------- */

  handle(req) {
    return this.serial(async () => {
      try {
        if (req.op === 'read') return { ok: true, data: this.read(req) };
        if (req.op === 'commit') return { ok: true, data: await this.commit(req) };
        if (req.op === 'query') return { ok: true, data: this.query(req) };
        if (req.op === 'logTail') return { ok: true, data: this.logTail(Number(req.limit) || 100) };
        if (req.op === 'verifyLog') return { ok: true, data: await this.verify('activity') };
        if (req.op === 'verify') return { ok: true, data: await this.verify(String(req.sheet)) };
        if (req.op === 'info') return { ok: true, data: { adapter: STORE_ADAPTER, schemaHash: this.meta('schemaHash'), version: this.version() } };
        if (req.op === 'migrate') return { ok: true, data: this.migrate(req) };
        return { ok: false, error: 'op' };
      } catch (err) {
        if (!err.client) console.error(err && err.stack || err);
        return { ok: false, error: 'script' };
      }
    });
  }
}
