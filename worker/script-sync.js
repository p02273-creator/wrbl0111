/**
 * อัปเดตโค้ด Apps Script (apps-script/Code.gs) ให้เองผ่าน Google Apps Script API เจ้าของไม่ต้องวางโค้ดด้วยมืออีก
 *
 * ขั้นตอน (ทำเฉพาะตอนที่ลายเซ็นโค้ดของ deployment ไม่ตรงกับโค้ดที่แนบมากับ Worker):
 *   1. ขอ access token จาก refresh token ของเจ้าของสคริปต์
 *   2. อ่าน deployment ปัจจุบัน จดเลขเวอร์ชันเดิมไว้ (ไว้ย้อนกลับ)
 *   3. อ่านไฟล์ทั้งหมดของโปรเจกต์ เปลี่ยนเฉพาะไฟล์ Code (ไฟล์ appsscript.json และไฟล์อื่นไม่ถูกแตะ)
 *   4. เขียนโปรเจกต์กลับ แล้วสร้างเวอร์ชันใหม่ (คำอธิบายมีลายเซ็นของโค้ดนี้)
 *   5. ชี้ deployment เดิมไปเวอร์ชันใหม่ ที่อยู่ /exec ไม่เปลี่ยน
 *   6. ตรวจว่าสคริปต์ใหม่ตอบถูกรุ่น ถ้าไม่ถูก ย้อนกลับเวอร์ชันเดิมให้ทันที
 * ความลับทั้งหมด (GOOGLE_*, APPS_SCRIPT_ID, APPS_SCRIPT_DEPLOYMENT_ID) เก็บเฉพาะใน Cloudflare
 */
import { SCRIPT_SOURCE, SCRIPT_HASH, SCRIPT_ADAPTER } from './script-source.js';

export const REQUIRED = ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_REFRESH_TOKEN', 'APPS_SCRIPT_ID', 'APPS_SCRIPT_DEPLOYMENT_ID'];
export const missingSettings = (env) => REQUIRED.filter((k) => !env[k]);
export const marker = () => `wrbl:${SCRIPT_HASH}`;
export { SCRIPT_ADAPTER, SCRIPT_HASH };

const PROJECTS = 'https://script.googleapis.com/v1/projects/';

class GoogleError extends Error {
  constructor(message, status = 0) { super(message); this.name = 'GoogleError'; this.status = status; }
}

function explain(status, body, what) {
  const reason = (body && body.error && (body.error.message || body.error.status || body.error)) || '';
  const text = typeof reason === 'string' ? reason : JSON.stringify(reason);
  if (/invalid_grant/.test(text)) return 'Google ไม่ยอมรับ refresh token (หมดอายุหรือถูกเพิกถอน) ต้องขอใหม่ตามขั้นตอนใน README';
  if (/invalid_client|unauthorized_client/.test(text)) return 'รหัส Client ของ Google ไม่ถูกต้อง (GOOGLE_CLIENT_ID หรือ GOOGLE_CLIENT_SECRET)';
  if (status === 403 && /Apps Script API/i.test(text)) return 'ยังไม่ได้เปิด Google Apps Script API ที่ script.google.com/home/usersettings';
  if (status === 403) return `Google ไม่อนุญาต (${what}) ตรวจว่าเปิด Apps Script API แล้ว และบัญชีที่ขอ refresh token เป็นเจ้าของสคริปต์`;
  if (status === 404) return `ไม่พบ ${what} ตรวจ APPS_SCRIPT_ID และ APPS_SCRIPT_DEPLOYMENT_ID`;
  if (status === 401) return 'Google ปฏิเสธ access token';
  return `Google ตอบผิดพลาดตอน ${what} (${status})${text ? ': ' + text.slice(0, 160) : ''}`;
}

async function accessToken(env, fetchFn) {
  const res = await fetchFn('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET, refresh_token: env.GOOGLE_REFRESH_TOKEN, grant_type: 'refresh_token' })
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.access_token) throw new GoogleError(explain(res.status, { error: body.error_description || body.error }, 'ขอ access token'), res.status);
  return body.access_token;
}

