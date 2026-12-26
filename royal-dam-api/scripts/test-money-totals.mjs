import fs from 'node:fs';
import assert from 'node:assert/strict';

const html = fs.readFileSync(new URL('../../royal-dam-erp-updated.html', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const grab = name => html.match(new RegExp(`^function ${name}\\(.*(\\{.*\\}$|\\{\\n[\\s\\S]*?\\n\\})`, 'm'))[0];
const state = {
  workers: [{ id: 'w1', pay: 100, units: 5, totalPaid: 300 }, { id: 'w2', pay: 100, units: 5, totalPaid: 0 }],
  purchases: [{ id: 'p1', total: 900, paid: 0 }, { id: 'p2', total: 500, paid: 500 }],
  materials: [{ id: 'm1', qty: 1, price: 70, total: 0, catalogOnly: true }],
  treasury: [
    { id: 't1', type: 'out', amount: 200, sourceId: 'w1' },
    { id: 't2', type: 'out', amount: 500, purchaseId: 'p2' },
  ],
};
const names = ['computeWorkerDue', 'paidOutsideTreasury', 'computeMaterialTotal', 'getUnifiedTransactions'];
const ledger = new Function('state', 'toNumber', 'money', 'fmtNum', 'nowISO',
  names.map(grab).join('\n') + '\nreturn getUnifiedTransactions();'
)(state, v => Number(v) || 0, String, String, () => '2026-01-01');

// 300 paid wages + 500 paid invoice; unpaid invoice, unpaid worker and catalog item add nothing.
assert.equal(ledger.reduce((s, t) => s + t.amount, 0), 800);
console.log('money totals OK');

const toApi = new Function(grab('serverAddressToApi') + '\nreturn serverAddressToApi;')();
assert.equal(toApi(' 192.168.1.20:3210/ '), 'http://192.168.1.20:3210/api');
assert.equal(toApi('https://x.example.com/api'), 'https://x.example.com/api');
assert.equal(toApi(''), '');
assert.equal(toApi('http://'), null);
console.log('server address OK');
