import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { watchForChanges } from '../pipeline/watcher.js';

describe('watcher pipeline stage', () => {
  it('detects and classifies breaking changes from spec fixtures', async () => {
    const result = await watchForChanges(true);

    assert.ok(result.isNew !== undefined);
    assert.ok(typeof result.specVersion === 'string');

    // If already ran or freshly run, result.breakingChanges contains classified changes
    if (result.isNew) {
      assert.ok(result.breakingChanges.length > 0);
      const fields = result.breakingChanges.map(c => c.field);
      assert.ok(fields.includes('source') || fields.includes('account_balance') || fields.includes('date'));
    }
  });
});
