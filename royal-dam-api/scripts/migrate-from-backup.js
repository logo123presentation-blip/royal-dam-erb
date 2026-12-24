import 'dotenv/config';
import fs from 'node:fs/promises';
import mysql from 'mysql2/promise';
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

const file = process.argv[2];
if (!file) throw Error('Usage: npm run migrate -- path/to/royaldam-backup.json');
const data = JSON.parse(await fs.readFile(file, 'utf8'));
if (!Array.isArray(data.projects)) throw Error('Not a Royal Dam backup');

const db = await mysql.createConnection(databaseConfig());
await db.query("SET NAMES 'utf8mb4'");
await db.query('CREATE TABLE IF NOT EXISTS erp_records (entity VARCHAR(32) NOT NULL, id VARCHAR(64) NOT NULL, data LONGTEXT NOT NULL, created_at DATETIME NOT NULL, updated_at DATETIME NOT NULL, PRIMARY KEY(entity,id)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci');
const keys = ['projects', 'purchases', 'workers', 'treasury', 'materials', 'quantityTakeoffs', 'chatSessions', 'chatMessages'];
for (const entity of keys) {
  for (const source of data[entity] || []) {
    const record = { ...source, id: source.id || source._id || crypto.randomUUID() };
    const createdAt = new Date(record.createdAt || Date.now());
    const updatedAt = new Date(record.updatedAt || createdAt);
    await db.query('INSERT INTO erp_records VALUES(?,?,?,?,?) ON DUPLICATE KEY UPDATE data=VALUES(data),updated_at=VALUES(updated_at)', [entity, record.id, JSON.stringify(record), createdAt, updatedAt]);
  }
}
if (data.settings && typeof data.settings === 'object') {
  const record = { ...data.settings, id: 'global' };
  const createdAt = new Date(record.createdAt || Date.now());
  const updatedAt = new Date(record.updatedAt || createdAt);
  await db.query('INSERT INTO erp_records VALUES(?,?,?,?,?) ON DUPLICATE KEY UPDATE data=VALUES(data),updated_at=VALUES(updated_at)', ['settings', 'global', JSON.stringify(record), createdAt, updatedAt]);
}
console.log('Migration complete. Users are deliberately not migrated because old backups can contain plaintext passwords; run npm run seed.');
await db.end();
