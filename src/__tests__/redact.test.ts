import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { redactSecrets } from '../pipeline/redact.js';

describe('secret redaction', () => {
  it('redacts Stripe, GitHub, AWS, Bearer, and inline secrets while preserving code', () => {
    const fakeStripeKey = ['sk', 'live', '51AbCdEfGhIjKlMnOpQrStUv'].join('_');
    const fakeWebhook = ['whsec', '1234567890abcdef12345678'].join('_');
    const fakeGh = ['ghp', '1234567890abcdef1234567890abcdef'].join('_');
    const fakeAws = ['AKIA', 'IOSFODNN7EXAMPLE'].join('');

    const raw = [
      `const stripe = new Stripe('${fakeStripeKey}');`,
      `const webhook = '${fakeWebhook}';`,
      `const gh = '${fakeGh}';`,
      `const aws = '${fakeAws}';`,
      `const auth = 'Bearer super_secret_token_value_12345';`,
      `const api_key = 'my_very_secret_key_value';`,
      `const charge = await stripe.charges.create({ amount: 2000, source: tok });`,
    ].join('\n');

    const redacted = redactSecrets(raw);

    assert.ok(!redacted.includes(fakeStripeKey));
    assert.ok(!redacted.includes(fakeWebhook));
    assert.ok(!redacted.includes(fakeGh));
    assert.ok(!redacted.includes(fakeAws));
    assert.ok(!redacted.includes('super_secret_token_value_12345'));
    assert.ok(!redacted.includes('my_very_secret_key_value'));

    assert.match(redacted, /\[REDACTED:STRIPE_KEY\]/);
    assert.match(redacted, /\[REDACTED:STRIPE_WEBHOOK_SECRET\]/);
    assert.match(redacted, /\[REDACTED:GITHUB_TOKEN\]/);
    assert.match(redacted, /\[REDACTED:AWS_ACCESS_KEY\]/);
    assert.match(redacted, /\[REDACTED:BEARER_TOKEN\]/);
    assert.match(redacted, /\[REDACTED:ASSIGNED_SECRET\]/);
    assert.ok(redacted.includes('stripe.charges.create({ amount: 2000, source: tok })'));
  });
});
