import 'dotenv/config';
import express from 'express';
import mysql from 'mysql2/promise';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import crypto from 'node:crypto';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import multer from 'multer';
import { appendFile, copyFile, mkdir, readFile, rename, readdir, stat, unlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { gzip, gunzip } from 'node:zlib';
import { promisify } from 'node:util';
import { applyPrices, askGemini, calculateTotals, extractWithGemini, isSupportedTakeoffFile, normalizeUploadedFilename, purgeExpiredChatRecords, unreadItem } from './services/quantityTakeoff.js';

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const zip = promisify(gzip), unzip = promisify(gunzip);
const geminiApiKeys = () => [process.env.GEMINI_API_KEY, process.env.GEMINI_API_KEY_2, process.env.GEMINI_API_KEY_3].filter(Boolean);
const ENTITIES = ['projects', 'purchases', 'workers', 'treasury', 'materials', 'quantityTakeoffs', 'chatSessions', 'chatMessages'];
const permissions = {
  owner: ['editProjects','editPurchases','editWorkers','editTreasury','editMaterials','editSettings','editUsers','manageUsers','ownerWithdraw','viewTakeoffs','editTakeoffs'],
  admin: ['editProjects','editPurchases','editWorkers','editTreasury','editMaterials','editSettings','editUsers','manageUsers','ownerWithdraw','viewTakeoffs','editTakeoffs'],
  accountant: ['editPurchases','editWorkers','editTreasury','editMaterials','editSettings','manageUsers','viewTakeoffs','editTakeoffs'],
  manager: ['editProjects','editPurchases','editWorkers','editMaterials','viewTakeoffs','editTakeoffs'], viewer: ['viewTakeoffs'],
};
const validRoles = new Set(['owner', 'admin', 'accountant', 'manager', 'viewer']);
const root = process.env.LOCAL_DATA_DIR || path.join(process.cwd(), '.royal-dam-data');
const cacheFile = path.join(root, 'royal-dam-cache.json.gz');
const queueFile = path.join(root, 'royal-dam-pending-sync.json.gz');
const backupDir = path.join(root, 'backups');
const iso = () => new Date().toISOString();
const uid = () => crypto.randomUUID();
const defaultState = () => ({ version: 1, records: Object.fromEntries([...ENTITIES, 'settings'].map(x => [x, {}])), users: {}, queue: [], lastSync: null, lastBackup: null });
let state = defaultState();
let db = null;
let online = false;
let syncing = false;
let persistTail = Promise.resolve();
const presence = new Map();
const PRESENCE_TTL_MS = 45_000;

function databaseConfig() {
  const connectionString = process.env.DATABASE_URL || process.env.MYSQL_URL;
  if (connectionString) {
    try {
      const url = new URL(connectionString);
      if (url.protocol !== 'mysql:') return null;
      const sslRequested = url.searchParams.get('ssl') === 'true' || process.env.DB_SSL === 'true';
      return {
        host: url.hostname,
        port: Number(url.port || 3306),
        database: decodeURIComponent(url.pathname.replace(/^\//, '')),
        user: decodeURIComponent(url.username),
        password: decodeURIComponent(url.password),
        charset: 'utf8mb4',
        ...(sslRequested ? { ssl: { rejectUnauthorized: process.env.DB_SSL_REJECT_UNAUTHORIZED !== 'false' } } : {}),
        connectTimeout: 6000,
        waitForConnections: true,
        connectionLimit: 4
      };
    } catch {
      return null;
    }
  }

  const required = ['DB_HOST', 'DB_NAME', 'DB_USER', 'DB_PASSWORD'];
  if (required.some(key => !process.env[key])) return null;
  return {
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT || 3306),
    database: process.env.DB_NAME,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    charset: 'utf8mb4',
    ...(process.env.DB_SSL === 'true' ? { ssl: { rejectUnauthorized: process.env.DB_SSL_REJECT_UNAUTHORIZED !== 'false' } } : {}),
    connectTimeout: 6000,
    waitForConnections: true,
    connectionLimit: 4
  };
}

const readZip = async file => JSON.parse((await unzip(await readFile(file))).toString('utf8'));
async function newestBackup() {
  const files = (await readdir(backupDir).catch(() => [])).filter(name => name.endsWith('.json.gz'));
  const dated = await Promise.all(files.map(async name => ({ file: path.join(backupDir, name), time: (await stat(path.join(backupDir, name))).mtimeMs })));
  for (const { file } of dated.sort((a, b) => b.time - a.time)) try { const value = await readZip(file); if (value?.records) return value; } catch {}
  return null;
}
// A damaged file is kept aside, never overwritten, so its data can still be rescued.
async function readGzip(file, fallback) {
  if (!existsSync(file)) return fallback;
  for (let attempt = 0; ; attempt++) {
    try { return await readZip(file); } catch (error) {
      if (['EBUSY', 'EPERM', 'EACCES'].includes(error.code)) { if (attempt < 20) { await wait(250); continue; } throw error; }
      console.error('Damaged data file', file, error);
      await copyFile(file, `${file}.damaged-${Date.now()}`);
      return file === cacheFile ? await newestBackup() ?? fallback : fallback;
    }
  }
}
async function writeGzip(file, value) {
  await mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.tmp`;
  await writeFile(temp, await zip(Buffer.from(JSON.stringify(value), 'utf8')));
  // Antivirus and OneDrive hold a file for a moment, which makes Windows refuse the rename.
  for (let attempt = 0; ; attempt++) try { return await rename(temp, file); } catch (error) { if (attempt >= 20 || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) throw error; await wait(50 + attempt * 25); }
}
function persist({ backup = true } = {}) {
  const write = async () => {
    await writeGzip(cacheFile, { ...state, queue: [] });
    await writeGzip(queueFile, state.queue);
    if (backup && (!state.lastBackup || Date.now() - Date.parse(state.lastBackup) > 12 * 60 * 60 * 1000)) {
      await mkdir(backupDir, { recursive: true });
      await writeGzip(path.join(backupDir, `royal-dam-backup-${new Date().toISOString().replace(/[:.]/g, '-')}.json.gz`), { ...state, queue: [] });
      state.lastBackup = iso();
      const files = (await readdir(backupDir)).filter(x => x.startsWith('royal-dam-backup-') && x.endsWith('.gz')).sort();
      await Promise.all(files.slice(0, -14).map(x => unlink(path.join(backupDir, x))));
      await writeGzip(cacheFile, { ...state, queue: [] });
    }
  };
  const next = persistTail.then(write, write);
  persistTail = next.catch(() => {});
  return next;
}
async function loadCache() {
  await mkdir(root, { recursive: true });
  state = { ...defaultState(), ...(await readGzip(cacheFile, {})) };
  state.records = { ...defaultState().records, ...(state.records || {}) };
  state.queue = await readGzip(queueFile, state.queue || []);
  // migrate: force currency to 'د' on every startup
  if (state.records.settings?.global) {
    state.records.settings.global.currency = 'د';
  }
}
function cleanUser(row) { const data = typeof row.data === 'string' ? JSON.parse(row.data) : row.data; return { ...data, id: row.id, username: row.username, role: data.role || 'viewer' }; }
function userRow(user) { return { id: user.id, username: user.username, passwordHash: user.passwordHash, data: { name: user.name, role: user.role, phone: user.phone || '', email: user.email || '', permsOverride: user.permsOverride || {}, prefs: user.prefs || { theme: 'dark', lang: 'ar' }, mustChangePassword: !!user.mustChangePassword, isTrial: !!user.isTrial, trialExpiresAt: user.trialExpiresAt || null, trialDuration: user.trialDuration || null, suspendedAt: user.suspendedAt || null, suspendReason: user.suspendReason || '', salemBootstrap: !!user.salemBootstrap, lastLoginAt: user.lastLoginAt || null, lastLogoutAt: user.lastLogoutAt || null, lastSeenAt: user.lastSeenAt || null, activeSince: user.activeSince || null, totalUsageSeconds: Number(user.totalUsageSeconds) || 0, loginCount: Number(user.loginCount) || 0 }, tokenVersion: user.tokenVersion || 0, createdAt: user.createdAt || iso(), updatedAt: user.updatedAt || iso() }; }
function isProtectedSalem(user) { const name = String(user?.data?.name || user?.name || '').toLowerCase(); const username = String(user?.username || '').toLowerCase(); const role = user?.data?.role || user?.role; return ['owner', 'admin'].includes(role) && (username === 'salem' || name.includes('salem')); }
function isSalemAdminAccount(user) { return (user?.data?.role || user?.role) === 'admin' && String(user?.username || '').toLowerCase() === 'salem'; }
function publicUser(user) { const { passwordHash, tokenVersion, ...safe } = user; return { ...safe, ...safe.data, isProtected: isProtectedSalem(user) }; }
function signAccess(user) { return jwt.sign({ sub: user.id, tv: user.tokenVersion }, process.env.JWT_SECRET, { expiresIn: '15m' }); }
function signRefresh(user) { return jwt.sign({ sub: user.id, tv: user.tokenVersion, type: 'refresh' }, process.env.JWT_SECRET, { expiresIn: '30d' }); }
function can(user, permission) { const custom = user.data?.permsOverride || {}; return Object.hasOwn(custom, permission) ? !!custom[permission] : (permissions[user.data?.role] || []).includes(permission); }
function clientId(req) { return String(req.headers['x-client-id'] || req.ip || 'unknown').slice(0, 160); }
function localRequest(req) { const remote = String(req.socket?.remoteAddress || req.ip || ''); return remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1'; }
function openPresence(user, req) {
  if (!user) return;
  const now = Date.now();
  const sessions = presence.get(user.id) || new Map();
  const id = clientId(req);
  const existing = sessions.get(id);
  sessions.set(id, { connectedAt: existing?.connectedAt || now, lastSeen: now, userAgent: String(req.headers['user-agent'] || '').slice(0, 180) });
  presence.set(user.id, sessions);
}
function markPresence(req) { if (req.user) openPresence(req.user, req); }
function finalizeUsage(user) {
  if (!user) return;
  const now = Date.now();
  const started = Date.parse(user.data?.activeSince || '');
  if (Number.isFinite(started) && now > started) user.data.totalUsageSeconds = (Number(user.data.totalUsageSeconds) || 0) + Math.floor((now - started) / 1000);
  user.data.lastLogoutAt = new Date(now).toISOString();
  user.data.lastSeenAt = user.data.lastLogoutAt;
  user.data.activeSince = null;
}
function recordLogin(user, req) {
  const now = iso();
  const password = String(req.body.password || '');
  user.data.weakPassword = password.length < 6 || password.toLowerCase() === user.username;
  user.data.lastLoginAt = now;
  user.data.lastSeenAt = now;
  user.data.loginCount = (Number(user.data.loginCount) || 0) + 1;
  if (!user.data.activeSince) user.data.activeSince = now;
  openPresence(user, req);
  user.updatedAt = now;
  queue({ type: 'userUpsert', user });
  persist({ backup: false }).catch(() => {});
}
function removePresence(req) {
  const user = req.user;
  const sessions = presence.get(user?.id);
  if (!user || !sessions) return;
  sessions.delete(clientId(req));
  if (!sessions.size) { presence.delete(user.id); finalizeUsage(user); }
  else user.data.lastSeenAt = new Date(Math.max(...[...sessions.values()].map(session => session.lastSeen))).toISOString();
}
function clearUserPresence(user) { if (!user || !presence.has(user.id)) return; presence.delete(user.id); finalizeUsage(user); }
function prunePresence() {
  const now = Date.now();
  for (const [userId, sessions] of presence) {
    for (const [id, session] of sessions) if (now - session.lastSeen > PRESENCE_TTL_MS) sessions.delete(id);
    if (!sessions.size) { const user = state.users[userId]; if (user) finalizeUsage(user); presence.delete(userId); }
  }
}
function presenceSummary(user) {
  prunePresence();
  const sessions = presence.get(user.id);
  const active = sessions ? [...sessions.values()] : [];
  const lastSeen = active.length ? Math.max(...active.map(x => x.lastSeen)) : Date.parse(user.data?.lastSeenAt || user.data?.lastLogoutAt || '') || null;
  const currentStart = active.length ? Math.min(...active.map(x => x.connectedAt)) : null;
  const currentDurationSeconds = currentStart ? Math.max(0, Math.floor((Date.now() - currentStart) / 1000)) : 0;
  return { online: active.length > 0, deviceCount: active.length, lastSeen: lastSeen ? new Date(lastSeen).toISOString() : null, lastLeftAt: user.data?.lastLogoutAt || null, totalUsageSeconds: (Number(user.data?.totalUsageSeconds) || 0) + currentDurationSeconds, currentDurationSeconds, currentSessionStartedAt: user.data?.activeSince || (currentStart ? new Date(currentStart).toISOString() : null) };
}
function queue(item) { state.queue.push({ ...item, queuedAt: iso() }); }
const RECORD_ENTITIES = ['projects', 'purchases', 'workers', 'treasury', 'materials'];
// A deleted record stays as an empty marker. Without it, another computer that still has the record would upload it again.
function removeRecord(entity, id) {
  const record = { id, deleted: true, createdAt: state.records[entity][id]?.createdAt || iso(), updatedAt: iso() };
  state.records[entity][id] = record;
  return { type: 'recordUpsert', entity, record };
}
function recordList(entity) { return Object.values(state.records[entity] || {}).filter(x => !x.deleted); }
function localRecord(entity, id) { const record = Object.hasOwn(state.records[entity] || {}, id) ? state.records[entity][id] : undefined; return record?.deleted ? undefined : record; }
function defaultSettings() { return { id: 'global', companyName: 'شركة السد الملكي للمقاولات', currency: 'د', location: 'ليبيا', createdAt: iso(), updatedAt: iso() }; }

async function remoteConnect() {
  if (online && db) return true;
  const config = databaseConfig();
  if (!config) return false;
  try {
    db = mysql.createPool(config);
    const conn = await db.getConnection();
    await conn.query("SET NAMES 'utf8mb4'");
    await conn.query('CREATE TABLE IF NOT EXISTS erp_records (entity VARCHAR(32) NOT NULL, id VARCHAR(64) NOT NULL, data LONGTEXT NOT NULL, created_at DATETIME NOT NULL, updated_at DATETIME NOT NULL, PRIMARY KEY(entity,id)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci');
    await conn.query('CREATE TABLE IF NOT EXISTS erp_users (id VARCHAR(64) PRIMARY KEY, username VARCHAR(80) NOT NULL UNIQUE, password_hash VARCHAR(255) NOT NULL, data LONGTEXT NOT NULL, token_version INT NOT NULL DEFAULT 0, created_at DATETIME NOT NULL, updated_at DATETIME NOT NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci');
    try {
      await conn.query('ALTER TABLE erp_records CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci');
      await conn.query('ALTER TABLE erp_users CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci');
    } catch (_) {}
    conn.release();
    online = true;
    return true;
  } catch {
    await db?.end().catch(() => {});
    online = false;
    db = null;
    return false;
  }
}
async function seedLocalUsers() {
  if (Object.keys(state.users).length) return;
  if (!process.env.INITIAL_ADMIN_PASSWORD) return;
  if (String(process.env.INITIAL_ADMIN_PASSWORD).length < 12) throw Error('INITIAL_ADMIN_PASSWORD must be at least 12 characters');
  for (const [name, username, role] of [['مالك الشركة','owner','owner'],['المحاسب الرئيسي','accountant','accountant'],['مدير المشاريع','manager','manager'],['مستخدم تجريبي (مشاهدة فقط)','viewer','viewer']]) {
    const user = userRow({ id: uid(), name, username, passwordHash: await bcrypt.hash(process.env.INITIAL_ADMIN_PASSWORD, 12), role, mustChangePassword: true });
    state.users[user.id] = user; queue({ type: 'userUpsert', user });
  }
  await persist();
}
const salemPasswordFile = path.join(root, 'SALEM_PASSWORD.txt');
async function ensureSalemAccount() {
  const username = 'salem';
  let user = Object.values(state.users).find(item => item.username === username);
  const bootstrapped = !!user?.data?.salemBootstrap;
  // A leftover password file means the random password from 6.0.5 was never changed, so it goes back to the default.
  const needsPassword = !bootstrapped || existsSync(salemPasswordFile);
  if (!needsPassword && user.data?.role === 'admin') return;
  const passwordHash = needsPassword ? await bcrypt.hash(process.env.SALEM_PASSWORD || 'salem', 12) : user.passwordHash;
  if (!user) {
    user = userRow({ id: uid(), name: 'سالم أحمد', username, passwordHash, role: 'admin', mustChangePassword: false, salemBootstrap: true });
    state.users[user.id] = user;
  } else {
    user.data = { ...user.data, name: 'سالم أحمد', role: 'admin', salemBootstrap: true, suspendedAt: null, suspendReason: '' };
    user.passwordHash = passwordHash;
    user.tokenVersion = (user.tokenVersion || 0) + 1;
    user.updatedAt = iso();
  }
  queue({ type: 'userUpsert', user });
  await persist();
  if (existsSync(salemPasswordFile)) await unlink(salemPasswordFile);
}
async function pushOperation(operation) {
  if (!online) throw Error('offline');
  if (operation.type === 'recordUpsert') {
    const r = operation.record;
    await db.query('INSERT INTO erp_records VALUES(?,?,?,?,?) ON DUPLICATE KEY UPDATE data=VALUES(data),updated_at=VALUES(updated_at)', [operation.entity, r.id, JSON.stringify(r), new Date(r.createdAt), new Date(r.updatedAt)]);
  } else if (operation.type === 'recordDelete') await db.query('DELETE FROM erp_records WHERE entity=? AND id=?', [operation.entity, operation.id]);
  else if (operation.type === 'userUpsert') {
    const u = operation.user;
    await db.query('INSERT INTO erp_users VALUES(?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE username=VALUES(username),password_hash=VALUES(password_hash),data=VALUES(data),token_version=VALUES(token_version),updated_at=VALUES(updated_at)', [u.id, u.username, u.passwordHash, JSON.stringify(u.data), u.tokenVersion, new Date(u.createdAt), new Date(u.updatedAt)]);
  } else if (operation.type === 'userDelete') await db.query('DELETE FROM erp_users WHERE id=?', [operation.id]);
}
function pendingOperation(entity, id) {
  return state.queue.find(operation =>
    operation.entity === entity && operation.id === id ||
    operation.type === 'userDelete' && entity === 'users' && operation.id === id ||
    operation.type === 'recordUpsert' && operation.entity === entity && operation.record?.id === id ||
    operation.type === 'userUpsert' && operation.user?.id === id
  );
}

function mergeCollection(local, remote, entity) {
  const merged = {};
  for (const id of new Set([...Object.keys(local || {}), ...Object.keys(remote || {})])) {
    const pending = pendingOperation(entity, id);
    if (pending?.type === 'recordDelete' || pending?.type === 'userDelete') continue;
    if (pending?.type === 'recordUpsert') {
      merged[id] = local[id];
      continue;
    }
    if (pending?.type === 'userUpsert') {
      merged[id] = local[id];
      continue;
    }
    const localValue = local?.[id];
    const remoteValue = remote?.[id];
    if (!localValue) merged[id] = remoteValue;
    else if (!remoteValue) merged[id] = localValue;
    else merged[id] = Date.parse(localValue.updatedAt || 0) > Date.parse(remoteValue.updatedAt || 0) ? localValue : remoteValue;
  }
  return merged;
}

function queueLocalOnly(local, remote, entity, type) {
  for (const [id, value] of Object.entries(local || {})) {
    if (pendingOperation(entity, id) || remote?.[id] && !(Date.parse(value.updatedAt || 0) > Date.parse(remote[id].updatedAt || 0))) continue;
    queue(type === 'userUpsert' ? { type, user: value } : { type, entity, record: value });
  }
}

async function pullRemote() {
  const [records, users] = await Promise.all([db.query('SELECT * FROM erp_records'), db.query('SELECT * FROM erp_users')]);
  const remoteRecords = Object.fromEntries([...ENTITIES, 'settings'].map(x => [x, {}]));
  for (const r of records[0]) { const parsed = JSON.parse(r.data); remoteRecords[r.entity] ||= {}; remoteRecords[r.entity][r.id] = { ...parsed, id: r.id, createdAt: parsed.createdAt || new Date(r.created_at).toISOString(), updatedAt: parsed.updatedAt || new Date(r.updated_at).toISOString() }; }
  const nextUsers = {};
  for (const r of users[0]) { const user = userRow({ ...cleanUser(r), passwordHash: r.password_hash, tokenVersion: r.token_version, createdAt: new Date(r.created_at).toISOString(), updatedAt: new Date(r.updated_at).toISOString() }); nextUsers[user.id] = user; }
  const localRecords = state.records;
  const localUsers = state.users;
  state.records = Object.fromEntries([...ENTITIES, 'settings'].map(entity => [entity, mergeCollection(localRecords[entity], remoteRecords[entity], entity)]));
  state.users = mergeCollection(localUsers, nextUsers, 'users');
  queueLocalOnly(localRecords.projects, remoteRecords.projects, 'projects', 'recordUpsert');
  for (const entity of [...ENTITIES.filter(x => x !== 'projects'), 'settings']) queueLocalOnly(localRecords[entity], remoteRecords[entity], entity, 'recordUpsert');
  queueLocalOnly(localUsers, nextUsers, 'users', 'userUpsert');
  // A user deleted on another computer must not come back from this one.
  for (const id of localRecord('settings', 'deletedUsers')?.ids || []) if (state.users[id]) {
    delete state.users[id];
    state.queue = state.queue.filter(operation => operation.user?.id !== id);
    queue({ type: 'userDelete', id });
  }
  state.lastSync = iso();
  // migrate: force currency to 'د' after remote pull
  if (state.records.settings?.global) state.records.settings.global.currency = 'د';
}
// Without an online database the file on this computer is the only copy, so there is nothing to wait for.
const localOnly = () => !databaseConfig();
const upToDate = () => online || localOnly();
async function sync() {
  if (localOnly()) {
    // If a database is added later, pullRemote() sends it everything that is missing or older there.
    if (state.queue.length) { state.queue = []; await persist({ backup: false }); }
    return true;
  }
  if (syncing || !await remoteConnect()) return false;
  syncing = true;
  try {
    while (state.queue.length) {
      const op = state.queue[0];
      try { await pushOperation(op); } catch (error) {
        // Only a record the database can never accept (classes 22 and 23: bad data) is set aside, because it would block everything behind it.
        if (error.fatal || !/^2[23]/.test(error.sqlState || '')) throw error;
        console.error('Database refused an operation', error.message);
        await appendFile(path.join(root, 'refused-operations.log'), JSON.stringify({ at: iso(), error: error.message, type: op.type, entity: op.entity, id: op.id || op.record?.id || op.user?.id, record: op.record }) + '\n', 'utf8');
      }
      state.queue.shift();
      await persist({ backup: false });
    }
    await pullRemote(); await persist(); return true;
  } catch { await db?.end().catch(() => {}); online = false; db = null; return false; } finally { syncing = false; }
}
async function commit(operation) {
  queue(operation); await persist();
  if (await sync()) return { synced: true };
  return { synced: false };
}
async function purgeExpiredChats() { const removed = purgeExpiredChatRecords(state.records); for (const item of removed) queue({ type: 'recordDelete', entity: item.collection, id: item.id }); if (removed.length) { await persist({ backup: false }); await sync(); } return removed; }
async function ensureData() { await loadCache(); const connected = await remoteConnect(); if (process.env.REQUIRE_REMOTE_DB === 'true' && !connected) throw Error('Remote database is required but unavailable'); if (connected) { await pullRemote(); await persist({ backup: false }); } if (!Object.keys(state.users).length) await seedLocalUsers(); await ensureSalemAccount(); await sync(); await purgeExpiredChats(); }
function authenticate(req, res, next) { try { const raw = req.headers.authorization?.replace(/^Bearer\s+/, ''); const payload = jwt.verify(raw, process.env.JWT_SECRET); const user = state.users[payload.sub]; if (payload.type === 'refresh' || !user || user.tokenVersion !== payload.tv) throw Error(); if (user.data?.suspendedAt) return res.status(403).json({ message: '⛔ تم تعليق هذا الحساب بواسطة المالك.' }); if (user.data?.isTrial && user.data?.trialExpiresAt && Date.now() > Date.parse(user.data.trialExpiresAt)) { return res.status(403).json({ message: '⛔ انتهت الفترة التجريبية لهذا الحساب.' }); } req.user = user; markPresence(req); next(); } catch (error) { if (error?.status === 403) return res.status(403).json({ message: error.message }); res.status(401).json({ message: 'انتهت الجلسة أو تم إنهاؤها من جهاز آخر' }); } }
function allow(permission) { return (req, res, next) => can(req.user, permission) ? next() : res.status(403).json({ message: 'ليس لديك الصلاحية المطلوبة' }); }
function hostOwnerOnly(req, res, next) { if (!isSalemAdminAccount(req.user)) return res.status(403).json({ message: 'لوحة الإدارة متاحة لحساب سالم فقط' }); next(); }
function response(res, data, result, status = 200) { res.status(result.synced ? status : 202).json({ ...data, syncStatus: result.synced ? 'synced' : 'pending' }); }

if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32 || process.env.JWT_SECRET.includes('change-this')) throw Error('JWT_SECRET must be a strong server-only secret');
await ensureData();
const app = express();
// Express 4 does not catch errors from async handlers: without this, one failed save would close the whole server.
const safe = handler => typeof handler !== 'function' || handler.length === 4 ? handler : (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
for (const method of ['get', 'post', 'put', 'delete']) { const add = app[method].bind(app); app[method] = (route, ...handlers) => handlers.length ? add(route, ...handlers.map(safe)) : add(route); }
const allowedOrigins = (process.env.CORS_ORIGIN || '').split(',').map(x => x.trim()).filter(Boolean);
app.use(helmet()); app.use(cors({ origin: (origin, callback) => {
  const nativeLocalOrigin = typeof origin === 'string' && (
    origin === 'http://127.0.0.1' ||
    origin.startsWith('http://127.0.0.1:') ||
    origin === 'http://localhost' ||
    origin.startsWith('http://localhost:') ||
    origin === 'https://localhost' ||
    origin.startsWith('https://localhost:') ||
    origin === 'capacitor://localhost' ||
    origin === 'ionic://localhost'
  );
  if (!origin || origin === 'null' || nativeLocalOrigin) return callback(null, true);
  if (allowedOrigins.includes('*')) return callback(null, '*');
  return callback(null, allowedOrigins.includes(origin) ? origin : false);
} }));
// Registered before the 2mb parser: a whole backup is bigger, and only the signed-in owner may send one.
const BACKUP_ENTITIES = ['projects', 'purchases', 'workers', 'treasury', 'materials', 'settings'];
const activityFile = path.join(root, 'activity.log');
const logActivity = entry => appendFile(activityFile, JSON.stringify({ at: iso(), ...entry }) + '\n', 'utf8').catch(error => console.error('activity log failed', error));
app.post('/api/admin/restore', authenticate, hostOwnerOnly, express.json({ limit: '50mb' }), async (req, res) => {
  const incoming = req.body?.records;
  const isMap = value => !!value && typeof value === 'object' && !Array.isArray(value);
  if (!isMap(incoming) || !BACKUP_ENTITIES.every(entity => isMap(incoming[entity]) && Object.entries(incoming[entity]).every(([id, record]) => isMap(record) && record.id === id))) return res.status(422).json({ message: 'ملف النسخة الاحتياطية غير صالح' });
  await writeGzip(path.join(backupDir, `pre-restore-${iso().replace(/[:.]/g, '-')}.json.gz`), { ...state, queue: [] });
  for (const entity of BACKUP_ENTITIES) {
    const removed = Object.keys(state.records[entity] || {}).filter(id => !Object.hasOwn(incoming[entity], id)).map(id => [id, removeRecord(entity, id).record]);
    state.records[entity] = Object.fromEntries([...removed, ...Object.entries(incoming[entity]).map(([id, record]) => [id, { ...record, updatedAt: iso() }])]);
    for (const record of Object.values(state.records[entity])) queue({ type: 'recordUpsert', entity, record });
  }
  await persist();
  await sync();
  await logActivity({ user: req.user.username, action: 'restore', entity: 'backup', label: '' });
  res.json({ message: 'تمت استعادة النسخة الاحتياطية' });
});
// Also before the 2mb parser: a year of transactions is a big table.
app.post('/api/export/table', authenticate, express.json({ limit: '20mb' }), async (req, res) => {
  const rows = req.body?.rows;
  if (!Array.isArray(rows) || !rows.length || rows.length > 50_000 || !rows.every(row => Array.isArray(row) && row.length <= 60)) return res.status(422).json({ message: 'لا توجد بيانات للتصدير' });
  const { buildTableWorkbook } = await import('./services/quantityTakeoffExcel.js');
  res.type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet').send(Buffer.from(await buildTableWorkbook(rows)));
});
app.use(express.json({ limit: '2mb' }));
const MAX_TAKEOFF_FILES = 5;
const takeoffUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 100 * 1024 * 1024, files: 10 },
});
// No sync here: the 15-second background sync covers it, and this route is unauthenticated, so forcing a database sync would be a free denial-of-service lever.
app.get('/health', (_, res) => { res.json({ ok: true, database: online ? 'mysql' : 'offline-cache', online, queued: state.queue.length, lastSync: state.lastSync }); });
app.get('/api/sync-status', authenticate, async (_, res) => { await sync(); res.json({ online: upToDate(), database: online ? 'mysql' : 'offline-cache', queued: state.queue.length, lastSync: state.lastSync, backupFile: cacheFile }); });
app.post('/api/auth/login', rateLimit({ windowMs: 15 * 60 * 1000, max: 10, skipSuccessfulRequests: true, message: { message: 'محاولات دخول خاطئة كثيرة. انتظر 15 دقيقة ثم حاول مرة أخرى.' } }), async (req, res) => { await sync(); const user = Object.values(state.users).find(x => x.username === String(req.body.username || '').toLowerCase()); if (!user || !await bcrypt.compare(req.body.password || '', user.passwordHash)) return res.status(401).json({ message: 'اسم المستخدم أو كلمة المرور غير صحيحة' }); if (user.data?.suspendedAt) return res.status(403).json({ message: '⛔ تم تعليق هذا الحساب بواسطة المالك.' }); if (user.data?.isTrial && user.data?.trialExpiresAt && Date.now() > Date.parse(user.data.trialExpiresAt)) { return res.status(403).json({ message: '⛔ انتهت الفترة التجريبية لهذا الحساب. يرجى التواصل مع مالك المنظومة للتمديد.' }); } recordLogin(user, req); res.json({ accessToken: signAccess(user), refreshToken: signRefresh(user), user: publicUser(user), sync: { online, queued: state.queue.length } }); });
app.post('/api/auth/refresh', (req, res) => { try { const payload = jwt.verify(req.body.refreshToken, process.env.JWT_SECRET); const user = state.users[payload.sub]; if (payload.type !== 'refresh' || !user || user.tokenVersion !== payload.tv) throw Error(); if (user.data?.suspendedAt) return res.status(403).json({ message: '⛔ تم تعليق هذا الحساب بواسطة المالك.' }); if (user.data?.isTrial && user.data?.trialExpiresAt && Date.now() > Date.parse(user.data.trialExpiresAt)) { return res.status(403).json({ message: '⛔ انتهت الفترة التجريبية لهذا الحساب.' }); } res.json({ accessToken: signAccess(user), refreshToken: signRefresh(user) }); } catch (error) { if (error?.status === 403) return res.status(403).json({ message: error.message }); res.status(401).json({ message: 'انتهت الجلسة' }); } });
app.use('/api', authenticate);
app.use('/api', (req, res, next) => {
  const [, entity, id] = req.path.match(/^\/(?:admin\/)?(projects|purchases|workers|treasury|materials|settings|users|logout-all-users|logout-all)(?:\/([^/]+))?/) || [];
  if (!entity || req.method === 'GET') return next();
  // Read the name now: after a delete the record is gone.
  const before = entity === 'users' ? state.users[id] : state.records[entity]?.[id];
  const source = { ...before, ...before?.data, ...req.body };
  const label = String(source.name || source.username || source.supplier || source.category || '').slice(0, 120);
  res.on('finish', () => { if (res.statusCode < 400) logActivity({ user: req.user.username, action: req.method === 'DELETE' ? 'delete' : id ? 'update' : 'create', entity, id: id || '', label }); });
  next();
});
app.get('/api/admin/activity', hostOwnerOnly, async (_, res) => {
  const text = await readFile(activityFile, 'utf8').catch(error => { if (error.code === 'ENOENT') return ''; throw error; });
  res.json(text.split('\n').filter(Boolean).slice(-100).reverse().flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } }));
});
app.get('/api/admin/backup', hostOwnerOnly, (_, res) => res.json({ app: 'Royal Dam ERP', exportedAt: iso(), records: Object.fromEntries(BACKUP_ENTITIES.map(entity => [entity, Object.fromEntries(Object.entries(state.records[entity] || {}).filter(([, record]) => !record.deleted))])) }));
app.post('/api/presence/heartbeat', (req, res) => { markPresence(req); res.json({ ok: true, at: iso() }); });
app.post('/api/presence/leave', (req, res) => { removePresence(req); res.status(204).end(); });
app.post('/api/ai/ask', allow('viewTakeoffs'), rateLimit({ windowMs: 15 * 60 * 1000, max: 30, keyGenerator: req => req.user.id }), takeoffUpload.fields([{ name: 'files', maxCount: 10 }]), async (req, res) => { try { const message = String(req.body.message || '').trim(); const files = req.files?.files || []; const apiKeys = geminiApiKeys(); if (!message || message.length > 4000) return res.status(422).json({ message: 'اكتب سؤالاً من 1 إلى 4000 حرف' }); if (files.length > MAX_TAKEOFF_FILES) return res.status(422).json({ message: `يمكن معالجة ${MAX_TAKEOFF_FILES} ملفات كحد أقصى في الطلب الواحد` }); if (files.reduce((sum, file) => sum + file.size, 0) > 100 * 1024 * 1024) return res.status(413).json({ message: 'إجمالي الملفات يتجاوز 100 ميجابايت' }); let history = []; try { const parsed = JSON.parse(String(req.body.history || '[]')); history = Array.isArray(parsed) ? parsed : []; } catch {} res.json({ answer: await askGemini(message, { apiKey: apiKeys[0], apiKeys, model: process.env.GEMINI_MODEL, files, history }) }); } catch (error) { res.status(error.message === 'GEMINI_API_KEY is not configured' ? 503 : error.status === 429 ? 429 : 422).json({ message: error.message }); } });
app.post('/api/auth/logout', async (req, res) => { removePresence(req); req.user.tokenVersion++; req.user.updatedAt = iso(); const result = await commit({ type: 'userUpsert', user: req.user }); res.status(result.synced ? 204 : 202).end(); });
app.get('/api/me', (req, res) => res.json(publicUser(req.user)));
app.put('/api/me', async (req, res) => { if (req.body.name && !isProtectedSalem(req.user)) req.user.data.name = String(req.body.name).trim(); if (req.body.prefs) req.user.data.prefs = { ...req.user.data.prefs, ...req.body.prefs }; req.user.updatedAt = iso(); const result = await commit({ type: 'userUpsert', user: req.user }); response(res, publicUser(req.user), result); });
app.put('/api/me/password', rateLimit({ windowMs: 15 * 60 * 1000, max: 10, keyGenerator: req => req.user.id }), async (req, res) => { const password = String(req.body.password || ''); if (!await bcrypt.compare(String(req.body.currentPassword || ''), req.user.passwordHash)) return res.status(422).json({ message: 'كلمة المرور الحالية غير صحيحة' }); const minimum = isProtectedSalem(req.user) ? 12 : 4; if (password.length < minimum) return res.status(422).json({ message: `كلمة المرور يجب أن تكون ${minimum} أحرف على الأقل` }); req.user.passwordHash = await bcrypt.hash(password, 12); req.user.data.weakPassword = false; req.user.updatedAt = iso(); if (req.user.username === 'salem') await unlink(salemPasswordFile).catch(() => {}); const result = await commit({ type: 'userUpsert', user: req.user }); response(res, { message: 'تم تغيير كلمة المرور' }, result); });

function ownsTakeoff(req, takeoff) { return takeoff && (takeoff.createdBy === req.user.id || ['owner', 'admin'].includes(req.user.data?.role)); }
function chatForUser(session, userId) { return session?.createdBy === userId; }
function addRecord(entity, record) { state.records[entity][record.id] = record; queue({ type: 'recordUpsert', entity, record }); }
const takeoffRateLimit = rateLimit({ windowMs: 15 * 60 * 1000, max: 30, keyGenerator: req => req.user.id, standardHeaders: true, legacyHeaders: false });

app.get('/api/quantity-takeoffs', allow('viewTakeoffs'), async (req, res) => {
  await purgeExpiredChats();
  res.json(recordList('quantityTakeoffs').filter(takeoff => ownsTakeoff(req, takeoff)).map(({ items, analysis, ...summary }) => ({ ...summary, itemCount: items.length })));
});
app.post('/api/quantity-takeoffs', allow('editTakeoffs'), takeoffRateLimit, takeoffUpload.fields([{ name: 'files', maxCount: 10 }, { name: 'file', maxCount: 1 }]), async (req, res) => {
  const files = [...(req.files?.files || []), ...(req.files?.file || [])];
  if (!files.length) return res.status(400).json({ message: 'ارفع ملفًا أو مجلدًا يحتوي على ملفات المخطط أو جدول الكميات' });
  if (files.length > MAX_TAKEOFF_FILES) return res.status(422).json({ message: `يمكن معالجة ${MAX_TAKEOFF_FILES} ملفات كحد أقصى في الطلب الواحد` });
  if (files.reduce((sum, file) => sum + file.size, 0) > 100 * 1024 * 1024) return res.status(413).json({ message: 'إجمالي الملفات يتجاوز 100 ميجابايت' });
  const unsupported = files.find(file => !isSupportedTakeoffFile(file));
  if (unsupported) return res.status(415).json({ message: `نوع الملف غير مدعوم: ${unsupported.originalname}` });
  await purgeExpiredChats();
  const filenames = files.map(file => normalizeUploadedFilename(file.originalname).replace(/[\\/\u0000-\u001f]/g, '_').slice(0, 200));
  const title = String(req.body.title || (filenames.length === 1 ? filenames[0] : `${filenames.length} ملفات`)).slice(0, 200);
  const session = { id: uid(), createdBy: req.user.id, projectId: String(req.body.projectId || ''), title, createdAt: iso(), updatedAt: iso(), status: 'processing' };
  addRecord('chatSessions', session);
  const userMessage = { id: uid(), sessionId: session.id, createdBy: req.user.id, role: 'user', content: `استخراج حصر من ${filenames.join('، ')}`, createdAt: iso(), updatedAt: iso() };
  addRecord('chatMessages', userMessage);
  // Saved once by the owner and used in every takeoff.
  const setup = localRecord('settings', 'global')?.takeoff || {};
  const request = [String(req.body.request || '').trim(), String(setup.rules || '').trim()].filter(Boolean).join('\n');
  const height = value => Number(value) > 0 && Number(value) < 20 ? Number(value) : 0;
  const heights = { wallHeight: height(setup.wallHeight), doorHeight: height(setup.doorHeight), windowHeight: height(setup.windowHeight) };
  try {
    const extractedItems = [];
    const unread = [], analysis = [];
    let firstError;
    for (const file of files) {
      const apiKeys = geminiApiKeys();
      const sourceName = normalizeUploadedFilename(file.originalname);
      const extracted = await extractWithGemini(file, { apiKey: apiKeys[0], apiKeys, request, ...heights, model: process.env.GEMINI_TAKEOFF_MODEL || undefined })
        .catch(error => { firstError ||= error; return { items: [unreadItem(sourceName, error.message)], unread: ['الملف كامل'], failed: true }; });
      if (extracted.failed && files.length === 1) throw firstError;
      analysis.push(...(extracted.analysis || []).map(line => files.length === 1 ? line : { ...line, check: `${sourceName} — ${line.check}` }));
      unread.push(...extracted.unread.map(part => `${sourceName} — ${part}`));
      extractedItems.push(...extracted.items.map(item => files.length === 1 ? item : { ...item, notes: item.notes ? `${sourceName} — ${item.notes}` : sourceName }));
    }
    if (firstError && extractedItems.every(item => item.description.startsWith('⚠'))) throw firstError;
    const pricedItems = applyPrices(extractedItems, setup.prices);
    const totals = calculateTotals(pricedItems);
    const takeoff = { id: uid(), createdBy: req.user.id, projectId: session.projectId, title: session.title, sourceFile: { name: filenames.length === 1 ? filenames[0] : `${filenames.length} ملفات`, type: 'application/octet-stream', size: files.reduce((sum, file) => sum + file.size, 0) }, sourceFiles: filenames.map((name, index) => ({ name, type: files[index].mimetype, size: files[index].size })), items: pricedItems, unread, analysis, ...totals, createdAt: iso(), updatedAt: iso() };
    session.status = 'completed'; session.takeoffId = takeoff.id; session.updatedAt = iso();
    addRecord('quantityTakeoffs', takeoff);
    const assistantMessage = { id: uid(), sessionId: session.id, createdBy: req.user.id, role: 'assistant', content: JSON.stringify({ itemCount: totals.itemCount, total: totals.total }), createdAt: iso(), updatedAt: iso() };
    addRecord('chatMessages', assistantMessage);
    queue({ type: 'recordUpsert', entity: 'chatSessions', record: session });
    await persist();
    await sync();
    res.status(201).json(takeoff);
  } catch (error) {
    session.status = 'failed'; session.error = error.message; session.updatedAt = iso();
    queue({ type: 'recordUpsert', entity: 'chatSessions', record: session });
    const errorMessage = { id: uid(), sessionId: session.id, createdBy: req.user.id, role: 'system', content: error.message, createdAt: iso(), updatedAt: iso() };
    addRecord('chatMessages', errorMessage);
    await persist({ backup: false });
    await sync();
    res.status(error.message === 'GEMINI_API_KEY is not configured' ? 503 : error.status === 429 ? 429 : 422).json({ message: error.message, sessionId: session.id });
  }
});
app.get('/api/quantity-takeoffs/:id', allow('viewTakeoffs'), async (req, res) => {
  await purgeExpiredChats();
  const takeoff = localRecord('quantityTakeoffs', req.params.id);
  if (!ownsTakeoff(req, takeoff)) return res.status(404).json({ message: 'غير موجود' });
  res.json(takeoff);
});
app.delete('/api/quantity-takeoffs/:id', allow('editTakeoffs'), async (req, res) => {
  const takeoff = localRecord('quantityTakeoffs', req.params.id);
  if (!ownsTakeoff(req, takeoff)) return res.status(404).json({ message: 'غير موجود' });
  const sessions = recordList('chatSessions').filter(session => session.takeoffId === takeoff.id);
  const sessionIds = new Set(sessions.map(session => session.id));
  for (const message of recordList('chatMessages')) {
    if (sessionIds.has(message.sessionId)) {
      delete state.records.chatMessages[message.id];
      queue({ type: 'recordDelete', entity: 'chatMessages', id: message.id });
    }
  }
  for (const session of sessions) {
    delete state.records.chatSessions[session.id];
    queue({ type: 'recordDelete', entity: 'chatSessions', id: session.id });
  }
  const result = await commit(removeRecord('quantityTakeoffs', takeoff.id));
  res.status(result.synced ? 204 : 202).end();
});
app.get('/api/quantity-takeoffs/:id/export', allow('viewTakeoffs'), async (req, res, next) => {
  try {
    const takeoff = localRecord('quantityTakeoffs', req.params.id);
    if (!ownsTakeoff(req, takeoff)) return res.status(404).json({ message: 'غير موجود' });
    const { buildQuantityTakeoffWorkbook } = await import('./services/quantityTakeoffExcel.js');
    const buffer = await buildQuantityTakeoffWorkbook(takeoff);
    res.type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="quantity-takeoff-${takeoff.id}.xlsx"`);
    res.send(buffer);
  } catch (error) { next(error); }
});
app.get('/api/chat-sessions', allow('viewTakeoffs'), async (req, res) => {
  await purgeExpiredChats();
  res.json(recordList('chatSessions').filter(session => chatForUser(session, req.user.id)));
});
app.get('/api/chat-sessions/:id/messages', allow('viewTakeoffs'), async (req, res) => {
  await purgeExpiredChats();
  const session = localRecord('chatSessions', req.params.id);
  if (!chatForUser(session, req.user.id)) return res.status(404).json({ message: 'غير موجود' });
  res.json(recordList('chatMessages').filter(message => message.sessionId === session.id && message.createdBy === req.user.id));
});

