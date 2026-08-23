// Live smoke test: drives the built server over real MCP stdio against the
// configured realm. Unlike the unit tests this proves the OAuth path, the tool
// registry and the QBO API all work together, so run it after any dependency
// bump or upstream merge.
//
//   npm run build && node tests/smoke/live-smoke.mjs
//
// Exits non-zero on any failure. Read-only: it lists and searches, never writes.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Resolve relative to this file so the test runs from any cwd, and honour the
// same token-store override the server itself reads.
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.resolve(HERE, '../../dist/index.js');
const ENV = process.env.QUICKBOOKS_TOKEN_STORE_PATH || path.resolve(HERE, '../../.env');

// Expected Class count for the connected realm. Override per company file.
const EXPECT_CLASSES = Number(process.env.SMOKE_EXPECT_CLASSES ?? 5);

const fingerprint = () => {
  const line = readFileSync(ENV, 'utf8').split('\n').find(l => l.startsWith('QUICKBOOKS_REFRESH_TOKEN='));
  return line ? createHash('sha256').update(line.split('=')[1]).digest('hex').slice(0, 12) : 'MISSING';
};

const before = fingerprint();
const proc = spawn('node', [SERVER], { stdio: ['pipe', 'pipe', 'pipe'] });
let buf = '';
const pending = new Map();
let nextId = 1;

proc.stdout.on('data', d => {
  buf += d.toString();
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    let msg; try { msg = JSON.parse(line); } catch { continue; }
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
  }
});
const stderr = [];
proc.stderr.on('data', d => stderr.push(d.toString()));

const rpc = (method, params) => new Promise((resolve, reject) => {
  const id = nextId++;
  pending.set(id, resolve);
  proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  setTimeout(() => { if (pending.has(id)) { pending.delete(id); reject(new Error(`timeout: ${method}`)); } }, 90000);
});

const results = [];
const check = (name, pass, detail) => {
  results.push({ name, pass, detail });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
};

try {
  await rpc('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'smoke', version: '1' },
  });
  proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

  const listed = await rpc('tools/list', {});
  const tools = listed.result?.tools ?? [];
  check('server starts and lists tools', tools.length > 100, `${tools.length} tools`);

  const names = tools.map(t => t.name);
  for (const want of ['deposit', 'transfer', 'sales_receipt', 'class']) {
    const hits = names.filter(n => n.includes(want));
    check(`entity reachable: ${want}`, hits.length > 0, hits.slice(0, 3).join(', ') || 'NONE');
  }

  const controls = [
    { tool: names.find(n => n.includes('search') && n.includes('class')), args: { params: { limit: 50 } }, expect: EXPECT_CLASSES, label: 'Class count == 5' },
    { tool: names.find(n => n.includes('search') && n.includes('deposit')), args: { params: { limit: 5 } }, expect: null, label: 'Deposit query returns rows' },
    { tool: names.find(n => n.includes('search') && n.includes('transfer')), args: { params: { limit: 5 } }, expect: null, label: 'Transfer query returns rows' },
  ];

  for (const c of controls) {
    if (!c.tool) { check(c.label, false, 'no matching tool name'); continue; }
    try {
      const r = await rpc('tools/call', { name: c.tool, arguments: c.args });
      // Payload is JSON *inside* content[].text, so count records after
      // unwrapping rather than regexing the escaped envelope.
      const errored = !!r.error || r.result?.isError;
      const text = (r.result?.content ?? []).map(c2 => c2.text ?? '').join('\n');
      let records = 0;
      for (const part of (r.result?.content ?? [])) {
        try { const v = JSON.parse(part.text); if (Array.isArray(v)) records += v.length; } catch { /* header line */ }
      }
      if (c.expect !== null) {
        check(c.label, !errored && records === c.expect, `${c.tool} -> ${records} records ("${text.split('\n')[0]}")`);
      } else {
        check(c.label, !errored && records > 0, `${c.tool} -> ${records} records`);
      }
    } catch (e) { check(c.label, false, e.message); }
  }
} catch (e) {
  check('protocol', false, e.message);
} finally {
  proc.kill();
  await new Promise(r => setTimeout(r, 400));
}

const after = fingerprint();
check('refresh token persisted (rotated or unchanged, never lost)', after !== 'MISSING',
  before === after ? `unchanged ${before}` : `rotated ${before} -> ${after}`);

const failed = results.filter(r => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (stderr.length) console.log('\n--- server stderr ---\n' + stderr.join('').slice(0, 1200));
process.exit(failed.length ? 1 : 0);
