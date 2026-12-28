// ขอ refresh token ของ Google ครั้งเดียว สำหรับให้ Worker อัปเดต Apps Script เอง (รันบนคอมพิวเตอร์ของเจ้าของ ไม่ใช่บน Cloudflare)
//
// ใช้:  GOOGLE_CLIENT_ID=... GOOGLE_CLIENT_SECRET=... node scripts/google-auth.mjs
// แล้วเปิดลิงก์ที่แสดง เข้าด้วยบัญชีที่เป็นเจ้าของ Apps Script กดอนุญาต สคริปต์จะพิมพ์ refresh token ออกมา
// นำไปใส่เป็น secret ชื่อ GOOGLE_REFRESH_TOKEN ใน Cloudflare เท่านั้น ห้ามใส่ใน repo หรือส่งต่อใคร (token นี้แก้โค้ด Apps Script ได้)
import { createServer } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';

export const SCOPES = ['https://www.googleapis.com/auth/script.projects', 'https://www.googleapis.com/auth/script.deployments'];
const b64url = (buf) => Buffer.from(buf).toString('base64url');
export const challengeOf = (verifier) => b64url(createHash('sha256').update(verifier).digest());
export const newVerifier = () => b64url(randomBytes(48));

export function authUrl({ clientId, redirect, challenge, state }) {
  const u = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  u.search = new URLSearchParams({ client_id: clientId, redirect_uri: redirect, response_type: 'code', scope: SCOPES.join(' '), access_type: 'offline', prompt: 'consent', code_challenge: challenge, code_challenge_method: 'S256', state }).toString();
  return u.toString();
}

export async function exchange({ clientId, clientSecret, code, redirect, verifier }, fetchFn = fetch) {
  const res = await fetchFn('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, code, code_verifier: verifier, grant_type: 'authorization_code', redirect_uri: redirect })
  });
  const body = await res.json();
  if (!res.ok || !body.refresh_token) throw new Error('Google ไม่ให้ refresh token: ' + (body.error_description || body.error || res.status));
  return body.refresh_token;
}

async function main() {
  const clientId = process.env.GOOGLE_CLIENT_ID, clientSecret = process.env.GOOGLE_CLIENT_SECRET;
  if (!clientId || !clientSecret) { console.error('ต้องกำหนด GOOGLE_CLIENT_ID และ GOOGLE_CLIENT_SECRET ก่อน (ดู README)'); process.exit(2); }
  const verifier = newVerifier(), state = b64url(randomBytes(16));
  const server = createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const redirect = `http://127.0.0.1:${server.address().port}/`;
  console.log('เปิดลิงก์นี้ในเบราว์เซอร์ แล้วเข้าด้วยบัญชีที่เป็นเจ้าของ Apps Script:\n\n' + authUrl({ clientId, redirect, challenge: challengeOf(verifier), state }) + '\n');
  const code = await new Promise((resolve, reject) => {
    server.on('request', (req, res) => {
      const q = new URL(req.url, redirect).searchParams;
      if (q.get('state') !== state || !q.get('code')) { res.end('ไม่สำเร็จ ปิดหน้านี้แล้วลองใหม่'); return reject(new Error(q.get('error') || 'state ไม่ตรง')); }
      res.end('สำเร็จ ปิดหน้านี้ได้ แล้วกลับไปดูที่หน้าต่างคำสั่ง');
      resolve(q.get('code'));
    });
  });
  server.close();
  const token = await exchange({ clientId, clientSecret, code, redirect, verifier });
  console.log('refresh token (เก็บเป็น secret GOOGLE_REFRESH_TOKEN ใน Cloudflare เท่านั้น):\n\n' + token + '\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
