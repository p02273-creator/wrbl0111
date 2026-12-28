/**
 * Durable Object ที่เก็บ SQLite (ใช้ ctx.storage.sql ของ Cloudflare) ตัวเดียวทั้งระบบ
 * ทุกคำขอเข้าทีละรายการ จึงไม่มีสองคนเขียนแทรกกัน ตรรกะทั้งหมดอยู่ใน db-hub.js และ sqlite-store.js ที่ทดสอบใน Node
 * (ไม่ใช้ class DurableObject จาก cloudflare:workers เพื่อให้ไฟล์นี้โหลดใน Node ได้ ใช้รูปแบบ constructor(state, env) แบบเดิม)
 */
import { Hub } from './db-hub.js';
import { durableSql } from './sqlite-store.js';
import { schemaFor } from './schema.js';

export class WrblDb {
  constructor(state, env) {
    this.state = state;
    this.hub = new Hub({
      sql: durableSql(state.storage), secret: env.API_SECRET, defs: schemaFor(8), scriptUrl: env.APPS_SCRIPT_URL,
      schedule: (ms) => { state.storage.setAlarm(Date.now() + ms).catch(() => {}); },
      trigger: (fn) => { state.waitUntil ? state.waitUntil(fn().catch(() => {})) : fn().catch(() => {}); }
    });
  }

  async fetch(request) {
    return Response.json(await this.hub.handle(await request.json()));
  }

  /** ส่งสำเนาที่ค้างอยู่ต่อ (ตั้งเวลาไว้เมื่อส่งไม่สำเร็จ) */
  async alarm() {
    await this.hub.drain();
    if (this.hub.pending() > 0) this.state.storage.setAlarm(Date.now() + 60000).catch(() => {});
  }
}
