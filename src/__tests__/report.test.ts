import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { runReport, UNINSPECTED_SPEC_AREAS } from '../pipeline/report.js';

describe('read-only report command', () => {
  const demoRepoPath = resolve('demo-repo');
  const oldSpecPath = resolve('fixtures/stripe-spec-old.json');
  const newSpecPath = resolve('fixtures/stripe-spec-new.json');

  it('runs without GitHub App, API_SECRET, QWEN_API_KEY, or Docker when allowAi is false', async () => {
    const saved = {
      GITHUB_APP_ID: process.env.GITHUB_APP_ID,
      GITHUB_APP_PRIVATE_KEY: process.env.GITHUB_APP_PRIVATE_KEY,
      API_SECRET: process.env.API_SECRET,
      QWEN_API_KEY: process.env.QWEN_API_KEY,
      NODE_ENV: process.env.NODE_ENV,
    };

    delete process.env.GITHUB_APP_ID;
    delete process.env.GITHUB_APP_PRIVATE_KEY;
    delete process.env.API_SECRET;
    delete process.env.QWEN_API_KEY;
    process.env.NODE_ENV = 'production';

    try {
      const report = await runReport({
        repoPath: demoRepoPath,
        from: oldSpecPath,
        to: newSpecPath,
        allowAi: false,
      });

      assert.equal(report.usedAi, false);
      assert.equal(report.versionUnknown, true);
      assert.ok(report.affectedFiles.includes('src/customers.js'));
      assert.ok(report.affectedFiles.includes('src/webhooks.js'));
      assert.ok(report.affectedFiles.every((f) => !f.startsWith('tests/')));
      assert.ok(report.manualReviewChanges.length >= 2);
      assert.deepEqual(report.uninspected, UNINSPECTED_SPEC_AREAS);
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it('uses AI refinement only when allowAi=true', async () => {
    let llmCalls = 0;
    const report = await runReport({
      repoPath: demoRepoPath,
      from: oldSpecPath,
      to: newSpecPath,
      allowAi: true,
      llmClient: {
        generateText: async () => {
          llmCalls++;
          return JSON.stringify([
            {
              file: 'src/customers.js',
              startLine: 12,
              endLine: 12,
              confidence: 'high',
              reason: 'Uses account_balance',
            },
          ]);
        },
      },
    });

    assert.equal(llmCalls, 1);
    assert.equal(report.usedAi, true);
    assert.deepEqual(report.affectedFiles, ['src/customers.js']);
  });

  it('scans manual-review-only changes (payment_method_types, camelCase, and Stripe SDK styles) and groups results', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'patchpilot-pmt-'));
    try {
      const repoDir = join(tempDir, 'repo');
      mkdirSync(join(repoDir, 'src'), { recursive: true });
      writeFileSync(
        join(repoDir, 'package.json'),
        JSON.stringify({ name: 'pmt-app', dependencies: { stripe: '^17.0.0' } })
      );
      writeFileSync(
        join(repoDir, 'src/checkout.ts'),
        [
          `import Stripe from 'stripe';`,
          `const stripe = new Stripe(process.env.STRIPE_KEY!);`,
          `export async function startCheckout() {`,
          `  return stripe.checkout.sessions.create({ payment_method_types: ['card'] });`,
          `}`,
          `export async function createIntent(paymentMethodTypes: string[]) {`,
          `  return stripe.paymentIntents.create({ amount: 100, currency: 'usd', payment_method_types: paymentMethodTypes });`,
          `}`,
        ].join('\n')
      );

      const oldSpecPath = join(tempDir, 'old.json');
      const newSpecPath = join(tempDir, 'new.json');
      writeFileSync(
        oldSpecPath,
        JSON.stringify({
          info: { version: '2026-08-26.dahlia' },
          paths: {
            '/v1/checkout/sessions': {
              post: {
                requestBody: {
                  content: {
                    'application/x-www-form-urlencoded': {
                      schema: { properties: { payment_method_types: { type: 'array', description: 'Payment method types' } } },
                    },
                  },
                },
              },
            },
            '/v1/payment_intents': {
              post: {
                requestBody: {
                  content: {
                    'application/x-www-form-urlencoded': {
                      schema: { properties: { payment_method_types: { type: 'array' } } },
                    },
                  },
                },
              },
            },
            '/v1/financial_connections/sessions': {
              post: {
                requestBody: {
                  content: {
                    'application/x-www-form-urlencoded': {
                      schema: { properties: { filters: { type: 'object', properties: { countries: { type: 'array' }, account_subcategories: { type: 'array' } } } } },
                    },
                  },
                },
              },
            },
          },
        })
      );
      writeFileSync(
        newSpecPath,
        JSON.stringify({
          info: { version: '2026-09-30.endive' },
          paths: {
            '/v1/checkout/sessions': {
              post: {
                requestBody: {
                  content: {
                    'application/x-www-form-urlencoded': {
                      schema: { properties: { allowed_payment_method_types: { type: 'array', description: 'Allowed payment method types' } } },
                    },
                  },
                },
              },
            },
            '/v1/payment_intents': {
              post: {
                requestBody: {
                  content: {
                    'application/x-www-form-urlencoded': {
                      schema: { properties: {} },
                    },
                  },
                },
              },
            },
            '/v1/financial_connections/sessions': {
              post: {
                requestBody: {
                  content: {
                    'application/x-www-form-urlencoded': {
                      schema: { properties: { filters: { type: 'object', properties: { account_subcategories: { type: 'array' } } } } },
                    },
                  },
                },
              },
            },
          },
        })
      );

      const report = await runReport({
        repoPath: repoDir,
        from: oldSpecPath,
        to: newSpecPath,
        allowAi: false,
      });

      assert.equal(report.autoFixableChanges.length, 0);
      assert.equal(report.manualReviewChanges.length, 3);
      assert.equal(report.searchedFilesCount, 1);
      assert.equal(report.searchedChangesCount, 3);

      const checkoutMatch = report.foundInCode.find((f) => f.change.path === '/v1/checkout/sessions');
      const piMatch = report.foundInCode.find((f) => f.change.path === '/v1/payment_intents');
      assert.ok(checkoutMatch);
      assert.deepEqual(checkoutMatch.locations.map((l) => l.startLine), [4]);
      assert.ok(piMatch);
      assert.deepEqual(piMatch.locations.map((l) => l.startLine), [7]);

      assert.equal(report.possibleMatches.length, 1);
      assert.equal(report.possibleMatches[0].startLine, 6);

      assert.equal(report.noMatchFound.length, 1);
      assert.equal(report.noMatchFound[0].field, 'filters.countries');
      assert.equal(report.couldNotBeSearched.length, 0);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('ignores comments and matches Invoice.date only on invoice objects (not customer.date), listing ambiguous objects once in possibleMatches', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'patchpilot-schema-obj-'));
    try {
      const repoDir = join(tempDir, 'repo');
      mkdirSync(join(repoDir, 'src'), { recursive: true });
      writeFileSync(
        join(repoDir, 'package.json'),
        JSON.stringify({ name: 'schema-obj-app', dependencies: { stripe: '^17.0.0' } })
      );
      writeFileSync(
        join(repoDir, 'src/billing.ts'),
        [
          `// invoice.date was renamed to created`,
          `/**`,
          ` * Reads invoice.date for display`,
          ` */`,
          `export function readDates(customer: any, invoice: any, data: any) {`,
          `  const custDate = customer.date; // unrelated customer.date`,
          `  const invDate = invoice.date;`,
          `  const unknownDate = data.date;`,
          `  return { custDate, invDate, unknownDate };`,
          `}`,
        ].join('\n')
      );

      const oldSpec = join(tempDir, 'old.json');
      const newSpec = join(tempDir, 'new.json');
      writeFileSync(
        oldSpec,
        JSON.stringify({
          info: { version: '2022-11-15' },
          components: {
            schemas: {
              Invoice: {
                properties: {
                  date: { type: 'integer', description: 'Invoice date timestamp' },
                },
              },
            },
          },
        })
      );
      writeFileSync(
        newSpec,
        JSON.stringify({
          info: { version: '2024-04-10' },
          components: {
            schemas: {
              Invoice: {
                properties: {
                  created: { type: 'integer', description: 'Created timestamp (replaced date)' },
                },
              },
            },
          },
        })
      );

      const report = await runReport({
        repoPath: repoDir,
        from: oldSpec,
        to: newSpec,
        allowAi: false,
      });

      assert.equal(report.foundInCode.length, 1);
      assert.deepEqual(
        report.foundInCode[0].locations.map((l) => l.startLine),
        [7]
      );

      assert.deepEqual(
        report.possibleMatches.map((l) => l.startLine),
        [8]
      );
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('confirms injected client = stripe calls in demo-repo (customers.js:12 and payments.js:10) and rejects unrelated client.customers.create', async () => {
    const demoReport = await runReport({
      repoPath: demoRepoPath,
      from: oldSpecPath,
      to: newSpecPath,
      allowAi: false,
    });

    const customersEndpointMatch = demoReport.foundInCode.find(
      (f) => f.change.path === '/v1/customers' && f.change.method === 'POST' && f.change.field === 'account_balance'
    );
    assert.ok(customersEndpointMatch, 'Expected POST /v1/customers account_balance match');
    assert.ok(
      customersEndpointMatch.locations.some((l) => l.file === 'src/customers.js' && l.startLine === 12),
      'Expected customers.js:12 to be confirmed for POST /v1/customers'
    );

    const chargesDeprecationMatch = demoReport.foundInCode.find(
      (f) => f.change.path === '/v1/charges' && f.change.method === 'POST' && f.change.type === 'endpoint-removed'
    );
    assert.ok(chargesDeprecationMatch, 'Expected POST /v1/charges deprecation match');
    assert.deepEqual(
      chargesDeprecationMatch.locations.map((l) => ({ file: l.file, line: l.startLine })),
      [{ file: 'src/payments.js', line: 10 }],
      'Expected POST /v1/charges deprecation to list each call once, at its first line (payments.js:10)'
    );

    // Now test an unrelated `client.customers.create` where `client` does NOT come from Stripe
    const tempDir = mkdtempSync(join(tmpdir(), 'patchpilot-unrelated-client-'));
    try {
      const repoDir = join(tempDir, 'repo');
      mkdirSync(join(repoDir, 'src'), { recursive: true });
      writeFileSync(
        join(repoDir, 'package.json'),
        JSON.stringify({ name: 'unrelated-client-app', dependencies: { stripe: '^17.0.0' } })
      );
      writeFileSync(
        join(repoDir, 'src/other.js'),
        [
          `import Stripe from 'stripe';`,
          `const stripe = new Stripe(process.env.STRIPE_KEY);`,
          `export function unrelated(client) {`,
          `  return client.customers.create({ account_balance: 100 });`,
          `}`,
          `export function real(client = stripe) {`,
          `  return client.customers.create({ account_balance: 200 });`,
          `}`,
        ].join('\n')
      );

      const report = await runReport({
        repoPath: repoDir,
        from: oldSpecPath,
        to: newSpecPath,
        allowAi: false,
      });

      const postCustomers = report.foundInCode.find(
        (f) => f.change.path === '/v1/customers' && f.change.method === 'POST' && f.change.field === 'account_balance'
      );
      assert.ok(postCustomers);
      assert.deepEqual(
        postCustomers.locations.map((l) => l.startLine),
        [7]
      );
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
