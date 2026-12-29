/* Integration test: blocked saves, damaged files, partial edits, worker payments, hidden treasury and deleted records. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const temp = await mkdtemp(path.join(tmpdir(), 'royal-dam-safety-test-'));
const port = 3141, password = 'data-safety-password-123';
const cache = path.join(temp, 'royal-dam-cache.json.gz');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
let child, exited;

async function start(database = 'x') {
  exited = false;
  child = spawn(process.execPath, ['src/server.js'], { stdio: 'ignore', windowsHide: true, env: { ...process.env, PORT: String(port), LOCAL_DATA_DIR: temp, JWT_SECRET: 'data-safety-secret-0123456789012345678901234567', INITIAL_ADMIN_PASSWORD: password, DB_HOST: database && '127.0.0.1', DB_PORT: '1', DB_NAME: database, DB_USER: database, DB_PASSWORD: database, DATABASE_URL: '', MYSQL_URL: '', REQUIRE_REMOTE_DB: 'false' } });
  child.on('exit', () => { exited = true; });
  for (let index = 0; index < 60; index++) { try { if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) return; } catch {} await delay(200); }
  throw Error('API did not start');
}
async function stop() { child.kill(); while (!exited) await delay(50); }
async function call(pathname, { method = 'GET', token, body } = {}) {
  const response = await fetch(`http://127.0.0.1:${port}/api${pathname}`, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  return { status: response.status, data: response.status === 204 ? null : await response.json().catch(() => null) };
}
const login = async (username, pass = password) => (await call('/auth/login', { method: 'POST', body: { username, password: pass } })).data;

try {
  await start();
  let { accessToken: token, refreshToken } = await login('owner');
  assert.equal((await call('/me', { token: refreshToken })).status, 401, 'a refresh token must not work as a login');

  // A save that Windows blocks for a moment is retried and the server stays up.
  await call('/projects', { method: 'POST', token, body: { id: 'p1', name: 'فيلا', budget: 1000 } });
  await delay(300);
  await rename(cache, `${cache}.keep`); await mkdir(cache); await writeFile(path.join(cache, 'x'), 'x');
  setTimeout(async () => { await rm(cache, { recursive: true }); }, 500);
  assert.ok([201, 202].includes((await call('/projects', { method: 'POST', token, body: { id: 'p2', name: 'عمارة' } })).status));
  assert.equal(exited, false, 'the server must survive a blocked save');

  // Editing with a form that does not show every field keeps the others.
  const purchase = (await call('/purchases', { method: 'POST', token, body: { supplier: 'أ', total: 50, paid: 50, items: [] } })).data;
  const edited = (await call(`/purchases/${purchase.id}`, { method: 'PUT', token, body: { supplier: 'ب' } })).data;
  assert.equal(edited.number, purchase.number);
  assert.equal(edited.paid, 50);

  // Paying a worker is one step, counted once, and undone when the payment is deleted.
  await call('/workers', { method: 'POST', token, body: { id: 'w1', name: 'علي', pay: 100, units: 10, projectId: 'p1' } });
  const pay = (paymentId, amount) => call('/workers/w1/pay', { method: 'POST', token, body: { paymentId, amount } });
  await Promise.all([pay('t1', 300), pay('t2', 200)]);
  await pay('t1', 300);
  const worker = async () => (await call('/workers', { token })).data.find(item => item.id === 'w1');
  assert.equal((await worker()).totalPaid, 500, 'two payments at once are both kept, a repeat is not');
  await call('/treasury/t1', { method: 'PUT', token, body: { amount: 250 } });
  assert.equal((await worker()).totalPaid, 450);
  assert.equal((await call('/treasury', { token })).data.find(item => item.id === 't1').workerId, 'w1');
  await call('/treasury/t2', { method: 'DELETE', token });
  assert.equal((await worker()).totalPaid, 250);
  assert.equal((await call('/treasury', { token })).data.length, 1);
  assert.equal((await pay('t9', -5)).status, 422);
  assert.equal((await call('/projects', { method: 'POST', token, body: { id: '"><img src=x>', name: 'x' } })).status, 422);

  // Exports are real Excel files, and only for signed-in users.
  const exportTable = headers => fetch(`http://127.0.0.1:${port}/api/export/table`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ rows: [[{ v: 'الاسم', head: true }], [{ v: 'علي' }]] }) });
  assert.equal(Buffer.from(await (await exportTable({ Authorization: `Bearer ${token}` })).arrayBuffer()).toString('latin1', 0, 2), 'PK');
  assert.equal((await exportTable({})).status, 401);

  // A viewer sees the treasury unless the owner switches it off; an accountant cannot take the owner's money.
  const viewer = await login('viewer');
  assert.equal((await call('/treasury', { token: viewer.accessToken })).data.length, 1);
  await call(`/users/${viewer.user.id}/permissions`, { method: 'PUT', token, body: { permsOverride: { viewTreasury: false } } });
  assert.deepEqual((await call('/treasury', { token: viewer.accessToken })).data, []);
  const accountant = await login('accountant');
  assert.equal((await call('/treasury', { method: 'POST', token: accountant.accessToken, body: { type: 'owner', amount: 10 } })).status, 403);

  // Deleted records are gone for the app and stay gone.
  await call('/projects/p2', { method: 'DELETE', token });
  assert.deepEqual((await call('/projects', { token })).data.map(item => item.id), ['p1']);
  assert.equal((await call('/projects/p2', { method: 'PUT', token, body: { name: 'x' } })).status, 404);

  // A damaged data file is kept aside and the newest backup is used instead of starting empty.
  await stop();
  await mkdir(path.join(temp, 'backups'), { recursive: true });
  await rename(cache, path.join(temp, 'backups', 'royal-dam-backup-9999.json.gz'));
  await writeFile(cache, 'damaged');
  await start();
  ({ accessToken: token } = await login('owner'));
  assert.deepEqual((await call('/projects', { token })).data.map(item => item.id), ['p1']);
  assert.equal((await worker()).totalPaid, 250);
  assert.ok((await readdir(temp)).some(name => name.includes('.damaged-')));

  // With no online database at all, a save is final: nothing waits and nothing piles up.
  await stop();
  await start('');
  ({ accessToken: token } = await login('owner'));
  const saved = await call('/projects', { method: 'POST', token, body: { id: 'p5', name: 'محلي' } });
  assert.equal(saved.status, 201);
  assert.equal(saved.data.syncStatus, 'synced');
  const status = (await call('/sync-status', { token })).data;
  assert.equal(status.online, true);
  assert.equal(status.queued, 0);
  await stop();
  await start('');
  ({ accessToken: token } = await login('owner'));
  assert.ok((await call('/projects', { token })).data.some(item => item.id === 'p5'));
  console.log('PASS: data safety');
} finally { child?.kill(); await delay(300); await rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
