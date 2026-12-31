/* Integration test: two main computers sharing one database (a fake one, never the real database). */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const temp = await mkdtemp(path.join(tmpdir(), 'royal-dam-two-test-'));
const password = 'two-computers-password-1';
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const children = [];
async function computer(name, port) {
  children.push(spawn(process.execPath, ['--import', './scripts/fake-mysql.mjs', 'src/server.js'], { stdio: 'ignore', windowsHide: true, env: { ...process.env, FAKE_MYSQL_FILE: path.join(temp, 'db.json'), PORT: String(port), LOCAL_DATA_DIR: path.join(temp, name), JWT_SECRET: 'two-computers-secret-012345678901234567890123', INITIAL_ADMIN_PASSWORD: password, DB_HOST: 'fake', DB_NAME: 'fake', DB_USER: 'fake', DB_PASSWORD: 'fake', DATABASE_URL: '', MYSQL_URL: '', REQUIRE_REMOTE_DB: 'false' } }));
  const base = `http://127.0.0.1:${port}`;
  let up = false;
  for (let index = 0; index < 60 && !up; index++) { try { up = (await fetch(`${base}/health`)).ok; } catch {} if (!up) await delay(200); }
  let token;
  const call = async (pathname, method = 'GET', body) => { const response = await fetch(base + pathname, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) }); return response.status === 204 ? null : response.json(); };
  token = (await call('/api/auth/login', 'POST', { username: 'owner', password })).accessToken;
  return { call, sync: () => call('/api/sync-status'), names: async () => (await call('/api/projects')).map(item => item.name).sort() };
}
try {
  const a = await computer('a', 3131);
  assert.equal((await a.sync()).database, 'mysql');
  await a.call('/api/projects', 'POST', { id: 'p1', name: 'one' });
  await a.call('/api/projects', 'POST', { id: 'p2', name: 'two' });
  const b = await computer('b', 3132);
  assert.deepEqual(await b.names(), ['one', 'two']);

  await a.call('/api/projects/p1', 'DELETE');
  await b.sync(); await b.sync(); await a.sync();
  assert.deepEqual(await b.names(), ['two'], 'a deleted record must disappear on the other computer');
  assert.deepEqual(await a.names(), ['two'], 'and must not come back');

  await a.call('/api/projects', 'POST', { id: 'p3', name: 'REFUSE-ME' });
  await a.call('/api/projects', 'POST', { id: 'p4', name: 'four' });
  await b.sync();
  assert.deepEqual(await b.names(), ['four', 'two'], 'a refused record must not block the next one');
  assert.equal((await a.sync()).database, 'mysql');
  assert.match(await readFile(path.join(temp, 'a', 'refused-operations.log'), 'utf8'), /REFUSE-ME/);
  assert.ok((await a.names()).includes('REFUSE-ME'), 'the refused record stays on its own computer');

  const user = await a.call('/api/users', 'POST', { name: 'Temp', username: 'temp_user', password: 'pass-1234', role: 'viewer' });
  await b.sync();
  await a.call(`/api/users/${user.id}`, 'DELETE');
  await b.sync(); await b.sync(); await a.sync();
  for (const side of [a, b]) assert.ok(!(await side.call('/api/users')).some(item => item.username === 'temp_user'), 'a deleted user must not come back');
  console.log('PASS: two computers');
} finally { children.forEach(child => child.kill()); await delay(300); await rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
