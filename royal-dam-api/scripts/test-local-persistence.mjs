/* Integration test: local writes survive a server restart while the cloud database is unavailable. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const root = path.resolve(process.cwd());
const temp = await mkdtemp(path.join(tmpdir(), 'royal-dam-local-test-'));
const port = 3127;
const password = 'local-persistence-test-123';
const processes = [];
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const env = {
  ...process.env,
  PORT: String(port),
  LOCAL_DATA_DIR: temp,
  JWT_SECRET: 'local-persistence-test-secret-012345678901234567890123456789',
  INITIAL_ADMIN_PASSWORD: password,
  DB_HOST: '127.0.0.1',
  DB_PORT: '1',
  DB_NAME: 'offline-test',
  DB_USER: 'offline-test',
  DB_PASSWORD: 'offline-test',
  REQUIRE_REMOTE_DB: 'false'
};

function start() {
  const child = spawn(process.execPath, ['src/server.js'], { cwd: root, env, stdio: 'pipe', windowsHide: true });
  processes.push(child);
  return child;
}

async function waitForHealth() {
  for (let attempt = 0; attempt < 40; attempt++) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`);
      if (response.ok) return response.json();
    } catch {}
    await delay(250);
  }
  throw Error('local API did not start');
}

async function json(url, options = {}) {
  const response = await fetch(`http://127.0.0.1:${port}${url}`, options);
  return { status: response.status, data: response.status === 204 ? null : await response.json() };
}

try {
  start();
  const health = await waitForHealth();
  assert.equal(health.online, false);
  const login = await json('/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'owner', password }) });
  assert.equal(login.status, 200);
  const headers = { Authorization: `Bearer ${login.data.accessToken}`, 'Content-Type': 'application/json' };
  const created = await json('/api/projects', { method: 'POST', headers, body: JSON.stringify({ name: 'Local persistence test', location: 'device', status: 'نشط', budget: 1 }) });
  assert.equal(created.status, 202);
  assert.equal(created.data.syncStatus, 'pending');
  assert.ok((await readdir(path.join(temp, 'backups'))).some(file => file.endsWith('.json.gz')));
  processes.at(-1).kill();
  await delay(500);

  start();
  await waitForHealth();
  const loginAfterRestart = await json('/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'owner', password }) });
  const projects = await json('/api/projects', { headers: { Authorization: `Bearer ${loginAfterRestart.data.accessToken}` } });
  assert.ok(projects.data.some(project => project.id === created.data.id));
  console.log('PASS: local write → compressed backup → server restart → record recovered.');
} finally {
  for (const child of processes) child.kill();
  await rm(temp, { recursive: true, force: true });
}
