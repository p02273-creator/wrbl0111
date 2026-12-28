/**
 * ตัวกลางหน้าฐานข้อมูล: รับคำสั่งจาก Worker แล้วเลือกว่าจะตอบจาก SQLite หรือส่งต่อไป Apps Script
 *
 * - ก่อนย้ายข้อมูล (ค่าเริ่มต้น): ส่งต่อทุกคำสั่งไปที่ Apps Script เหมือนเดิม Google Sheets ยังเป็นฐานข้อมูลหลัก
 * - หลังกด "ย้ายมาใช้ SQLite": ตอบจาก SQLite ทั้งหมด (เร็วกว่า) ทุกการเปลี่ยนแปลงเข้าคิว แล้วส่งตามไปเขียนใน Google Sheets
 *   เป็นสำเนาที่ซิงค์ตามเสมอ (ทางเดียว: SQLite ไปชีต) การแก้ชีตด้วยมือจะไม่ถูกอ่านกลับเข้ามา
 * - ย้อนกลับมาใช้ชีตเป็นหลักได้เมื่อคิวหมดแล้วเท่านั้น (ชีตครบ ไม่มีอะไรตกหล่น)
 * ไฟล์นี้ไม่มีโค้ดเฉพาะของ Cloudflare จึงทดสอบใน Node ได้
 */
import { SqlStore } from './sqlite-store.js';

const CORE_SHEETS = ['members', 'txns', 'closings'];
const DUMP_PAGE = 1000;
const MAX_BACKOFF_MS = 15 * 60 * 1000;

export class Hub {
  constructor({ sql, secret, defs, scriptUrl, fetchFn = (url, init) => globalThis.fetch(url, init), now = () => Date.now(), schedule = () => {}, trigger = (fn) => { fn().catch(() => {}); } }) {
    this.store = new SqlStore(sql, { secret, defs, now });
    this.sql = sql;
    this.secret = secret;
    this.scriptUrl = scriptUrl;
    // เรียกผ่านฟังก์ชันห่อ ไม่เก็บ fetch ของระบบไว้เป็นเมธอดของวัตถุนี้ เพราะ Cloudflare ปฏิเสธการเรียก fetch ที่ this ไม่ใช่ตัวมันเอง (Illegal invocation)
    this.fetchFn = (url, init) => fetchFn(url, init);
    this.now = now;
    this.schedule = schedule;
    this.trigger = trigger;
    this.draining = false;
  }

  get primary() { return this.store.meta('primary') === '1'; }

