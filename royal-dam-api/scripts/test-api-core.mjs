/* Integration test: core auth validation, user role validation, and idempotent client retries. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const root = path.resolve(process.cwd());
const temp = await mkdtemp(path.join(tmpdir(), 'royal-dam-api-core-test-'));
const port = 3128;
const password = 'api-core-test-password-123';
const children = [];
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const env = { ...process.env, PORT: String(port), LOCAL_DATA_DIR: temp, JWT_SECRET: 'api-core-test-secret-012345678901234567890123456789', INITIAL_ADMIN_PASSWORD: password, DB_HOST: '127.0.0.1', DB_PORT: '1', DB_NAME: 'offline-test', DB_USER: 'offline-test', DB_PASSWORD: 'offline-test', REQUIRE_REMOTE_DB: 'false' };

function start() {
  const child = spawn(process.execPath, ['src/server.js'], { cwd: root, env, stdio: 'pipe', windowsHide: true });
  children.push(child);
}
async function waitForHealth() {
  for (let i = 0; i < 40; i++) {
    try { const response = await fetch(`http://127.0.0.1:${port}/health`); if (response.ok) return; } catch {}
    await delay(250);
  }
  throw Error('API did not start');
}
async function json(pathname, { method = 'GET', token, body } = {}) {
  const response = await fetch(`http://127.0.0.1:${port}${pathname}`, { method, headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  return { status: response.status, data: response.status === 204 ? null : await response.json() };
}

try {
  start();
  await waitForHealth();
  const ownerLogin = await json('/api/auth/login', { method: 'POST', body: { username: 'owner', password } });
  assert.equal(ownerLogin.status, 200);
  const ownerToken = ownerLogin.data.accessToken;

  const signUp = await json('/api/auth/register', { method: 'POST', body: { name: 'Stranger', username: 'stranger', password } });
  assert.equal(signUp.status, 401, 'public sign-up must stay closed');

  const made = await json('/api/users', { method: 'POST', token: ownerToken, body: { name: 'Temp', username: 'temp_user', password: 'first-pass', role: 'viewer' } });
  const tempLogin = await json('/api/auth/login', { method: 'POST', body: { username: 'temp_user', password: 'first-pass' } });
  await json(`/api/users/${made.data.id}`, { method: 'PUT', token: ownerToken, body: { password: 'second-pass' } });
  assert.equal((await json('/api/me', { token: tempLogin.data.accessToken })).status, 401, 'password reset must end old sessions');

  const invalidRole = await json('/api/users', { method: 'POST', token: ownerToken, body: { name: 'Invalid role', username: 'invalid_role', password: '1234', role: 'administrator' } });
  assert.equal(invalidRole.status, 422);

  const record = { id: 'client-generated-retry-id', name: 'Retry-safe project', location: 'test', status: 'نشط', budget: 1 };
  const first = await json('/api/projects', { method: 'POST', token: ownerToken, body: record });
  const second = await json('/api/projects', { method: 'POST', token: ownerToken, body: record });
  assert.equal(first.data.id, record.id);
  assert.equal(second.data.id, record.id);
  const projects = await json('/api/projects', { token: ownerToken });
  assert.equal(projects.data.filter(project => project.id === record.id).length, 1);
  const concurrentIds = Array.from({ length: 12 }, (_, index) => `concurrent-project-${index}`);
  const concurrentResults = await Promise.all(concurrentIds.map(id => json('/api/projects', { method: 'POST', token: ownerToken, body: { id, name: id, status: 'نشط', budget: 1 } })));
  assert.ok(concurrentResults.every(result => result.status === 201 || result.status === 202));
  const afterConcurrent = await json('/api/projects', { token: ownerToken });
  assert.equal(afterConcurrent.data.filter(project => concurrentIds.includes(project.id)).length, concurrentIds.length);
  console.log('PASS: backend validation and duplicate-safe client retry.');
} finally {
  for (const child of children) child.kill();
  await rm(temp, { recursive: true, force: true });
}
