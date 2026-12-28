/**
 * เชื่อมบัญชี Google จากหน้าเว็บ (ไม่ต้องรันอะไรบนคอมพิวเตอร์) ผู้ดูแลกดปุ่ม ไปอนุญาตที่ Google แล้วกลับมาที่ /oauth/google/callback
 * Worker แลก code เป็น refresh token เอง แล้วเก็บแบบเข้ารหัส (AES-GCM ด้วยกุญแจที่ได้จาก API_SECRET ซึ่งอยู่เฉพาะใน Cloudflare)
 * ใน Script Properties ของ Apps Script จึงอ่านค่าที่เก็บไว้ไม่ออกถ้าไม่มี API_SECRET
 */
export const SCOPES = ['https://www.googleapis.com/auth/script.projects', 'https://www.googleapis.com/auth/script.deployments'];
export const CALLBACK_PATH = '/oauth/google/callback';
const STATE_MINUTES = 10;
const enc = new TextEncoder();
const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64 = (s) => Uint8Array.from(atob(String(s).replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

const secretKey = async (secret, purpose, usage, algo) => crypto.subtle.importKey('raw', await crypto.subtle.digest('SHA-256', enc.encode(`${purpose}|${secret}`)), algo, false, usage);

/** เก็บค่าลับแบบเข้ารหัส คืนข้อความที่เก็บใน Script Properties ได้ */
export async function seal(secret, plain) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await secretKey(secret, 'google-token', ['encrypt'], 'AES-GCM');
  return { iv: b64(iv), data: b64(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(plain))) };
}

export async function open(secret, sealed) {
  try {
    const key = await secretKey(secret, 'google-token', ['decrypt'], 'AES-GCM');
    return new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(sealed.iv) }, key, unb64(sealed.data)));
  } catch { return ''; }
}

/** state ที่ลงลายเซ็น กันคนอื่นสร้างลิงก์กลับมาเอง และหมดอายุใน 10 นาที */
export async function signState(secret, payload, nowMs = Date.now()) {
  const body = b64(enc.encode(JSON.stringify({ ...payload, nonce: b64(crypto.getRandomValues(new Uint8Array(12))), exp: nowMs + STATE_MINUTES * 60000 })));
  const key = await secretKey(secret, 'google-state', ['sign'], { name: 'HMAC', hash: 'SHA-256' });
  return body + '.' + b64(await crypto.subtle.sign('HMAC', key, enc.encode(body)));
}

export async function readState(secret, state, nowMs = Date.now()) {
  const [body = '', sig = ''] = String(state || '').slice(0, 2000).split('.');
  try {
    const key = await secretKey(secret, 'google-state', ['verify'], { name: 'HMAC', hash: 'SHA-256' });
    if (!(await crypto.subtle.verify('HMAC', key, unb64(sig), enc.encode(body)))) return null;
    const payload = JSON.parse(new TextDecoder().decode(unb64(body)));
    return payload.exp > nowMs ? payload : null;
  } catch { return null; }
}

export function authUrl({ clientId, redirect, state }) {
  const u = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  u.search = new URLSearchParams({ client_id: clientId, redirect_uri: redirect, response_type: 'code', scope: SCOPES.join(' '), access_type: 'offline', prompt: 'consent', state }).toString();
  return u.toString();
}

export async function exchangeCode({ clientId, clientSecret, code, redirect }, fetchFn = globalThis.fetch) {
  const res = await fetchFn('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, code, grant_type: 'authorization_code', redirect_uri: redirect })
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.refresh_token) throw new Error('Google ไม่ให้สิทธิ์: ' + (body.error_description || body.error || res.status));
  return body.refresh_token;
}

/** รหัส deployment อยู่ในที่อยู่ของเว็บแอป  https://script.google.com/macros/s/<รหัส>/exec  หรือแบบบัญชีโรงเรียน  https://script.google.com/a/macros/<โดเมน>/s/<รหัส>/exec */
export const deploymentIdOf = (url) => (/\/macros\/(?:[^/]+\/)?s\/([\w-]+)\/exec/.exec(String(url || '')) || [])[1] || '';
export const validDeploymentId = (value) => /^[\w-]{20,200}$/.test(String(value || ''));