async function api(fetchFn, token, method, path, what, body) {
  const res = await fetchFn(PROJECTS + path, {
    method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {})
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new GoogleError(explain(res.status, json, what), res.status);
  return json;
}

const deploymentPath = (env) => `${encodeURIComponent(env.APPS_SCRIPT_ID)}/deployments/${encodeURIComponent(env.APPS_SCRIPT_DEPLOYMENT_ID)}`;

/** ดูว่า deployment ปัจจุบันใช้โค้ดล่าสุดหรือยัง (ไม่เขียนอะไร) */
export async function deployedStatus(env, fetchFn = globalThis.fetch) {
  const token = await accessToken(env, fetchFn);
  const dep = await api(fetchFn, token, 'GET', deploymentPath(env), 'อ่าน deployment');
  const config = dep.deploymentConfig || {};
  return { version: config.versionNumber || null, marker: config.description || '', upToDate: config.description === marker(), updateTime: dep.updateTime || '' };
}

/**
 * อัปเดตโค้ดและชี้ deployment ไปเวอร์ชันใหม่ verify() คืนเลขรุ่น (ADAPTER) ที่สคริปต์ที่ใช้อยู่ตอบมา
 * คืน { status: 'current' | 'updated' | 'rolled-back', ... } หรือโยน GoogleError
 */
export async function updateScript(env, { fetchFn = globalThis.fetch, verify, force = false, wait = (ms) => new Promise((r) => setTimeout(r, ms)), tries = 4 } = {}) {
  const token = await accessToken(env, fetchFn);
  const dep = await api(fetchFn, token, 'GET', deploymentPath(env), 'อ่าน deployment');
  const config = dep.deploymentConfig || {};
  if (!force && config.description === marker()) return { status: 'current', version: config.versionNumber || null };
  if (!config.versionNumber) throw new GoogleError('deployment นี้เป็นแบบ HEAD (ไม่มีเลขเวอร์ชัน) ต้องใช้ deployment แบบเวอร์ชัน (Deploy > Manage deployments > เลือกเวอร์ชัน)');
  const previous = { version: config.versionNumber, description: config.description || '' };

  const content = await api(fetchFn, token, 'GET', `${encodeURIComponent(env.APPS_SCRIPT_ID)}/content`, 'อ่านไฟล์ของโปรเจกต์');
  const files = Array.isArray(content.files) ? content.files : [];
  const target = files.find((f) => f.type === 'SERVER_JS' && /^Code(\.gs)?$/.test(f.name));
  if (!target) throw new GoogleError('ไม่พบไฟล์ Code ในโปรเจกต์ Apps Script จึงไม่แก้อะไรเลย (ไฟล์ที่พบ: ' + files.map((f) => f.name).join(', ') + ')');
  await api(fetchFn, token, 'PUT', `${encodeURIComponent(env.APPS_SCRIPT_ID)}/content`, 'เขียนไฟล์ของโปรเจกต์',
    { files: files.map((f) => (f === target ? { ...f, source: SCRIPT_SOURCE } : f)) });
  const version = await api(fetchFn, token, 'POST', `${encodeURIComponent(env.APPS_SCRIPT_ID)}/versions`, 'สร้างเวอร์ชันใหม่', { description: marker() });

  const point = (versionNumber, description) => api(fetchFn, token, 'PUT', deploymentPath(env), 'ชี้ deployment ไปเวอร์ชัน',
    { deploymentConfig: { scriptId: env.APPS_SCRIPT_ID, description, manifestFileName: config.manifestFileName || 'appsscript', versionNumber } });
  await point(version.versionNumber, marker());

  // ตรวจว่าสคริปต์ใหม่ใช้ได้จริง (deployment อาจใช้เวลาครู่หนึ่งกว่าจะมีผล) ถ้าไม่ผ่านย้อนกลับเวอร์ชันเดิมทันที
  let seen = null, failure = '';
  for (let i = 0; i < tries; i++) {
    try { seen = Number(await verify()); failure = ''; if (seen === SCRIPT_ADAPTER) break; } catch (err) { failure = (err && err.message) || 'ตรวจไม่ได้'; }
    if (i < tries - 1) await wait(2000);
  }
  if (seen === SCRIPT_ADAPTER) return { status: 'updated', from: previous.version, to: version.versionNumber, adapter: seen };
  await point(previous.version, previous.description);
  return { status: 'rolled-back', from: previous.version, to: version.versionNumber, adapter: seen, message: failure || `สคริปต์ใหม่ตอบรุ่น ${seen} แต่ควรเป็น ${SCRIPT_ADAPTER}` };
}

export { GoogleError };
