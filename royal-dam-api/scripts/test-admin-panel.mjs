/* Integration test: host-owner admin overview, presence heartbeat, suspension, and resume. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const root = path.resolve(process.cwd());
const temp = await mkdtemp(path.join(tmpdir(), 'royal-dam-admin-test-'));
const port = 3129;
const password = 'admin-panel-test-password-123';
const env = { ...process.env, PORT: String(port), LOCAL_DATA_DIR: temp, JWT_SECRET: 'admin-panel-test-secret-012345678901234567890123456789', INITIAL_ADMIN_PASSWORD: password, DB_HOST: '127.0.0.1', DB_PORT: '1', DB_NAME: 'offline-test', DB_USER: 'offline-test', DB_PASSWORD: 'offline-test', REQUIRE_REMOTE_DB: 'false' };
let child;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitForHealth() {
  for (let i = 0; i < 40; i++) {
    try { const response = await fetch(`http://127.0.0.1:${port}/health`); if (response.ok) return; } catch {}
    await delay(250);
  }
  throw Error('API did not start');
}
async function json(pathname, { method = 'GET', token, clientId, body } = {}) {
  const response = await fetch(`http://127.0.0.1:${port}${pathname}`, { method, headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(clientId ? { 'X-Client-Id': clientId } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  return { status: response.status, data: JSON.parse((await response.text()) || 'null') };
}

try {
  child = spawn(process.execPath, ['src/server.js'], { cwd: root, env, stdio: 'pipe', windowsHide: true });
  await waitForHealth();
  const ownerLogin = await json('/api/auth/login', { method: 'POST', body: { username: 'owner', password } });
  const salemLogin = await json('/api/auth/login', { method: 'POST', body: { username: 'salem', password: 'salem' } });
  const salem = salemLogin.data.accessToken;
  const project = await json('/api/projects', { method: 'POST', token: salem, body: { name: 'Keep me' } });
  const backup = await json('/api/admin/backup', { token: salem });
  assert.equal(backup.status, 200);
  await json(`/api/projects/${project.data.id}`, { method: 'DELETE', token: salem });
  const extra = await json('/api/projects', { method: 'POST', token: salem, body: { name: 'Added later' } });
  assert.equal((await json('/api/admin/restore', { method: 'POST', token: salem, body: { records: { projects: {} } } })).status, 422, 'a partial file must not wipe data');
  assert.equal((await json('/api/admin/restore', { method: 'POST', token: salem, body: backup.data })).status, 200);
  const restored = (await json('/api/projects', { token: salem })).data.map(item => item.id);
  assert.ok(restored.includes(project.data.id) && !restored.includes(extra.data.id));
  const activity = (await json('/api/admin/activity', { token: salem })).data;
  assert.ok(activity.some(item => item.action === 'delete' && item.label === 'Keep me') && activity[0].action === 'restore');
  assert.equal((await json('/api/admin/backup', { token: ownerLogin.data.accessToken })).status, 403);
  assert.equal((await json('/api/admin/restore', { method: 'POST', body: backup.data })).status, 401);

  const viewerLogin = await json('/api/auth/login', { method: 'POST', body: { username: 'viewer', password } });
  assert.equal(ownerLogin.status, 200);
  assert.equal(salemLogin.status, 200);
  assert.equal(salemLogin.data.user.role, 'admin');
  assert.equal(viewerLogin.status, 200);
  const ownerToken = ownerLogin.data.accessToken;
  const salemToken = salemLogin.data.accessToken;
  const viewerToken = viewerLogin.data.accessToken;
  const viewerId = viewerLogin.data.user.id;

  assert.equal((await json('/api/presence/heartbeat', { method: 'POST', token: viewerToken, clientId: 'viewer-device' })).status, 200);
  const overview = await json('/api/admin/overview', { token: salemToken, clientId: 'salem-device' });
  assert.equal(overview.status, 200);
  const viewerOverview = overview.data.users.find(user => user.id === viewerId);
  assert.equal(viewerOverview.online, true);
  assert.ok(viewerOverview.createdAt);
  assert.ok(viewerOverview.lastLoginAt);
  assert.ok(Number.isFinite(viewerOverview.currentDurationSeconds));
  assert.ok(viewerOverview.loginCount >= 1);
  assert.ok(['mysql', 'offline-cache'].includes(overview.data.database));
  assert.equal((await json('/api/admin/overview', { token: ownerToken, clientId: 'host-owner' })).status, 403);

  const adminRoleAttempt = await json('/api/users', { method: 'POST', token: ownerToken, clientId: 'host-owner', body: { name: 'Fake admin', username: 'fake_admin', password: 'fake-admin-password', role: 'admin' } });
  assert.equal(adminRoleAttempt.status, 403);

  const secondOwner = await json('/api/users', { method: 'POST', token: ownerToken, clientId: 'host-owner', body: { name: 'Second owner', username: 'second_owner', password: 'second-owner-password', role: 'owner' } });
  assert.ok([201, 202].includes(secondOwner.status));
  const secondOwnerId = secondOwner.data.id;
  assert.equal((await json(`/api/users/${secondOwnerId}`, { method: 'DELETE', token: ownerToken, clientId: 'host-owner' })).status, 403);
  assert.ok([204, 202].includes((await json(`/api/users/${secondOwnerId}`, { method: 'DELETE', token: salemToken, clientId: 'salem-device' })).status));

  const protectedSalem = salemLogin.data.user.id;
  assert.equal((await json(`/api/admin/users/${protectedSalem}/suspend`, { method: 'POST', token: salemToken, clientId: 'salem-device' })).status, 403);
  assert.equal((await json(`/api/users/${protectedSalem}`, { method: 'DELETE', token: salemToken, clientId: 'salem-device' })).status, 403);

  assert.ok([200, 202].includes((await json(`/api/admin/users/${viewerId}/logout`, { method: 'POST', token: salemToken, clientId: 'salem-device' })).status));
  assert.ok([401, 403].includes((await json('/api/me', { token: viewerToken, clientId: 'viewer-device' })).status));
  const viewerRelogin = await json('/api/auth/login', { method: 'POST', body: { username: 'viewer', password } });
  assert.equal(viewerRelogin.status, 200);

  assert.ok([200, 202].includes((await json(`/api/admin/users/${viewerId}/suspend`, { method: 'POST', token: salemToken, clientId: 'salem-device', body: { reason: 'test suspension' } })).status));
  assert.ok([401, 403].includes((await json('/api/me', { token: viewerToken, clientId: 'viewer-device' })).status));
  assert.equal((await json('/api/auth/login', { method: 'POST', body: { username: 'viewer', password } })).status, 403);

  assert.ok([200, 202].includes((await json(`/api/admin/users/${viewerId}/resume`, { method: 'POST', token: salemToken, clientId: 'salem-device' })).status));
  assert.equal((await json('/api/auth/login', { method: 'POST', body: { username: 'viewer', password } })).status, 200);
  console.log('PASS: host-owner admin presence and suspension flow.');
} finally {
  child?.kill();
  await rm(temp, { recursive: true, force: true });
}
