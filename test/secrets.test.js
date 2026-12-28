// กันความลับหลุดเข้าที่เก็บโค้ด (ที่เก็บนี้เป็นสาธารณะ): โทเคน กุญแจ ความลับที่ใช้เซ็นข้อมูล
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';

test('no token, key or signing secret has been committed anywhere in the repository', () => {
  const patterns = [/github_pat_[A-Za-z0-9_]{20,}/, /\bghp_[A-Za-z0-9]{30,}/, /\bgho_[A-Za-z0-9]{30,}/, /whsec_[0-9a-f]{64}/, /wrbl_[0-9a-f]{8}_[A-Za-z0-9_-]{43}/,
    /-----BEGIN [A-Z ]*PRIVATE KEY-----/, /\bAIza[0-9A-Za-z_-]{35}\b/, /\b1\/\/0[0-9A-Za-z_-]{40,}/];
  const skip = new Set(['node_modules', '.git', 'img', 'vendor']);
  const root = new URL('..', import.meta.url).pathname.replace(/\/$/, '');
  const visit = (dir, found) => {
    for (const name of readdirSync(dir)) {
      if (skip.has(name)) continue;
      const path = dir + '/' + name;
      if (statSync(path).isDirectory()) visit(path, found);
      else if (/\.(js|mjs|gs|md|json|jsonc|html|css|yml|yaml|txt)$/.test(name) || name === '_headers') {
        const text = readFileSync(path, 'utf8');
        for (const p of patterns) if (p.test(text)) found.push(`${path.replace(root, '')}: ${p}`);
      }
    }
    return found;
  };
  assert.deepEqual(visit(root, []), [], 'something that looks like a secret is in the repository: remove it and rotate it');
});
