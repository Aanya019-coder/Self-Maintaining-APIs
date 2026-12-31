import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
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
});
