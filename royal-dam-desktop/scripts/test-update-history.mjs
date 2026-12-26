import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { mergeReleaseHistory } = require('../version-history.cjs');

const history = mergeReleaseHistory(
  [{ version: '6.0.4', name: 'Current release', notes: 'release notes' }, { version: '6.0.3', name: 'Older release' }],
  [{ name: 'v6.0.4' }, { name: 'v6.0.2' }, { name: 'v6.0.1' }]
);

assert.deepEqual(history.map(item => item.version), ['6.0.4', '6.0.3', 'v6.0.2', 'v6.0.1']);
assert.equal(history.find(item => item.version === 'v6.0.2').notes, 'إصدار موسوم في مستودع المصدر.');
assert.equal(history.filter(item => item.version.replace(/^v/i, '') === '6.0.4').length, 1);
console.log('Update history merge test passed');
