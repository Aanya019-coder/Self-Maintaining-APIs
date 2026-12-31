import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { detectStripeVersion, filterChangesForRepo, isValidStripeApiVersion } from '../pipeline/version.js';
import { buildPrBody } from '../pipeline/notifier.js';
import type { BreakingChange } from '../types.js';

describe('Stripe SDK & API version detection', () => {
  const sampleChanges: BreakingChange[] = [
    {
      type: 'field-renamed',
      path: '/v1/charges',
      method: 'POST',
      field: 'source',
      oldValue: 'source',
      newValue: 'payment_method',
      description: 'source renamed to payment_method',
      specVersion: '2024-04-10',
    },
  ];

  it('skips all changes when repo does not use Stripe', () => {
    const tempRepo = mkdtempSync(join(tmpdir(), 'patchpilot-nostripe-'));
    try {
      writeFileSync(join(tempRepo, 'package.json'), JSON.stringify({ name: 'plain-app', dependencies: { express: '^4.0.0' } }));
      const info = detectStripeVersion(tempRepo);
      assert.equal(info.usesStripe, false);

      const filtered = filterChangesForRepo(sampleChanges, info);
      assert.equal(filtered.applicableChanges.length, 0);
      assert.equal(filtered.skippedChanges.length, 1);
      assert.equal(filtered.versionUnknown, false);
    } finally {
      rmSync(tempRepo, { recursive: true, force: true });
    }
  });

  it('detects pinned API version and skips newer breaking changes', () => {
    const tempRepo = mkdtempSync(join(tmpdir(), 'patchpilot-pinned-old-'));
    try {
      mkdirSync(join(tempRepo, 'src'));
      writeFileSync(join(tempRepo, 'package.json'), JSON.stringify({ name: 'app', dependencies: { stripe: '^14.0.0' } }));
      writeFileSync(
        join(tempRepo, 'src/index.js'),
        `import Stripe from 'stripe';\nconst stripe = new Stripe(key, { apiVersion: '2022-11-15' });\n`
      );

      const info = detectStripeVersion(tempRepo);
      assert.equal(info.usesStripe, true);
      assert.equal(info.sdkLanguage, 'node');
      assert.equal(info.pinnedApiVersion, '2022-11-15');

      const filtered = filterChangesForRepo(sampleChanges, info);
      assert.equal(filtered.applicableChanges.length, 0);
      assert.equal(filtered.skippedChanges.length, 1);
      assert.equal(filtered.versionUnknown, false);
    } finally {
      rmSync(tempRepo, { recursive: true, force: true });
    }
  });

  it('keeps breaking changes when pinned API version is >= change specVersion', () => {
    const tempRepo = mkdtempSync(join(tmpdir(), 'patchpilot-pinned-new-'));
    try {
      mkdirSync(join(tempRepo, 'src'));
      writeFileSync(join(tempRepo, 'package.json'), JSON.stringify({ name: 'app', dependencies: { stripe: '^17.0.0' } }));
      writeFileSync(
        join(tempRepo, 'src/index.js'),
        `const stripe = new Stripe(key, { apiVersion: '2024-06-20' });\n`
      );

      const info = detectStripeVersion(tempRepo);
      assert.equal(info.pinnedApiVersion, '2024-06-20');

      const filtered = filterChangesForRepo(sampleChanges, info);
      assert.equal(filtered.applicableChanges.length, 1);
      assert.equal(filtered.skippedChanges.length, 0);
      assert.equal(filtered.versionUnknown, false);
    } finally {
      rmSync(tempRepo, { recursive: true, force: true });
    }
  });

  it('does not skip changes and flags versionUnknown when pinned version cannot be determined (demo-repo)', () => {
    const info = detectStripeVersion(resolve('demo-repo'));
    assert.equal(info.usesStripe, true);
    assert.equal(info.sdkLanguage, 'node');
    assert.match(info.sdkVersion ?? '', /^17\./);
    assert.equal(info.pinnedApiVersion, null);

    const filtered = filterChangesForRepo(sampleChanges, info);
    assert.equal(filtered.applicableChanges.length, 1);
    assert.equal(filtered.skippedChanges.length, 0);
    assert.equal(filtered.versionUnknown, true);

    const prBody = buildPrBody(sampleChanges, [], undefined, {
      stripeVersionInfo: info,
      versionUnknown: true,
    });
    assert.match(prBody, /Stripe API version: Unknown/);
  });

  it('validates stripeVersion format and rejects invalid dates', () => {
    assert.equal(isValidStripeApiVersion('2024-06-20'), true);
    assert.equal(isValidStripeApiVersion('2026-09-30.endive'), true);
    assert.equal(isValidStripeApiVersion('2024-13-01'), false);
    assert.equal(isValidStripeApiVersion('not-a-version'), false);
    assert.throws(
      () => filterChangesForRepo(sampleChanges, { usesStripe: true, sdkLanguage: 'node', sdkVersion: '17.0.0', pinnedApiVersion: null }, 'bad-ver'),
      /Invalid Stripe API version/
    );
  });

  it('uses user-provided stripeVersion when code has no pinned version', () => {
    const info = detectStripeVersion(resolve('demo-repo'));
    const filtered = filterChangesForRepo(sampleChanges, info, '2022-11-15');
    assert.equal(filtered.versionUnknown, false);
    assert.equal(filtered.versionConflict, null);
    assert.equal(filtered.effectiveVersion, '2022-11-15');
    assert.equal(filtered.skippedChanges.length, 1);
  });

  it('flags conflict and skips no changes when detected version differs from user-provided stripeVersion', () => {
    const info = { usesStripe: true, sdkLanguage: 'node' as const, sdkVersion: '17.0.0', pinnedApiVersion: '2022-11-15' };
    const filtered = filterChangesForRepo(sampleChanges, info, '2024-06-20');
    assert.deepEqual(filtered.versionConflict, { detected: '2022-11-15', provided: '2024-06-20' });
    assert.equal(filtered.applicableChanges.length, 1);
    assert.equal(filtered.skippedChanges.length, 0);

    const prBody = buildPrBody(sampleChanges, [], undefined, {
      stripeVersionInfo: info,
      versionConflict: filtered.versionConflict,
    });
    assert.match(prBody, /2022-11-15/);
    assert.match(prBody, /2024-06-20/);
    assert.match(prBody, /No breaking changes were skipped/);
  });
});
