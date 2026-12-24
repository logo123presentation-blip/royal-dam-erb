import 'dotenv/config';
import mysql from 'mysql2/promise';
import bcrypt from 'bcryptjs';
import crypto from 'node:crypto';

function databaseConfig() {
  const connectionString = process.env.DATABASE_URL || process.env.MYSQL_URL;
  if (connectionString) {
    const url = new URL(connectionString);
    if (url.protocol !== 'mysql:') throw Error('DATABASE_URL must use mysql://');
    return { host: url.hostname, port: Number(url.port || 3306), database: decodeURIComponent(url.pathname.replace(/^\//, '')), user: decodeURIComponent(url.username), password: decodeURIComponent(url.password), charset: 'utf8mb4', ...(url.searchParams.get('ssl') === 'true' || process.env.DB_SSL === 'true' ? { ssl: { rejectUnauthorized: process.env.DB_SSL_REJECT_UNAUTHORIZED !== 'false' } } : {}) };
  }
  for (const key of ['DB_HOST', 'DB_NAME', 'DB_USER', 'DB_PASSWORD']) if (!process.env[key]) throw Error(`${key} is required`);
  return { host: process.env.DB_HOST, port: Number(process.env.DB_PORT || 3306), database: process.env.DB_NAME, user: process.env.DB_USER, password: process.env.DB_PASSWORD, charset: 'utf8mb4', ...(process.env.DB_SSL === 'true' ? { ssl: { rejectUnauthorized: process.env.DB_SSL_REJECT_UNAUTHORIZED !== 'false' } } : {}) };
}

const password = String(process.env.INITIAL_ADMIN_PASSWORD || '');
if (password.length < 12) throw Error('INITIAL_ADMIN_PASSWORD must be at least 12 characters');

const db = await mysql.createConnection(databaseConfig());
await db.query("SET NAMES 'utf8mb4'");
await db.query('CREATE TABLE IF NOT EXISTS erp_users (id VARCHAR(64) PRIMARY KEY, username VARCHAR(80) NOT NULL UNIQUE, password_hash VARCHAR(255) NOT NULL, data LONGTEXT NOT NULL, token_version INT NOT NULL DEFAULT 0, created_at DATETIME NOT NULL, updated_at DATETIME NOT NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci');
await db.query('CREATE TABLE IF NOT EXISTS erp_records (entity VARCHAR(32) NOT NULL, id VARCHAR(64) NOT NULL, data LONGTEXT NOT NULL, created_at DATETIME NOT NULL, updated_at DATETIME NOT NULL, PRIMARY KEY(entity,id)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci');

const now = new Date();
const users = [['مالك الشركة', 'owner', 'owner'], ['المحاسب الرئيسي', 'accountant', 'accountant'], ['مدير المشاريع', 'manager', 'manager'], ['مستخدم تجريبي (مشاهدة فقط)', 'viewer', 'viewer']];
for (const [name, username, role] of users) {
  const [rows] = await db.query('SELECT id FROM erp_users WHERE username=? LIMIT 1', [username]);
  if (rows.length) continue;
  const id = crypto.randomUUID();
  const data = JSON.stringify({ name, role, phone: '', email: '', permsOverride: {}, prefs: { theme: 'dark', lang: 'ar' }, mustChangePassword: true, isTrial: false, trialExpiresAt: null, trialDuration: null });
  await db.query('INSERT INTO erp_users VALUES(?,?,?,?,?,?,?)', [id, username, await bcrypt.hash(password, 12), data, 0, now, now]);
}
console.log('Seed complete. Initial accounts must change their password on first login.');
await db.end();
