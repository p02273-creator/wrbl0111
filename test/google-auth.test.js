import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { authUrl, challengeOf, newVerifier, exchange, SCOPES } from '../scripts/google-auth.mjs';

test('the one-time Google sign-in uses PKCE, asks only for the two script scopes, and offline access', () => {
  const verifier = newVerifier();
  assert.equal(challengeOf(verifier), createHash('sha256').update(verifier).digest('base64url'));
  const u = new URL(authUrl({ clientId: 'cid', redirect: 'http://127.0.0.1:1234/', challenge: challengeOf(verifier), state: 's' }));
  assert.equal(u.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(u.searchParams.get('access_type'), 'offline');
  assert.deepEqual(u.searchParams.get('scope').split(' '), SCOPES);
  assert.ok(SCOPES.every((s) => /script\.(projects|deployments)$/.test(s)));
});

test('the code is exchanged with the verifier, and a reply without a refresh token is an error', async () => {
  let sent;
  const good = async (url, o) => { sent = new URLSearchParams(o.body); return new Response(JSON.stringify({ refresh_token: 'r1' })); };
  assert.equal(await exchange({ clientId: 'a', clientSecret: 'b', code: 'c', redirect: 'r', verifier: 'v' }, good), 'r1');
  assert.equal(sent.get('code_verifier'), 'v');
  assert.equal(sent.get('grant_type'), 'authorization_code');
  await assert.rejects(exchange({ clientId: 'a', clientSecret: 'b', code: 'c', redirect: 'r', verifier: 'v' }, async () => new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 })), /invalid_grant/);
});
