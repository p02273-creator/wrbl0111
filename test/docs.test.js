// เอกสารสถาปัตยกรรมและผังงานต้องตามโค้ดทัน: ถ้าเพิ่มหรือเปลี่ยนส่วนที่ระบุ ต้องอัปเดตเอกสารด้วย (ดู CLAUDE.md)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { buildReference, features, apiRoutes, hookEvents, actions, catalog, apiScopes, scriptOps, adapterVersion } from '../scripts/gen-docs.mjs';
import { SCHEMA } from '../worker/schema.js';
import { blocksOf, nameOf, hashOf } from '../scripts/render-diagrams.mjs';

const read = (path) => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const architecture = read('docs/architecture.md');
const flows = read('docs/flows.md');
const both = architecture + '\n' + flows;

test('docs/reference.md is exactly what the code says (run `npm run docs` to refresh it)', () => {
  assert.equal(read('docs/reference.md'), buildReference(), 'docs/reference.md is out of date: run `npm run docs` and commit the result');
});

test('the generator really found everything in the code', () => {
  assert.ok(actions().length >= 40 && catalog().length >= 25 && features().length >= 5 && apiRoutes().length >= 5 && hookEvents().length >= 4 && apiScopes().length >= 4);
  assert.ok(scriptOps().includes('migrate') && scriptOps().includes('commit'));
  assert.ok(Number(adapterVersion()) >= 6);
  // ทุกคำสั่งที่มีกติกาพิเศษ ต้องมีคำอธิบายภาษาคนในตัวสร้างเอกสาร
  const raw = read('docs/reference.md');
  assert.ok(!raw.includes('custom rule (see code)'), 'an action with a custom rule has no description in scripts/gen-docs.mjs (CUSTOM_RULES)');
});

test('every Google Sheet tab appears in the architecture or flow diagrams', () => {
  for (const [key, def] of Object.entries(SCHEMA)) assert.ok(both.includes(def.name), `tab "${def.name}" (${key}) is not mentioned in docs/architecture.md or docs/flows.md`);
});

test('every external API route and every outgoing event is described in the flows', () => {
  for (const r of apiRoutes()) assert.ok(flows.includes(r.path), `route ${r.path} is not in docs/flows.md`);
  for (const e of hookEvents()) assert.ok(flows.includes(e.key) && flows.includes(e.path), `outgoing event ${e.key} (${e.path}) is not in docs/flows.md`);
});

test('every feature switch is explained in the flows or architecture', () => {
  const words = { savings: 'savings', shares: 'shares', shop: 'shop', api: 'API', webhooks: 'outgoing', memberLogin: 'member login' };
  for (const f of features()) assert.ok(both.includes(words[f.key] || f.key), `feature "${f.key}" is not covered in the docs (add it to the diagrams, and to the words list in test/docs.test.js if needed)`);
});

test('the main parts of the system are named in the architecture picture', () => {
  for (const part of ['Cloudflare', 'Worker', 'Apps Script', 'Google Sheet', 'Script Properties', 'Cron', 'Outbox', 'API key']) {
    assert.ok(architecture.toLowerCase().includes(part.toLowerCase()), `"${part}" is missing from docs/architecture.md`);
  }
});

test('diagrams are well formed: fences are balanced and every block starts with a known diagram type', () => {
  for (const [name, text] of [['architecture.md', architecture], ['flows.md', flows]]) {
    assert.equal((text.match(/^```/gm) || []).length % 2, 0, `${name}: unbalanced code fences`);
    const blocks = [...text.matchAll(/```mermaid\n([\s\S]*?)```/g)].map((m) => m[1].trim().split('\n').find((l) => !l.startsWith('%%')));
    assert.ok(blocks.length >= 3, `${name}: expected diagrams`);
    for (const first of blocks) assert.match(first, /^(flowchart (TB|TD|LR|RL)|sequenceDiagram|stateDiagram-v2|erDiagram)$/, `${name}: unknown diagram type "${first}"`);
  }
});

test('the rules for keeping the docs current exist and the README points to the docs', () => {
  assert.ok(existsSync(new URL('../CLAUDE.md', import.meta.url)));
  assert.match(read('CLAUDE.md'), /npm run docs/);
  assert.match(read('CLAUDE.md'), /docs\/architecture\.md/);
  assert.match(read('README.md'), /docs\/architecture\.md/);
  assert.match(read('.github/pull_request_template.md'), /docs/i);
});

test('every diagram has a name and a picture that matches its current source (phone apps cannot draw Mermaid)', () => {
  const manifest = JSON.parse(read('docs/img/manifest.json'));
  const seen = new Set();
  for (const file of ['architecture', 'flows']) {
    const text = read(`docs/${file}.md`);
    for (const source of blocksOf(text)) {
      const name = nameOf(source);
      assert.ok(name, `docs/${file}.md: a diagram has no "%% name: ..." first line`);
      const key = `${file}/${name}`;
      seen.add(key);
      assert.equal(manifest[key], hashOf(source), `diagram "${key}" changed but its picture was not redrawn: run \`npm run docs:images\` and commit docs/img`);
      const png = new URL(`../docs/img/${file}-${name}.png`, import.meta.url);
      assert.ok(existsSync(png), `missing picture docs/img/${file}-${name}.png`);
      const bytes = readFileSync(png);
      assert.equal(bytes.subarray(1, 4).toString(), 'PNG', `${file}-${name}.png is not a PNG`);
      assert.ok(bytes.length > 3000, `${file}-${name}.png looks empty`);
      assert.ok(text.includes(`![${name.replace(/-/g, ' ')}](img/${file}-${name}.png)`), `docs/${file}.md does not show the picture for "${name}" (run \`npm run docs:images\`)`);
    }
  }
  assert.deepEqual(Object.keys(manifest).sort(), [...seen].sort(), 'docs/img/manifest.json lists a diagram that no longer exists, or misses one');
});

test('the handoff for a new session exists, is dated, and CLAUDE.md sends new sessions to it', () => {
  const handoff = read('docs/HANDOFF.md');
  assert.match(handoff, /Last updated \*\*?\d{4}-\d{2}-\d{2}|Last updated\*?\*? ?:? ?\*?\*?\d{4}-\d{2}-\d{2}/);
  for (const part of ['GitHub access', 'In progress', 'Go-live', 'Keep this file current', 'First steps']) assert.ok(handoff.toLowerCase().includes(part.toLowerCase()), `docs/HANDOFF.md is missing "${part}"`);
  assert.match(read('CLAUDE.md'), /docs\/HANDOFF\.md/);
});

test('no token, key or signing secret has been committed anywhere in the repository', () => {
  const patterns = [/github_pat_[A-Za-z0-9_]{20,}/, /\bghp_[A-Za-z0-9]{30,}/, /\bgho_[A-Za-z0-9]{30,}/, /whsec_[0-9a-f]{64}/, /wrbl_[0-9a-f]{8}_[A-Za-z0-9_-]{43}/,
    /-----BEGIN [A-Z ]*PRIVATE KEY-----/, /\bAIza[0-9A-Za-z_-]{35}\b/, /\b1\/\/0[0-9A-Za-z_-]{40,}/];
  const skip = new Set(['node_modules', '.git', 'img', 'vendor']);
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
  const root = new URL('..', import.meta.url).pathname.replace(/\/$/, '');
  assert.deepEqual(visit(root, []), [], 'something that looks like a secret is in the repository: remove it and rotate it');
});
