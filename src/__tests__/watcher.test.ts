import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { diffSpecs, watchForChanges } from '../pipeline/watcher.js';

describe('watcher pipeline stage', () => {
  it('detects and classifies breaking changes from spec fixtures', async () => {
    const result = await watchForChanges(true);

    assert.ok(result.isNew !== undefined);
    assert.ok(typeof result.specVersion === 'string');

    // If already ran or freshly run, result.breakingChanges contains classified changes
    if (result.isNew) {
      assert.ok(result.breakingChanges.length > 0);
      const fields = result.breakingChanges.map(c => c.field);
      assert.ok(fields.includes('account_balance') || fields.includes('date'));
    }
  });

  it('preserves distinct endpoints and methods when deduplicating changes', () => {
    const oldSpec = {
      paths: {
        '/v1/payment_intents': {
          post: { requestBody: { content: { 'application/json': { schema: { properties: { payment_method_types: { type: 'array' } } } } } } },
        },
        '/v1/setup_intents': {
          post: { requestBody: { content: { 'application/json': { schema: { properties: { payment_method_types: { type: 'array' } } } } } } },
        },
      },
    };
    const newSpec = {
      paths: {
        '/v1/payment_intents': {
          post: { requestBody: { content: { 'application/json': { schema: { properties: {} } } } } },
        },
        '/v1/setup_intents': {
          post: { requestBody: { content: { 'application/json': { schema: { properties: {} } } } } },
        },
      },
    };

    const changes = diffSpecs(oldSpec, newSpec);
    assert.equal(changes.length, 2);
    assert.deepEqual(changes.map(c => c.path).sort(), ['/v1/payment_intents', '/v1/setup_intents']);
  });

  it('handles anyOf, oneOf, allOf, $ref, and nested properties without reporting undefined', () => {
    const oldSpec = {
      components: {
        schemas: {
          Base: {
            type: 'object',
            properties: {
              nested: {
                type: 'object',
                properties: {
                  keep: { type: 'string' },
                  legacy_nested: { type: 'string' },
                },
              },
            },
          },
          Mandate: { type: 'object', properties: { id: { type: 'string' } } },
          Card: {
            allOf: [{ $ref: '#/components/schemas/Base' }],
            properties: {
              mandate: { type: 'string' },
              choice: { oneOf: [{ type: 'string' }, { type: 'integer' }] },
              mystery: {},
            },
          },
        },
      },
    };
    const newSpec = {
      components: {
        schemas: {
          Base: {
            type: 'object',
            properties: {
              nested: {
                type: 'object',
                properties: {
                  keep: { type: 'string' },
                },
              },
            },
          },
          Mandate: { type: 'object', properties: { id: { type: 'string' } } },
          Card: {
            allOf: [{ $ref: '#/components/schemas/Base' }],
            properties: {
              mandate: { anyOf: [{ type: 'string' }, { $ref: '#/components/schemas/Mandate' }] },
              choice: { oneOf: [{ type: 'string' }, { type: 'boolean' }] },
              mystery: { type: 'string' },
            },
          },
        },
      },
    };

    const changes = diffSpecs(oldSpec, newSpec);
    for (const c of changes) {
      assert.ok(!c.oldValue.includes('undefined'), `Unexpected undefined in oldValue: ${c.oldValue}`);
      assert.ok(!c.newValue.includes('undefined'), `Unexpected undefined in newValue: ${c.newValue}`);
      assert.equal(c.needsManualReview, true);
    }

    const nestedRemoval = changes.find(c => c.path === '#/components/schemas/Card' && c.field === 'nested.legacy_nested');
    assert.ok(nestedRemoval, 'Expected nested property removal via allOf + $ref');
    assert.equal(nestedRemoval.type, 'field-removed');

    const mandateChange = changes.find(c => c.field === 'mandate');
    assert.ok(mandateChange);
    assert.equal(mandateChange.type, 'type-changed');
    assert.equal(mandateChange.oldValue, 'string');
    assert.equal(mandateChange.newValue, 'anyOf(string, object)');

    const mysteryChange = changes.find(c => c.field === 'mystery');
    assert.ok(mysteryChange);
    assert.equal(mysteryChange.oldValue, 'unknown');
    assert.equal(mysteryChange.newValue, 'string');
  });

  it('marks spec-inferred renames like payment_method_types -> allowed_payment_method_types as needsManualReview', () => {
    const oldSpec = {
      paths: {
        '/v1/checkout/sessions': {
          post: {
            requestBody: {
              content: {
                'application/x-www-form-urlencoded': {
                  schema: {
                    properties: {
                      payment_method_types: { type: 'array', description: 'Payment method types' },
                    },
                  },
                },
              },
            },
          },
        },
      },
    };
    const newSpec = {
      paths: {
        '/v1/checkout/sessions': {
          post: {
            requestBody: {
              content: {
                'application/x-www-form-urlencoded': {
                  schema: {
                    properties: {
                      allowed_payment_method_types: { type: 'array', description: 'Allowed payment method types' },
                    },
                  },
                },
              },
            },
          },
        },
      },
    };

    const changes = diffSpecs(oldSpec, newSpec);
    assert.equal(changes.length, 1);
    assert.equal(changes[0].type, 'field-renamed');
    assert.equal(changes[0].oldValue, 'payment_method_types');
    assert.equal(changes[0].newValue, 'allowed_payment_method_types');
    assert.equal(changes[0].needsManualReview, true);
  });

  it('scopes VERIFIED_DIRECT_RENAMES to exact schema/endpoint (Invoice.date ok, Other.date needsManualReview)', () => {
    const oldSpec = {
      components: {
        schemas: {
          Invoice: {
            properties: {
              date: { type: 'integer', description: 'Invoice date timestamp' },
            },
          },
          Report: {
            properties: {
              date: { type: 'integer', description: 'Report date timestamp' },
            },
          },
        },
      },
    };
    const newSpec = {
      components: {
        schemas: {
          Invoice: {
            properties: {
              created: { type: 'integer', description: 'Created timestamp (replaced date)' },
            },
          },
          Report: {
            properties: {
              created: { type: 'integer', description: 'Created timestamp (replaced date)' },
            },
          },
        },
      },
    };

    const changes = diffSpecs(oldSpec, newSpec);
    const invoiceChange = changes.find(c => c.path === '#/components/schemas/Invoice');
    const reportChange = changes.find(c => c.path === '#/components/schemas/Report');

    assert.ok(invoiceChange);
    assert.equal(invoiceChange.needsManualReview, false);

    assert.ok(reportChange);
    assert.equal(reportChange.needsManualReview, true);
  });
});
