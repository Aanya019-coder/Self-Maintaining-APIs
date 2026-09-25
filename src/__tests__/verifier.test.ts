import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { verifyPatches } from '../pipeline/verifier.js';

describe('verifier pipeline stage', () => {
  const demoRepoPath = resolve('demo-repo');

  it('passes cleanly when empty patches are supplied (no regressions)', async () => {
    const result = await verifyPatches(demoRepoPath, []);
    assert.equal(result.passed, true);
    assert.equal(result.patches.length, 0);
  });

  it('runs isolated verification and passes when patches do not break tests', async () => {
    const result = await verifyPatches(demoRepoPath, [
      {
        file: 'src/payments.js',
        explanation: 'Mock valid payment patch',
        newContent: `// verified comment patch\nexport function createCharge() { return { id: 'ch_test123', amount: 2000, status: 'succeeded', source: { id: 'src_test', last4: '4242', brand: 'visa' } }; }\nexport function getChargeDetails() { return { id: 'ch_test456', amount: 5000, last4: '1234', brand: 'mastercard', created: 1700000000 }; }\n`,
        diff: '',
      }
    ]);
    assert.equal(result.passed, true);
  });

  it('fails verification and catches broken code before PR creation', async () => {
    const result = await verifyPatches(demoRepoPath, [
      {
        file: 'src/webhooks.js',
        explanation: 'Deliberate syntax error to test failure gate',
        newContent: 'throw new Error("Syntax error / deliberate break in pipeline");',
        diff: '',
      }
    ]);
    assert.equal(result.passed, false);
    assert.ok(result.output.includes('fail') || result.output.includes('Error') || result.output.includes('deliberate break'));
  });
});
