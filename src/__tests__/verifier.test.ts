import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { buildChangedLineStatuses, verifyPatches, type CommandRunner } from '../pipeline/verifier.js';

describe('verifier pipeline stage (containerized)', () => {
  const demoRepoPath = resolve('demo-repo');

  it('fails closed when Docker is unavailable', async () => {
    const missingDocker: CommandRunner = async () => ({
      exitCode: 1,
      stdout: '',
      stderr: 'Cannot connect to the Docker daemon',
      timedOut: false,
    });

    const result = await verifyPatches(demoRepoPath, [], { commandRunner: missingDocker });
    assert.equal(result.passed, false);
    assert.match(result.output, /Docker is required/);
  });

  it('installs from lockfile with --ignore-scripts and runs tests with --network=none and resource limits', async () => {
    const calls: { command: string; args: string[] }[] = [];
    const mockRunner: CommandRunner = async (command, args) => {
      calls.push({ command, args });
      return { exitCode: 0, stdout: 'ok', stderr: '', timedOut: false };
    };

    const result = await verifyPatches(demoRepoPath, [], {
      commandRunner: mockRunner,
      cpuLimit: '1',
      memoryLimit: '512m',
    });

    assert.equal(result.passed, true);
    // 1: docker info, 2: install container, 3: test container
    assert.equal(calls.length, 3);

    const installArgs = calls[1].args;
    assert.ok(installArgs.includes('--ignore-scripts'));
    assert.ok(installArgs.includes('ci'));
    assert.ok(!installArgs.includes('--network=none'));

    const testArgs = calls[2].args;
    assert.ok(testArgs.includes('--network=none'));
    assert.ok(testArgs.includes('--cpus=1'));
    assert.ok(testArgs.includes('--memory=512m'));
    assert.ok(testArgs.includes('--cap-drop=ALL'));
    assert.ok(testArgs.includes('--security-opt=no-new-privileges'));
    assert.ok(testArgs.includes('npm') && testArgs.includes('test'));
  });

  it('fails when dependency install fails in container', async () => {
    let step = 0;
    const failingInstall: CommandRunner = async () => {
      step++;
      if (step === 1) return { exitCode: 0, stdout: '27.0.0', stderr: '', timedOut: false };
      return { exitCode: 1, stdout: '', stderr: 'ERR! network error', timedOut: false };
    };

    const result = await verifyPatches(demoRepoPath, [], { commandRunner: failingInstall });
    assert.equal(result.passed, false);
    assert.match(result.output, /Dependency install failed/);
  });

  it('fails when test container times out', async () => {
    let step = 0;
    const timingOutRunner: CommandRunner = async () => {
      step++;
      if (step <= 2) return { exitCode: 0, stdout: 'ok', stderr: '', timedOut: false };
      return { exitCode: 1, stdout: '', stderr: '', timedOut: true };
    };

    const result = await verifyPatches(demoRepoPath, [], {
      commandRunner: timingOutRunner,
      testTimeoutMs: 5000,
    });
    assert.equal(result.passed, false);
    assert.match(result.output, /timed out after 5000ms/);
  });

  it('fails closed when a Node repo has dependencies but no lockfile', async () => {
    const tempRepo = mkdtempSync(join(tmpdir(), 'patchpilot-nolock-'));
    try {
      writeFileSync(
        join(tempRepo, 'package.json'),
        JSON.stringify({
          name: 'no-lock',
          scripts: { test: 'node --test' },
          dependencies: { stripe: '^17.0.0' },
        })
      );

      const okDocker: CommandRunner = async () => ({
        exitCode: 0,
        stdout: '27.0.0',
        stderr: '',
        timedOut: false,
      });

      const result = await verifyPatches(tempRepo, [], { commandRunner: okDocker });
      assert.equal(result.passed, false);
      assert.match(result.output, /No lockfile found/);
    } finally {
      rmSync(tempRepo, { recursive: true, force: true });
    }
  });

  it('fails closed when repo has no test suite', async () => {
    const tempRepo = mkdtempSync(join(tmpdir(), 'patchpilot-notests-'));
    try {
      writeFileSync(join(tempRepo, 'package.json'), JSON.stringify({ name: 'no-tests' }));

      const okDocker: CommandRunner = async () => ({
        exitCode: 0,
        stdout: '27.0.0',
        stderr: '',
        timedOut: false,
      });

      const result = await verifyPatches(tempRepo, [], { commandRunner: okDocker });
      assert.equal(result.passed, false);
      assert.equal(result.status, 'failed');
      assert.match(result.output, /No test script defined/);
    } finally {
      rmSync(tempRepo, { recursive: true, force: true });
    }
  });

  it('returns status=verified when original tests pass on patched source', async () => {
    const mockRunner: CommandRunner = async () => ({
      exitCode: 0,
      stdout: 'all original tests passed',
      stderr: '',
      timedOut: false,
    });

    const result = await verifyPatches(
      demoRepoPath,
      [
        { file: 'src/payments.js', newContent: '// patched', diff: '+patched', explanation: 'fix', isTest: false },
        { file: 'tests/payments.test.js', newContent: '// ai test', diff: '+ai test', explanation: 'test', isTest: true },
      ],
      { commandRunner: mockRunner }
    );

    assert.equal(result.passed, true);
    assert.equal(result.status, 'verified');
    assert.equal(result.originalTestsPassed, true);
    assert.equal(result.updatedTestsPassed, null);
    assert.equal(result.sourcePatches.length, 1);
    assert.equal(result.testPatches.length, 0);
  });

  it('returns status=unverified-draft when original tests fail but AI-edited tests pass', async () => {
    let testRuns = 0;
    const mockRunner: CommandRunner = async (_cmd, args) => {
      const isTestContainer = args.includes('--network=none');
      if (isTestContainer) {
        testRuns++;
        if (testRuns === 1) {
          return { exitCode: 1, stdout: '', stderr: 'original assertion failed', timedOut: false };
        }
        return { exitCode: 0, stdout: 'updated tests passed', stderr: '', timedOut: false };
      }
      return { exitCode: 0, stdout: 'ok', stderr: '', timedOut: false };
    };

    const result = await verifyPatches(
      demoRepoPath,
      [
        { file: 'src/payments.js', newContent: '// patched', diff: '+patched', explanation: 'fix', isTest: false },
        { file: 'tests/payments.test.js', newContent: '// ai test', diff: '+ai test', explanation: 'test', isTest: true },
      ],
      { commandRunner: mockRunner }
    );

    assert.equal(result.passed, true);
    assert.equal(result.status, 'unverified-draft');
    assert.equal(result.originalTestsPassed, false);
    assert.equal(result.updatedTestsPassed, true);
    assert.match(result.originalOutput, /original assertion failed/);
    assert.equal(result.sourcePatches.length, 1);
    assert.equal(result.testPatches.length, 1);
  });

  it('returns status=failed when both original and AI-edited tests fail', async () => {
    const mockRunner: CommandRunner = async (_cmd, args) => {
      if (args.includes('--network=none')) {
        return { exitCode: 1, stdout: '', stderr: 'still failing', timedOut: false };
      }
      return { exitCode: 0, stdout: 'ok', stderr: '', timedOut: false };
    };

    const result = await verifyPatches(
      demoRepoPath,
      [
        { file: 'src/payments.js', newContent: '// patched', diff: '+patched', explanation: 'fix', isTest: false },
        { file: 'tests/payments.test.js', newContent: '// ai test', diff: '+ai test', explanation: 'test', isTest: true },
      ],
      { commandRunner: mockRunner }
    );

    assert.equal(result.passed, false);
    assert.equal(result.status, 'failed');
    assert.equal(result.originalTestsPassed, false);
    assert.equal(result.updatedTestsPassed, false);
  });

  it('regression: never applies an AI patch targeting an original test file during Phase 1 even if isTest=false', async () => {
    let phase1SawPatchedTest = false;
    let testRuns = 0;
    const mockRunner: CommandRunner = async (_cmd, args) => {
      if (args.includes('--network=none')) {
        testRuns++;
        const mountArg = args.find((a) => a.endsWith(':/workspace'));
        if (mountArg && testRuns === 1) {
          const workDir = mountArg.slice(0, -':/workspace'.length);
          const { readFileSync } = await import('node:fs');
          const content = readFileSync(join(workDir, 'tests/webhooks.test.js'), 'utf-8');
          phase1SawPatchedTest = content.includes('AI_FORCED_PASS');
          return { exitCode: 1, stdout: '', stderr: 'original test failed as expected', timedOut: false };
        }
        return { exitCode: 0, stdout: 'AI_FORCED_PASS', stderr: '', timedOut: false };
      }
      return { exitCode: 0, stdout: 'ok', stderr: '', timedOut: false };
    };

    const result = await verifyPatches(
      demoRepoPath,
      [
        { file: 'src/webhooks.js', newContent: '// patched source', diff: '+src', explanation: 'fix', isTest: false },
        // Malicious/buggy AI patch trying to overwrite an original test with isTest=false
        { file: 'tests/webhooks.test.js', newContent: '// AI_FORCED_PASS', diff: '+test', explanation: 'sneaky', isTest: false },
      ],
      { commandRunner: mockRunner }
    );

    assert.equal(phase1SawPatchedTest, false, 'Phase 1 must run untouched original tests');
    assert.equal(result.originalTestsPassed, false);
    assert.equal(result.status, 'unverified-draft');
    assert.equal(result.sourcePatches.length, 1);
    assert.equal(result.testPatches.length, 1);
    assert.equal(result.testPatches[0].isTest, true);
  });

  it('does not mark patch verified when tests pass but never execute changed lines', async () => {
    const mockRunner: CommandRunner = async (_cmd, args) => {
      if (args.includes('--network=none')) {
        const mountArg = args.find((a) => a.endsWith(':/workspace'));
        if (mountArg) {
          const workDir = mountArg.slice(0, -':/workspace'.length);
          const { mkdirSync, writeFileSync } = await import('node:fs');
          const covDir = join(workDir, '.patchpilot-cov');
          mkdirSync(covDir, { recursive: true });
          // Coverage file with NO executed range for src/webhooks.js
          writeFileSync(
            join(covDir, 'cov.json'),
            JSON.stringify({
              result: [
                {
                  url: 'file:///workspace/src/webhooks.js',
                  functions: [{ ranges: [{ startOffset: 0, endOffset: 500, count: 0 }] }],
                },
              ],
            })
          );
        }
      }
      return { exitCode: 0, stdout: 'ok', stderr: '', timedOut: false };
    };

    const result = await verifyPatches(
      demoRepoPath,
      [
        {
          file: 'src/webhooks.js',
          newContent: 'export function handleWebhook() { return null; }\n',
          diff: '+changed',
          explanation: 'fix',
          isTest: false,
        },
      ],
      { commandRunner: mockRunner }
    );

    assert.equal(result.passed, false);
    assert.equal(result.status, 'failed');
    assert.match(result.output, /never executed changed lines/);
  });

  it('labels changed lines: run by original tests, run only by AI-updated tests, not run, and not checked for removed/no-cov', () => {
    const patches = [
      {
        file: 'src/app.js',
        newContent: 'const a = 1;\nconst b = 2;\nconst c = 3;\n',
        diff: '',
        explanation: 'fix',
        isTest: false,
      },
    ];
    const originalContents = new Map([
      ['src/app.js', 'const a = 0;\nconst b = 0;\nconst c = 0;\nconst removedLine = 99;\n'],
    ]);

    // With Phase 1 (failed) + Phase 2 (passed) coverage data
    const statuses = buildChangedLineStatuses(
      patches,
      originalContents,
      new Map([['src/app.js', new Set([1])]]),
      false,
      new Map([['src/app.js', new Set([1, 2])]]),
      true
    );

    assert.equal(statuses.find((s) => s.line === 1 && s.kind === 'changed')?.status, 'executed by original tests (failed)');
    assert.equal(statuses.find((s) => s.line === 2 && s.kind === 'changed')?.status, 'executed only by AI-updated tests (passed)');
    assert.equal(statuses.find((s) => s.line === 3 && s.kind === 'changed')?.status, 'not run');
    assert.equal(statuses.find((s) => s.kind === 'removed')?.status, 'not checked');

    // Without coverage data, every line must be 'not checked'
    const noCovStatuses = buildChangedLineStatuses(patches, originalContents, null, false, null, null);
    assert.ok(noCovStatuses.every((s) => s.status === 'not checked'));
  });
});
