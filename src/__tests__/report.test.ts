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
            '/v1/tax/registrations': {
              post: {
                requestBody: {
                  content: {
                    'application/x-www-form-urlencoded': {
                      schema: { properties: { unused_param: { type: 'string' } } },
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
            '/v1/tax/registrations': {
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
      assert.equal(report.manualReviewChanges.length, 2);
      assert.equal(report.searchedFilesCount, 1);
      assert.equal(report.searchedChangesCount, 2);

      assert.equal(report.foundInCode.length, 1);
      assert.equal(report.foundInCode[0].change.field, 'payment_method_types');
      const lines = report.foundInCode[0].locations.map((l) => l.startLine);
      assert.ok(lines.includes(4), 'Expected line 4 (stripe.checkout.sessions.create)');
      assert.ok(lines.includes(6), 'Expected line 6 (camelCase paymentMethodTypes)');
      assert.ok(lines.includes(7), 'Expected line 7 (stripe.paymentIntents.create)');

      assert.equal(report.noMatchFound.length, 1);
      assert.equal(report.noMatchFound[0].field, 'unused_param');
      assert.equal(report.couldNotBeSearched.length, 0);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
