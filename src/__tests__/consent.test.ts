import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { matchAffectedCode } from '../pipeline/matcher.js';
import { generateFixes } from '../pipeline/fixer.js';
import type { BreakingChange, AffectedLocation } from '../types.js';

describe('AI consent & secret redaction in matcher/fixer', () => {
  const changes: BreakingChange[] = [
    {
      type: 'field-renamed',
      path: '/v1/charges',
      method: 'POST',
      field: 'source',
      oldValue: 'source',
      newValue: 'payment_method',
      description: 'source renamed to payment_method',
    },
  ];

  it('fails closed in matcher when allowAi is false', async () => {
    await assert.rejects(
      () => matchAffectedCode(process.cwd(), changes, { allowAi: false }),
      /AI consent required/
    );
  });

  it('fails closed in fixer when allowAi is false', async () => {
    const locs: AffectedLocation[] = [
      { file: 'src/payments.js', startLine: 1, endLine: 1, codeSnippet: 'source', confidence: 'high', reason: 'test' },
    ];
    await assert.rejects(
      () => generateFixes(process.cwd(), changes, locs, { allowAi: false }),
      /AI consent required/
    );
  });

  it('redacts secrets before sending code to the LLM in matcher and fixer', async () => {
    const tempRepo = mkdtempSync(join(tmpdir(), 'patchpilot-redact-'));
    try {
      mkdirSync(join(tempRepo, 'src'));
      const fakeStripeKey = ['sk', 'live', '51SecretKeyValue1234567890'].join('_');
      writeFileSync(
        join(tempRepo, 'src/pay.js'),
        `const stripe = new Stripe('${fakeStripeKey}');\nawait stripe.charges.create({ source: 'tok_123' });\n`
      );

      const sentPrompts: string[] = [];
      const mockLlm = {
        generateText: async (prompt: string) => {
          sentPrompts.push(prompt);
          if (sentPrompts.length === 1) {
            return JSON.stringify([
              {
                file: 'src/pay.js',
                startLine: 2,
                endLine: 2,
                codeSnippet: `await stripe.charges.create({ source: 'tok_123' });`,
                confidence: 'high',
                reason: 'uses source',
              },
            ]);
          }
          return JSON.stringify({
            file: 'src/pay.js',
            newContent: `await stripe.charges.create({ payment_method: 'tok_123' });`,
            explanation: 'Renamed source to payment_method',
          });
        },
      };

      const locs = await matchAffectedCode(tempRepo, changes, { allowAi: true, llmClient: mockLlm });
      assert.equal(locs.length, 1);

      const patches = await generateFixes(tempRepo, changes, locs, { allowAi: true, llmClient: mockLlm });
      assert.equal(patches.length, 1);

      assert.equal(sentPrompts.length, 2);
      for (const prompt of sentPrompts) {
        assert.ok(!prompt.includes(fakeStripeKey));
      }
      assert.match(sentPrompts[1], /\[REDACTED:STRIPE_KEY\]/);
    } finally {
      rmSync(tempRepo, { recursive: true, force: true });
    }
  });
});
