import { execFile } from 'node:child_process';
import { writeFileSync, mkdirSync, cpSync, rmSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { config } from '../config.js';
import type { FilePatch, VerificationResult } from '../types.js';

/**
 * Applies patches to a temporary copy of the repo, runs the existing test suite,
 * and returns whether all tests pass. This is the trust gate — no PR opens
 * unless this returns passed=true.
 */
export async function verifyPatches(
  repoPath: string,
  patches: FilePatch[]
): Promise<VerificationResult> {
  if (patches.length === 0) {
    return { passed: true, output: 'No patches to verify', patches };
  }

  const workDir = join(tmpdir(), `patchpilot-verify-${randomUUID()}`);

  try {
    // Copy repo to temp dir for isolated testing
    cpSync(repoPath, workDir, { recursive: true });

    // Apply patches to the temp copy
    for (const patch of patches) {
      const targetPath = join(workDir, patch.file);
      mkdirSync(dirname(targetPath), { recursive: true });
      writeFileSync(targetPath, patch.newContent, 'utf-8');
    }

    // Detect and run the test command
    const testCommand = detectTestCommand(workDir);
    if (!testCommand) {
      return {
        passed: true,
        output: 'No test command detected — skipping verification (no tests to break)',
        patches,
      };
    }

    const result = await runTests(workDir, testCommand);
    return { ...result, patches };
  } finally {
    // Guaranteed cleanup — temp dir is always removed
    try {
      rmSync(workDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup, don't mask the original error
    }
  }
}

interface TestCommand {
  command: string;
  args: string[];
}

function detectTestCommand(repoPath: string): TestCommand | null {
  try {
    const pkgRaw = readFileSync(join(repoPath, 'package.json'), 'utf-8');
    const pkg = JSON.parse(pkgRaw) as { scripts?: Record<string, string> };

    if (pkg.scripts?.test && pkg.scripts.test !== 'echo "Error: no test specified" && exit 1') {
      const command = process.platform === 'win32' ? 'npm.cmd' : 'npm';
      return { command, args: ['test'] };
    }
  } catch {
    // No package.json or invalid JSON
  }

  return null;
}

function runTests(workDir: string, testCommand: TestCommand): Promise<{ passed: boolean; output: string }> {
  return new Promise((resolve) => {
    try {
      const childEnv: Record<string, string | undefined> = { ...process.env, CI: 'true', NODE_ENV: 'test' };
      for (const key of Object.keys(childEnv)) {
        if (key.startsWith('NODE_TEST_') || key === 'NODE_TEST_CONTEXT') {
          delete childEnv[key];
        }
      }

      execFile(
        testCommand.command,
        testCommand.args,
        {
          cwd: workDir,
          timeout: config.testTimeoutMs,
          maxBuffer: 10 * 1024 * 1024, // 10MB output buffer
          env: childEnv,
          shell: process.platform === 'win32',
        },
        (error, stdout, stderr) => {
          const output = [stdout, stderr].filter(Boolean).join('\n');

          if (error) {
            // Distinguish timeout from test failure
            const isTimeout = 'killed' in error && error.killed;
            resolve({
              passed: false,
              output: isTimeout
                ? `Tests timed out after ${config.testTimeoutMs}ms:\n${output}`
                : `Tests failed:\n${output}`,
            });
            return;
          }

          resolve({ passed: true, output });
        }
      );
    } catch (err: unknown) {
      resolve({
        passed: false,
        output: `Failed to spawn test runner: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  });
}