  /** เรียก Apps Script ตัวจริง (ใช้ทั้งส่งต่อและส่งสำเนา) */
  async script(body) {
    try {
      const res = await this.fetchFn(this.scriptUrl, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify({ ...body, secret: this.secret }) });
      return JSON.parse(await res.text());
    } catch (err) {
      return { ok: false, error: 'unreachable' };
    }
  }

  async handle(request) {
    const { secret, ...req } = request; // รหัสลับของ Worker ไม่จำเป็นที่นี่ ตัวกลางใช้ของตัวเอง
    if (req.op === 'scriptInfo') return this.script({ op: 'info' });
    if (req.op === 'sqlStatus') return { ok: true, data: this.status() };
    if (req.op === 'sqlImport') return this.importFromSheet();
    if (req.op === 'sqlSync') { await this.drain(); return { ok: true, data: this.status() }; }
    if (req.op === 'sqlVerify') return this.verifyAgainstSheet();
    if (req.op === 'sqlRevert') return this.revert();
    if (req.op === 'sqlSkip') return this.skipStuck();
    if (!this.primary) {
      if (this.store.meta('importing') === '1' && req.op === 'commit') return { ok: false, error: 'busy' };
      return this.script(req);
    }
    const reply = await this.store.handle(req);
    if (reply.ok && req.op === 'commit' && this.pending() > 0) this.trigger(() => this.drain());
    return reply;
  }

  /* ---------- คิวส่งสำเนาไป Google Sheets ---------- */

  pending() { return this.sql.all('SELECT COUNT(*) AS c FROM mirror')[0].c; }

  async drain() {
    if (this.draining || !this.primary) return;
    this.draining = true;
    try {
      for (;;) {
        const row = this.sql.all('SELECT id, body, tries FROM mirror ORDER BY id LIMIT 1')[0];
        if (!row) break;
        const entry = JSON.parse(row.body);
        const req = entry.kind === 'migrate' ? { op: 'migrate', sheets: entry.sheets, hash: entry.hash } : { op: 'commit', ops: entry.ops, requestKey: 'mirror:' + row.id };
        const reply = await this.script(req);
        if (reply.ok && !(reply.data && reply.data.conflict)) {
          this.sql.run('DELETE FROM mirror WHERE id = ?', [row.id]);
          this.store.setMeta('lastSyncAt', this.now());
          this.store.setMeta('lastError', '');
        } else {
          const error = String((reply && reply.error) || 'ไม่ทราบสาเหตุ').slice(0, 200);
          this.sql.run('UPDATE mirror SET tries = tries + 1, error = ? WHERE id = ?', [error, row.id]);
          this.store.setMeta('lastError', error);
          this.schedule(Math.min(30000 * 2 ** row.tries, MAX_BACKOFF_MS));
          break;
        }
      }
    } finally { this.draining = false; }
  }

  status() {
    const head = this.sql.all('SELECT id, tries, error, at FROM mirror ORDER BY id LIMIT 1')[0] || null;
    const counts = {};
    for (const key of Object.keys(this.store.defs())) counts[key] = this.sql.all('SELECT COUNT(*) AS c FROM rows WHERE sheet = ?', [key])[0].c;
    return {
      primary: this.primary, importing: this.store.meta('importing') === '1', mirror: this.store.mirrorOn(),
      pending: this.pending(), stuck: head && head.tries > 0 ? { id: head.id, tries: head.tries, error: head.error } : null,
      lastSyncAt: Number(this.store.meta('lastSyncAt', '0')) || null, lastError: this.store.meta('lastError'), importedAt: Number(this.store.meta('importedAt', '0')) || null, counts
    };
  }

  /** ข้ามรายการที่ติดค้างในคิว (ใช้เมื่อ Google Sheets ไม่ยอมรับรายการนั้นจริง ๆ ต้องตรวจสอบความตรงกันหลังจากนั้น) */
  skipStuck() {
    const head = this.sql.all('SELECT id, tries FROM mirror ORDER BY id LIMIT 1')[0];
    if (!head || !head.tries) return { ok: false, error: 'nothing' };
    this.sql.run('DELETE FROM mirror WHERE id = ?', [head.id]);
    this.store.setMeta('lastError', '');
    this.trigger(() => this.drain());
    return { ok: true, data: this.status() };
  }

  /* ---------- ย้ายข้อมูลจากชีตเข้า SQLite ครั้งแรก ---------- */

  async sheetRows(key, total) {
    const out = [];
    const first = await this.script({ op: 'dump', sheet: key, from: 0, limit: DUMP_PAGE });
    if (first.ok) {
      out.push(...first.data.rows);
      while (out.length < first.data.total) {
        const more = await this.script({ op: 'dump', sheet: key, from: out.length, limit: DUMP_PAGE });
        if (!more.ok || !more.data.rows.length) throw new Error('อ่านแผ่น ' + key + ' ไม่ครบ');
        out.push(...more.data.rows);
      }
      return out;
    }
    // สคริปต์รุ่นก่อน 8 ไม่มีคำสั่ง dump ใช้ query ได้ไม่เกิน 1000 แถว
    const q = await this.script({ op: 'query', sheet: key, limit: 1000 });
    if (!q.ok) return null; // แผ่นนี้ยังไม่ถูกสร้างในชีต ถือว่าว่าง
    if (q.data.total > q.data.rows.length) throw new Error(`แผ่น ${key} มี ${q.data.total} แถว เกินที่สคริปต์รุ่นเก่าอ่านได้ ให้อัปเดต Apps Script ก่อน`);
    return q.data.rows.map((r) => r.cells);
  }

  async importFromSheet() {
    if (this.primary) return { ok: false, error: 'already' };
    this.store.setMeta('importing', '1');
    try {
      const info = await this.script({ op: 'info' });
      if (!info.ok) return { ok: false, error: 'script-unreachable' };
      const read = await this.script({ op: 'read', props: { keys: 'key:', features: 'feature:', hooks: 'hook:', google: 'google:' } });
      if (!read.ok) return { ok: false, error: 'script-unreachable' };
      const d = read.data;
      const sheets = { members: d.members, txns: d.txns, closings: d.closings };
      for (const key of Object.keys(this.store.defs())) {
        if (CORE_SHEETS.includes(key)) continue;
        try { sheets[key] = await this.sheetRows(key); } catch (err) { return { ok: false, error: 'incomplete', message: err.message }; }
        if (sheets[key] === null) sheets[key] = [];
      }
      const props = [];
      for (const u of d.users || []) props.push(['user:' + u.name, u]);
      for (const g of d.groups || []) props.push(['group:' + g.id, g]);
      for (const k of d.props.keys || []) props.push(['key:' + k.id, k]);
      for (const h of d.props.hooks || []) props.push(['hook:' + h.id, h]);
      for (const f of d.props.features || []) props.push(['feature:' + f.key, f]);
      if ((d.props.google || [])[0]) props.push(['google:auth', d.props.google[0]]);
      this.sql.tx(() => {
        this.sql.run('DELETE FROM rows');
        this.sql.run('DELETE FROM props');
        this.sql.run('DELETE FROM mirror');
        this.sql.run("DELETE FROM meta WHERE k LIKE 'anchor:%'");
        for (const [key, rows] of Object.entries(sheets)) rows.forEach((cells, i) => this.store.writeRow(key, i + 2, cells));
        for (const [key, value] of props) this.store.setProp(key, JSON.stringify(value));
        if (d.setupCode) this.store.setProp('setupCode', d.setupCode);
        this.store.setMeta('version', d.version || 0);
        this.store.setMeta('schemaHash', d.schemaHash || '');
      });
      // ตรวจก่อนสลับ: จำนวนแถวต้องเท่ากับในชีต และลายเซ็นของบันทึกต้องต่อเนื่องเหมือนที่ชีตตรวจได้
      const mismatch = Object.entries(sheets).filter(([key, rows]) => this.sql.all('SELECT COUNT(*) AS c FROM rows WHERE sheet = ?', [key])[0].c !== rows.length).map(([k]) => k);
      // ผู้ตัดสินความถูกต้องของบันทึกคือการตรวจของชีตเอง (ตัวเดียวกับที่เปิดหน้าบันทึกการใช้งาน) ถ้าชีตตรวจผ่านแต่ SQLite คำนวณซ้ำแล้วไม่ตรง
      // แปลว่าข้อมูลถูกอ่านออกมาในรูปที่ต่างจากที่ชีตใช้ตรวจ จึงถือว่าส่วนเดิมผ่านแล้วและตรวจเฉพาะรายการใหม่จากจุดนี้ไป
      const sheetVerdict = await this.script({ op: 'verifyLog' });
      if (!sheetVerdict.ok) { this.sql.run('DELETE FROM rows'); this.sql.run('DELETE FROM props'); return { ok: false, error: 'script-unreachable' }; }
      const sheetOk = sheetVerdict.data.ok !== false;
      const mine = await this.store.verify('activity').catch(() => ({ ok: true }));
      if (mismatch.length || !sheetOk) {
        this.sql.run('DELETE FROM rows');
        this.sql.run('DELETE FROM props');
        const bad = sheetVerdict.data && sheetVerdict.data.badRow;
        return { ok: false, error: 'verify-failed', message: mismatch.length ? 'จำนวนแถวไม่ตรง: ' + mismatch.join(', ') : `ชีตตรวจพบว่าบันทึกถูกแก้ไขหรือลบ เริ่มที่แถว ${bad} ของแผ่น "บันทึกทุกคำขอ" (ดูที่แท็บผู้ดูแล > บันทึกการใช้งาน)` };
      }
      if (!mine.ok) {
        const rows = sheets.activity || [];
        const def = this.store.def('activity');
        this.store.setMeta('anchor:activity', JSON.stringify({ n: rows.length, sig: String(rows.length ? rows[rows.length - 1][SqlStore.sigAt(def)] : '') }));
      }
      this.store.setMeta('mirror', 'on');
      this.store.setMeta('primary', '1');
      this.store.setMeta('importedAt', this.now());
      this.store.setMeta('lastError', '');
      return { ok: true, data: this.status() };
    } finally { this.store.setMeta('importing', '0'); }
  }

  /** เทียบจำนวนแถวในฐานข้อมูลกับในชีต (ถ้ายังมีรายการรอส่ง ชีตจะตามหลังอยู่ชั่วคราว) */
  async verifyAgainstSheet() {
    if (!this.primary) return { ok: false, error: 'not-primary' };
    const rows = [];
    for (const [key, def] of Object.entries(this.store.defs())) {
      if (def.archived) continue;
      const mine = this.sql.all('SELECT COUNT(*) AS c FROM rows WHERE sheet = ?', [key])[0].c;
      const q = await this.script({ op: 'query', sheet: key, limit: 1 });
      rows.push({ sheet: key, name: def.name, sqlite: mine, sheet_rows: q.ok ? q.data.total : null });
    }
    const pending = this.pending();
    return { ok: true, data: { pending, rows, same: rows.every((r) => r.sqlite === r.sheet_rows) } };
  }

  /** กลับไปใช้ชีตเป็นฐานข้อมูลหลัก ทำได้เมื่อคิวส่งสำเนาหมดแล้ว (ชีตครบทุกรายการ) */
  async revert() {
    if (!this.primary) return { ok: false, error: 'not-primary' };
    await this.drain();
    if (this.pending() > 0) return { ok: false, error: 'pending', message: 'ยังมีรายการรอส่งไปชีต ' + this.pending() + ' รายการ' };
    this.store.setMeta('primary', '0');
    this.store.setMeta('mirror', 'off');
    return { ok: true, data: this.status() };
  }
}
