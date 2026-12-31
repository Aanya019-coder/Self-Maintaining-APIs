import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { config } from '../config.js';

describe('config', () => {
  it('loads valid default configurations', () => {
    assert.ok(config.port > 0);
    assert.ok(config.testTimeoutMs > 0);
    assert.ok(typeof config.fixturesDir === 'string');
    assert.ok(typeof config.dataDir === 'string');
    assert.ok(typeof config.stripeSpecUrl === 'string');
  });

  it('provides configured or placeholder values for external services', () => {
    assert.ok(typeof config.qwenApiKey === 'string');
    assert.ok(typeof config.qwenBaseUrl === 'string');
    assert.ok(typeof config.qwenModel === 'string');
    assert.ok(typeof config.githubAppId === 'string');
    assert.ok(typeof config.githubAppPrivateKey === 'string');
    assert.ok(typeof config.apiSecret === 'string');
  });
});
