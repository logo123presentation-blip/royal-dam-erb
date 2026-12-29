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
const names = ['computeWorkerDue', 'loggedFor', 'paidOutsideTreasury', 'computeMaterialTotal', 'newestFirst', 'getUnifiedTransactions', 'projectCost'];
const page = new Function('state', 'toNumber', 'money', 'fmtNum', 'nowISO',
  'let loggedPayments = null;\n' + names.map(grab).join('\n') + '\nreturn { getUnifiedTransactions, projectCost };'
)(state, v => Number(v) || 0, String, String, () => '2026-01-01');

const ledger = page.getUnifiedTransactions();

// 300 paid wages + 500 paid invoice; unpaid invoice, unpaid worker and catalog item add nothing.
assert.equal(ledger.reduce((s, t) => s + t.amount, 0), 800);
assert.ok(ledger.every(t => t.amount > 0), 'nothing paid means no money movement');
// A project costs what was paid for it, with no payment counted twice.
Object.assign(state.workers[0], { projectId: 'x' }); Object.assign(state.purchases[1], { projectId: 'x' }); state.treasury.forEach(t => { t.projectId = 'x'; });
assert.equal(page.projectCost('x'), 800);
console.log('money totals OK');

// Salaries are filed by the worker's trade, never as sewage work (صرف صحي).
const groups = html.match(/const DEFAULT_STRUCTURAL_COMPONENTS = \[[\s\S]*?\n\];/)[0];
const classify = new Function(`${groups}\nconst getStructuralComponents = () => DEFAULT_STRUCTURAL_COMPONENTS;\n${grab('classifyStructuralComponent')}\nreturn classifyStructuralComponent;`)();
assert.match(classify('صرف راتب علي'), /عامة/);
assert.match(classify('تمديد صرف صحي'), /الصحية/);
assert.match(classify('بنّاء'), /الجدران/);
assert.match(classify('حديد تسليح 12 مم'), /الخرسانات/);
console.log('cost groups OK');

const toApi = new Function(grab('serverAddressToApi') + '\nreturn serverAddressToApi;')();
assert.equal(toApi(' 192.168.1.20:3210/ '), 'http://192.168.1.20:3210/api');
assert.equal(toApi('https://x.example.com/api'), 'https://x.example.com/api');
assert.equal(toApi(''), '');
assert.equal(toApi('http://'), null);
console.log('server address OK');
