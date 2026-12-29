// Test only: stands in for mysql2 and keeps the two tables in one JSON file, so two servers can share it.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';

registerHooks({ resolve: (name, context, next) => name === 'mysql2/promise' && !context.parentURL?.includes('fake-mysql') ? { url: new URL('./fake-mysql.mjs', import.meta.url).href, shortCircuit: true } : next(name, context) });

const file = process.env.FAKE_MYSQL_FILE;
const read = () => existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { records: {}, users: {} };
async function query(sql, values = []) {
  const data = read();
  if (sql.startsWith('SELECT * FROM erp_records')) return [Object.values(data.records)];
  if (sql.startsWith('SELECT * FROM erp_users')) return [Object.values(data.users)];
  if (sql.startsWith('INSERT INTO erp_records')) {
    const [entity, id, json, created_at, updated_at] = values;
    if (json.includes('REFUSE-ME')) throw Object.assign(new Error('Data too long for column'), { sqlState: '22001' });
    data.records[`${entity}/${id}`] = { entity, id, data: json, created_at, updated_at };
  } else if (sql.startsWith('DELETE FROM erp_records')) delete data.records[values.join('/')];
  else if (sql.startsWith('INSERT INTO erp_users')) { const [id, username, password_hash, json, token_version, created_at, updated_at] = values; data.users[id] = { id, username, password_hash, data: json, token_version, created_at, updated_at }; } else if (sql.startsWith('DELETE FROM erp_users')) delete data.users[values[0]];
  writeFileSync(file, JSON.stringify(data));
  return [[]];
}
export default { createPool: () => ({ query, end: async () => {}, getConnection: async () => ({ query: async () => [[]], release() {} }) }) };
