import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildPrBody } from '../pipeline/notifier.js';
import type { BreakingChange, FilePatch, VerificationResult } from '../types.js';

describe('notifier PR formatting', () => {
  const changes: BreakingChange[] = [
    {
      type: 'field-renamed',
      path: '/v1/charges',
      method: 'POST',
      field: 'source',
      oldValue: 'source',
      newValue: 'payment_method',
      description: 'Parameter "source" was renamed to "payment_method"',
    },
  ];

  const sourcePatch: FilePatch = {
    file: 'src/payments.js',
    diff: '- source: token\n+ payment_method: token',
    newContent: '',
    explanation: 'Updated charge creation to use payment_method.',
    isTest: false,
  };

  const testPatch: FilePatch = {
    file: 'tests/payments.test.js',
    diff: '- assert.ok(res.source)\n+ assert.ok(res.payment_method)',
    newContent: '',
    explanation: 'Updated test assertion for payment_method.',
    isTest: true,
  };

  it('formats normal verified PR without NOT VERIFIED warning', () => {
    const verification: VerificationResult = {
      passed: true,
      status: 'verified',
      originalTestsPassed: true,
      originalOutput: 'ok',
      updatedTestsPassed: null,
      updatedOutput: null,
      output: 'ok',
      patches: [sourcePatch],
      sourcePatches: [sourcePatch],
      testPatches: [],
    };

    const body = buildPrBody(changes, [sourcePatch], verification);
    assert.ok(!body.includes('NOT VERIFIED'));
    assert.ok(body.includes('All original tests pass'));
    assert.ok(body.includes('src/payments.js'));
    assert.ok(!body.includes('AI-Edited Tests (Separate)'));
    assert.ok(body.includes('Not inspected'));
  });

  it('formats unverified draft PR with failure output and AI-edited tests separated', () => {
    const verification: VerificationResult = {
      passed: true,
      status: 'unverified-draft',
      originalTestsPassed: false,
      originalOutput: 'AssertionError: expected source to exist',
      updatedTestsPassed: true,
      updatedOutput: 'ok',
      output: 'failed then passed',
      patches: [sourcePatch, testPatch],
      sourcePatches: [sourcePatch],
      testPatches: [testPatch],
      lineCoverage: [
        { file: 'src/payments.js', line: 10, kind: 'changed', text: 'payment_method: token', status: 'executed only by AI-updated tests (passed)' },
      ],
    };

    const body = buildPrBody(changes, [sourcePatch, testPatch], verification);
    assert.ok(body.includes('NOT VERIFIED'));
    assert.ok(body.includes('Original Test Failure Output'));
    assert.ok(body.includes('AssertionError: expected source to exist'));
    assert.ok(body.includes('AI-Edited Tests (Separate)'));
    assert.ok(body.includes('tests/payments.test.js (AI-edited test)'));
    assert.ok(body.includes('Changed-Line Test Coverage'));
    assert.ok(body.includes('executed only by AI-updated tests (passed)'));
    assert.ok(body.includes('Running a line in tests does not prove it is correct'));
  });
});