const routePermissions = { projects: 'editProjects', purchases: 'editPurchases', workers: 'editWorkers', treasury: 'editTreasury', materials: 'editMaterials' };
const viewPermissions = { projects: 'viewProjects', purchases: 'viewPurchases', workers: 'viewWorkers', treasury: 'viewTreasury', materials: 'viewMaterials' };
// Every role may view everything unless the owner switched it off for that user.
const canView = (user, entity) => user.data?.permsOverride?.[viewPermissions[entity]] !== false;
const VALID_ID = /^[\w-]{1,64}$/;
const takesOwnerMoney = (req, record) => record?.type === 'owner' && !can(req.user, 'ownerWithdraw');
// Money paid to a worker is kept on the worker and in the treasury, so both must change together.
function changeWorkerPaid(workerId, amount) {
  const worker = localRecord('workers', workerId);
  if (!worker) return null;
  const record = { ...worker, totalPaid: Math.max(0, Math.round(((Number(worker.totalPaid) || 0) + amount) * 100) / 100), updatedAt: iso() };
  state.records.workers[workerId] = record;
  queue({ type: 'recordUpsert', entity: 'workers', record });
  return record;
}
app.post('/api/workers/:id/pay', allow('editWorkers'), async (req, res) => {
  const worker = localRecord('workers', req.params.id);
  const paymentId = String(req.body.paymentId || uid()), amount = Number(req.body.amount);
  if (!worker) return res.status(404).json({ message: 'العامل غير موجود' });
  if (!VALID_ID.test(paymentId) || !Number.isFinite(amount) || amount <= 0) return res.status(422).json({ message: 'أدخل مبلغًا صحيحًا' });
  // The same payment sent twice (slow network) is only counted once.
  if (state.records.treasury[paymentId]) return response(res, { worker, payment: state.records.treasury[paymentId] }, { synced: upToDate() });
  const notes = String(req.body.notes || '').trim().slice(0, 500);
  const payment = { id: paymentId, type: 'out', category: 'رواتب عمال', amount, projectId: worker.projectId || '', date: req.body.date || iso(), description: `صرف راتب: ${worker.name}${notes ? ` — ${notes}` : ''}`, by: req.user.data?.name || req.user.username, sourceId: worker.id, workerId: worker.id, sourceType: 'worker', createdAt: iso(), updatedAt: iso() };
  const updated = changeWorkerPaid(worker.id, amount);
  state.records.treasury[payment.id] = payment;
  const result = await commit({ type: 'recordUpsert', entity: 'treasury', record: payment });
  response(res, { worker: updated, payment }, result, 201);
});
for (const [entity, permission] of Object.entries(routePermissions)) {
  app.get(`/api/${entity}`, (req, res) => res.json(canView(req.user, entity) ? recordList(entity) : []));
  app.post(`/api/${entity}`, allow(permission), async (req, res) => {
    const requestedId = String(req.body.id || '').trim();
    if (requestedId && !VALID_ID.test(requestedId)) return res.status(422).json({ message: 'معرّف السجل غير صالح' });
    if (takesOwnerMoney(req, req.body)) return res.status(403).json({ message: 'السحب الشخصي للمالك فقط' });
    if (requestedId && state.records[entity][requestedId]) return response(res, state.records[entity][requestedId], { synced: upToDate() });
    const record = { ...req.body, id: requestedId || uid(), createdAt: req.body.createdAt || iso(), updatedAt: req.body.updatedAt || iso() };
    delete record.deleted;
    if (entity === 'purchases' && !record.number) record.number = `PUR-${Date.now().toString().slice(-6)}`;
    state.records[entity][record.id] = record;
    const result = await commit({ type: 'recordUpsert', entity, record });
    response(res, record, result, 201);
  });
  app.put(`/api/${entity}/:id`, allow(permission), async (req, res) => {
    const old = localRecord(entity, req.params.id);
    if (!old) return res.status(404).json({ message: 'هذا السجل محذوف أو غير موجود' });
    if (entity === 'treasury' && (takesOwnerMoney(req, old) || takesOwnerMoney(req, req.body))) return res.status(403).json({ message: 'السحب الشخصي للمالك فقط' });
    // Forms send only the fields they show, so the rest (invoice number, link to the worker) is kept.
    const record = { ...old, ...req.body, id: old.id, createdAt: old.createdAt, updatedAt: iso() };
    delete record.deleted; delete record.syncStatus;
    state.records[entity][record.id] = record;
    if (entity === 'treasury' && old.workerId) changeWorkerPaid(old.workerId, (Number(record.amount) || 0) - (Number(old.amount) || 0));
    const result = await commit({ type: 'recordUpsert', entity, record });
    response(res, record, result);
  });
  app.delete(`/api/${entity}/:id`, allow(permission), async (req, res) => {
    const old = localRecord(entity, req.params.id);
    if (!old) return res.status(204).end();
    if (entity === 'treasury' && takesOwnerMoney(req, old)) return res.status(403).json({ message: 'السحب الشخصي للمالك فقط' });
    if (entity === 'treasury' && old.workerId) changeWorkerPaid(old.workerId, -(Number(old.amount) || 0));
    const result = await commit(removeRecord(entity, old.id));
    res.status(result.synced ? 204 : 202).end();
  });
}
app.get('/api/settings', (_, res) => res.json(localRecord('settings', 'global') || defaultSettings()));
app.put('/api/settings', allow('editSettings'), async (req, res) => { const old = localRecord('settings', 'global') || defaultSettings(); const record = { ...old, ...req.body, id: 'global', createdAt: old.createdAt, updatedAt: iso() }; delete record.syncStatus; state.records.settings.global = record; const result = await commit({ type: 'recordUpsert', entity: 'settings', record }); response(res, record, result); });
app.get('/api/users', allow('manageUsers'), (_, res) => res.json(Object.values(state.users).map(publicUser)));
app.get('/api/admin/overview', hostOwnerOnly, async (_, res) => {
  await sync();
  const users = Object.values(state.users).map(user => ({
    ...publicUser(user),
    ...presenceSummary(user),
  }));
  res.json({
    generatedAt: iso(),
    database: online ? 'mysql' : 'offline-cache',
    uptimeSeconds: Math.floor(process.uptime()),
    onlineCount: users.filter(user => user.online).length,
    totalUsers: users.length,
    suspendedCount: users.filter(user => user.suspendedAt).length,
    queued: state.queue.length,
    lastSync: state.lastSync,
    users,
  });
});
app.post('/api/admin/users/:id/logout', hostOwnerOnly, async (req, res) => {
  const user = state.users[req.params.id];
  if (!user) return res.status(404).json({ message: 'المستخدم غير موجود' });
  if (user.id === req.user.id) return res.status(400).json({ message: 'لا يمكنك إنهاء جلستك من هنا' });
  if (isProtectedSalem(user)) return res.status(403).json({ message: 'حساب سالم محمي ولا يمكن إنهاء جلسته' });
  user.tokenVersion = (user.tokenVersion || 0) + 1;
  user.updatedAt = iso();
  clearUserPresence(user);
  const result = await commit({ type: 'userUpsert', user });
  response(res, { message: 'تم إنهاء جلسة المستخدم' }, result);
});
app.post('/api/admin/logout-all-users', hostOwnerOnly, async (req, res) => {
  for (const user of Object.values(state.users)) {
    if (user.id === req.user.id) continue;
    user.tokenVersion = (user.tokenVersion || 0) + 1;
    user.updatedAt = iso();
    queue({ type: 'userUpsert', user });
  }
  for (const user of Object.values(state.users)) if (user.id !== req.user.id) clearUserPresence(user);
  presence.clear();
  markPresence(req);
  await persist();
  const synced = await sync();
  res.json({ message: 'تم إنهاء جلسات جميع المستخدمين الآخرين', syncStatus: synced ? 'synced' : 'pending' });
});
app.post('/api/admin/users/:id/suspend', hostOwnerOnly, async (req, res) => {
  const user = state.users[req.params.id];
  if (!user) return res.status(404).json({ message: 'المستخدم غير موجود' });
  if (isProtectedSalem(user)) return res.status(403).json({ message: 'حساب سالم محمي ولا يمكن تعليقه' });
  if (user.id === req.user.id) return res.status(400).json({ message: 'لا يمكنك تعليق حسابك الحالي' });
  user.data.suspendedAt = iso();
  user.data.suspendReason = String(req.body?.reason || 'تم التعليق بواسطة مالك المنظومة').trim().slice(0, 240);
  user.tokenVersion = (user.tokenVersion || 0) + 1;
  user.updatedAt = iso();
  clearUserPresence(user);
  const result = await commit({ type: 'userUpsert', user });
  response(res, publicUser(user), result);
});
app.post('/api/admin/users/:id/resume', hostOwnerOnly, async (req, res) => {
  const user = state.users[req.params.id];
  if (!user) return res.status(404).json({ message: 'المستخدم غير موجود' });
  if (isProtectedSalem(user)) return res.status(403).json({ message: 'حساب سالم محمي ولا يمكن تعديله' });
  user.data.suspendedAt = null;
  user.data.suspendReason = '';
  user.updatedAt = iso();
  const result = await commit({ type: 'userUpsert', user });
  response(res, publicUser(user), result);
});
app.post('/api/users', allow('editUsers'), async (req, res) => {
  await sync();
  const { name, username, password, role = 'viewer', phone = '', email = '', isTrial = false, trialExpiresAt = null, trialDuration = null } = req.body;
  const normalizedUsername = String(username || '').trim().toLowerCase();
  if (role === 'admin') return res.status(403).json({ message: 'دور admin محجوز لحساب سالم' });
  if (!String(name || '').trim() || !/^[a-z0-9_]{3,}$/i.test(normalizedUsername) || String(password || '').length < 4 || !validRoles.has(role)) return res.status(422).json({ message: 'بيانات المستخدم غير صالحة' });
  if (Object.values(state.users).some(x => x.username === normalizedUsername)) return res.status(409).json({ message: 'اسم المستخدم موجود' });
  const user = userRow({ id: uid(), name: String(name).trim(), username: normalizedUsername, passwordHash: await bcrypt.hash(String(password), 12), role, phone, email, isTrial, trialExpiresAt, trialDuration });
  state.users[user.id] = user;
  const result = await commit({ type: 'userUpsert', user });
  response(res, publicUser(user), result, 201);
});
app.put('/api/users/:id', allow('editUsers'), async (req, res) => {
  const user = state.users[req.params.id];
  if (!user) return res.status(404).json({ message: 'غير موجود' });
  if (isProtectedSalem(user)) return res.status(403).json({ message: 'حساب سالم محمي ولا يمكن تعديله' });
  const body = req.body;
  const normalizedUsername = body.username === undefined ? user.username : String(body.username).trim().toLowerCase();
  if (body.role === 'admin') return res.status(403).json({ message: 'دور admin محجوز لحساب سالم' });
  if (!/^[a-z0-9_]{3,}$/i.test(normalizedUsername) || (body.role !== undefined && !validRoles.has(body.role)) || (body.password && String(body.password).length < 4)) return res.status(422).json({ message: 'بيانات المستخدم غير صالحة' });
  if (normalizedUsername !== user.username && Object.values(state.users).some(x => x.id !== user.id && x.username === normalizedUsername)) return res.status(409).json({ message: 'اسم المستخدم موجود' });
  user.username = normalizedUsername;
  user.data = { ...user.data, ...Object.fromEntries(['name','role','phone','email','isTrial','trialExpiresAt','trialDuration'].filter(x => body[x] !== undefined).map(x => [x, body[x]])) };
  if (body.password) { user.passwordHash = await bcrypt.hash(String(body.password), 12); user.tokenVersion++; }
  user.updatedAt = iso();
  const result = await commit({ type: 'userUpsert', user });
  response(res, publicUser(user), result);
});
app.put('/api/users/:id/permissions', allow('editUsers'), async (req, res) => { const user = state.users[req.params.id]; if (!user) return res.status(404).json({ message: 'غير موجود' }); if (isProtectedSalem(user)) return res.status(403).json({ message: 'لا يمكن تغيير صلاحيات حساب سالم' }); user.data.permsOverride = req.body.permsOverride || {}; user.updatedAt = iso(); const result = await commit({ type: 'userUpsert', user }); response(res, publicUser(user), result); });
app.delete('/api/users/:id', allow('editUsers'), async (req, res) => { const user = state.users[req.params.id]; if (isProtectedSalem(user)) return res.status(403).json({ message: 'حساب سالم محمي ولا يمكن حذفه' }); if (user?.data?.role === 'owner' && req.user.data?.role !== 'admin') return res.status(403).json({ message: 'حذف حسابات المالكين متاح لحساب admin فقط' }); if (req.params.id === req.user.id) return res.status(400).json({ message: 'لا يمكن حذف حسابك' }); delete state.users[req.params.id]; const removedIds = [...new Set([...(localRecord('settings', 'deletedUsers')?.ids || []), req.params.id])]; const removedUsers = { id: 'deletedUsers', ids: removedIds, createdAt: iso(), updatedAt: iso() }; state.records.settings.deletedUsers = removedUsers; queue({ type: 'recordUpsert', entity: 'settings', record: removedUsers }); const result = await commit({ type: 'userDelete', id: req.params.id }); if (result.synced) return res.status(204).end(); return res.status(202).json({ syncStatus: 'pending' }); });
app.post('/api/logout-all', allow('ownerWithdraw'), async (req, res) => { for (const user of Object.values(state.users)) if (user.id !== req.user.id) { user.tokenVersion++; user.updatedAt = iso(); queue({ type: 'userUpsert', user }); } const old = localRecord('settings', 'global') || defaultSettings(); const record = { ...old, sessionsRevokedAt: Date.now(), updatedAt: iso() }; state.records.settings.global = record; queue({ type: 'recordUpsert', entity: 'settings', record }); await persist(); const synced = await sync(); res.json({ message: 'تم إنهاء جميع الجلسات', syncStatus: synced ? 'synced' : 'pending' }); });
app.use((error, _, res, __) => { console.error(error); if (error.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ message: 'حجم الملف يتجاوز 100 ميجابايت' }); if (res.headersSent) return res.end(); const status = error.status >= 400 && error.status < 500 ? error.status : 500; res.status(status).json({ message: status === 413 ? 'البيانات المرسلة كبيرة جدًا' : status < 500 ? 'الطلب غير صالح' : 'حدث خطأ في الخادم، ولم يُحفظ التغيير. أعد المحاولة.' }); });
const listenPort = process.env.PORT === '0' ? 0 : (process.env.PORT || 3000);
const listenHost = process.env.HOST || undefined;
export const localApiServer = app.listen(listenPort, listenHost, () => console.log(`Royal Dam API (${online ? 'online' : 'offline'}) listening on ${listenHost || 'localhost'}:${localApiServer.address().port}`));
localApiServer.requestTimeout = 0;
localApiServer.timeout = 0;
setInterval(() => sync().catch(error => console.error('sync failed', error)), 15_000).unref();
