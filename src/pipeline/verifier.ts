import { execFile } from 'node:child_process';
import { writeFileSync, mkdirSync, cpSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { join, dirname, basename } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { config } from '../config.js';
import type { FilePatch, VerificationResult } from '../types.js';

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export type CommandRunner = (
  command: string,
  args: string[],
  options: { timeoutMs: number }
) => Promise<CommandResult>;

export interface VerifyOptions {
  commandRunner?: CommandRunner;
  cpuLimit?: string;
  memoryLimit?: string;
  installTimeoutMs?: number;
  testTimeoutMs?: number;
}

export interface ContainerPlan {
  image: string;
  installArgs: string[] | null;
  testArgs: string[];
}

const SECRET_FILE_PATTERNS = [/^\.env($|\.)/, /\.key$/, /\.pem$/, /credentials/i, /\.secret\./];

/**
 * Two-phase verification gate:
 * 1. Runs the ORIGINAL tests against the patched source code (no AI-edited tests).
 *    - If original tests pass → status = 'verified' (normal PR).
 * 2. If original tests fail and AI-edited test patches exist:
 *    - Runs the AI-edited tests against the patched source code.
 *    - If updated tests pass → status = 'unverified-draft' (draft PR marked NOT VERIFIED).
 *    - If updated tests fail (or no tests exist) → status = 'failed' (no PR).
 */
export async function verifyPatches(
  repoPath: string,
  patches: FilePatch[],
  options: VerifyOptions = {}
): Promise<VerificationResult> {
  const sourcePatches = patches.filter((p) => !p.isTest);
  const testPatches = patches.filter((p) => p.isTest);

  // Phase 1: Original tests against patched source code
  const originalRes = await runSingleVerification(repoPath, sourcePatches, options);

  if (originalRes.passed) {
    return {
      passed: true,
      status: 'verified',
      originalTestsPassed: true,
      originalOutput: originalRes.output,
      updatedTestsPassed: null,
      updatedOutput: null,
      output: originalRes.output,
      patches: sourcePatches,
      sourcePatches,
      testPatches: [],
    };
  }

  // If no AI-edited tests exist (or no test suite at all), fail closed
  if (testPatches.length === 0 || originalRes.noTests) {
    return {
      passed: false,
      status: 'failed',
      originalTestsPassed: false,
      originalOutput: originalRes.output,
      updatedTestsPassed: null,
      updatedOutput: null,
      output: originalRes.output,
      patches,
      sourcePatches,
      testPatches,
    };
  }

  // Phase 2: AI-edited tests against patched source code
  const updatedRes = await runSingleVerification(
    repoPath,
    [...sourcePatches, ...testPatches],
    options
  );

  if (updatedRes.passed) {
    return {
      passed: true,
      status: 'unverified-draft',
      originalTestsPassed: false,
      originalOutput: originalRes.output,
      updatedTestsPassed: true,
      updatedOutput: updatedRes.output,
      output: `Original tests failed:\n${originalRes.output}\n\nUpdated tests passed:\n${updatedRes.output}`,
      patches: [...sourcePatches, ...testPatches],
      sourcePatches,
      testPatches,
    };
  }

  return {
    passed: false,
    status: 'failed',
    originalTestsPassed: false,
    originalOutput: originalRes.output,
    updatedTestsPassed: false,
    updatedOutput: updatedRes.output,
    output: `Original tests failed:\n${originalRes.output}\n\nUpdated tests also failed:\n${updatedRes.output}`,
    patches,
    sourcePatches,
    testPatches,
  };
}

async function runSingleVerification(
  repoPath: string,
  patches: FilePatch[],
  options: VerifyOptions
): Promise<{ passed: boolean; output: string; noTests?: boolean }> {
  const runner = options.commandRunner ?? defaultCommandRunner;
  const cpuLimit = options.cpuLimit ?? '1';
  const memoryLimit = options.memoryLimit ?? '512m';
  const testTimeoutMs = options.testTimeoutMs ?? config.testTimeoutMs;
  const installTimeoutMs = options.installTimeoutMs ?? config.testTimeoutMs;

  // Fail closed if Docker is not available or daemon is not running
  const dockerCheck = await runner('docker', ['info', '--format', '{{.ServerVersion}}'], {
    timeoutMs: 10_000,
  });
  if (dockerCheck.exitCode !== 0) {
    const detail = [dockerCheck.stderr, dockerCheck.stdout].filter(Boolean).join('\n').trim();
    return {
      passed: false,
      output: `Docker is required for verification but is unavailable or not running${detail ? `: ${detail}` : ''}`,
    };
  }

  const workDir = join(tmpdir(), `patchpilot-verify-${randomUUID()}`);

  try {
    // Copy repo to temp dir, excluding .git, host node_modules, and secret files
    cpSync(repoPath, workDir, {
      recursive: true,
      filter: (src) => {
        const name = basename(src);
        if (name === '.git' || name === 'node_modules') return false;
        if (SECRET_FILE_PATTERNS.some((p) => p.test(name))) return false;
        return true;
      },
    });

    // Apply patches to the temp copy
    for (const patch of patches) {
      const targetPath = join(workDir, patch.file);
      mkdirSync(dirname(targetPath), { recursive: true });
      writeFileSync(targetPath, patch.newContent, 'utf-8');
    }

    const planResult = detectContainerPlan(workDir);
    if ('error' in planResult) {
      const noTests = planResult.error.includes('No test script') || planResult.error.includes('No supported test suite');
      return { passed: false, output: planResult.error, noTests };
    }

    // Step 1: Install dependencies from lockfile (separate container, no secrets, scripts disabled)
    if (planResult.installArgs) {
      const installDockerArgs = buildDockerRunArgs({
        workDir,
        image: planResult.image,
        commandArgs: planResult.installArgs,
        networkNone: false,
        cpuLimit,
        memoryLimit: '1g',
        pidsLimit: '256',
      });

      const installRes = await runner('docker', installDockerArgs, { timeoutMs: installTimeoutMs });
      if (installRes.exitCode !== 0 || installRes.timedOut) {
        const out = [installRes.stdout, installRes.stderr].filter(Boolean).join('\n');
        return {
          passed: false,
          output: installRes.timedOut
            ? `Dependency install timed out after ${installTimeoutMs}ms:\n${out}`
            : `Dependency install failed in container:\n${out}`,
        };
      }
    }

    // Step 2: Run tests in network-isolated container with CPU/memory/time limits and no secrets
    const testDockerArgs = buildDockerRunArgs({
      workDir,
      image: planResult.image,
      commandArgs: planResult.testArgs,
      networkNone: true,
      cpuLimit,
      memoryLimit,
      pidsLimit: '128',
    });

    const testRes = await runner('docker', testDockerArgs, { timeoutMs: testTimeoutMs });
    const output = [testRes.stdout, testRes.stderr].filter(Boolean).join('\n');

    if (testRes.timedOut) {
      return {
        passed: false,
        output: `Tests timed out after ${testTimeoutMs}ms:\n${output}`,
      };
    }

    if (testRes.exitCode !== 0) {
      return {
        passed: false,
        output: `Tests failed:\n${output}`,
      };
    }

    return { passed: true, output };
  } finally {
    try {
      rmSync(workDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup
    }
  }
}

export function buildDockerRunArgs(opts: {
  workDir: string;
  image: string;
  commandArgs: string[];
  networkNone: boolean;
  cpuLimit: string;
  memoryLimit: string;
  pidsLimit: string;
}): string[] {
  const args = [
    'run',
    '--rm',
    `--cpus=${opts.cpuLimit}`,
    `--memory=${opts.memoryLimit}`,
    `--pids-limit=${opts.pidsLimit}`,
    '--security-opt=no-new-privileges',
    '--cap-drop=ALL',
  ];

  if (opts.networkNone) {
    args.push('--network=none');
  }

  // Only pass minimal non-secret environment variables
  args.push(
    '-e', 'CI=true',
    '-e', 'NODE_ENV=test',
    '-e', 'HOME=/tmp',
    '-v', `${opts.workDir}:/workspace`,
    '-w', '/workspace',
    opts.image,
    ...opts.commandArgs
  );

  return args;
}

export function detectContainerPlan(repoPath: string): ContainerPlan | { error: string } {
  const pkgPath = join(repoPath, 'package.json');
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8')) as {
        scripts?: Record<string, string>;
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };

      const testScript = pkg.scripts?.test;
      if (!testScript || testScript === 'echo "Error: no test specified" && exit 1') {
        return { error: 'No test script defined in package.json — cannot verify without tests' };
      }

      const hasDeps =
        Object.keys(pkg.dependencies ?? {}).length > 0 ||
        Object.keys(pkg.devDependencies ?? {}).length > 0;

      if (existsSync(join(repoPath, 'pnpm-lock.yaml'))) {
        return {
          image: 'node:22-alpine',
          installArgs: hasDeps
            ? ['sh', '-c', 'corepack enable && pnpm install --frozen-lockfile --ignore-scripts']
            : null,
          testArgs: ['sh', '-c', 'corepack enable && pnpm test'],
        };
      }

      if (existsSync(join(repoPath, 'yarn.lock'))) {
        return {
          image: 'node:22-alpine',
          installArgs: hasDeps
            ? ['sh', '-c', 'corepack enable && yarn install --frozen-lockfile --ignore-scripts']
            : null,
          testArgs: ['sh', '-c', 'corepack enable && yarn test'],
        };
      }

      if (existsSync(join(repoPath, 'package-lock.json'))) {
        return {
          image: 'node:22-alpine',
          installArgs: hasDeps ? ['npm', 'ci', '--ignore-scripts'] : null,
          testArgs: ['npm', 'test'],
        };
      }

      if (hasDeps) {
        return {
          error: 'No lockfile found (package-lock.json, pnpm-lock.yaml, or yarn.lock required for deterministic install)',
        };
      }

      return {
        image: 'node:22-alpine',
        installArgs: null,
        testArgs: ['npm', 'test'],
      };
    } catch {
      return { error: 'Invalid package.json — cannot determine test command' };
    }
  }

  if (existsSync(join(repoPath, 'go.mod'))) {
    return {
      image: 'golang:1.23-alpine',
      installArgs: existsSync(join(repoPath, 'go.sum')) ? ['go', 'mod', 'download'] : null,
      testArgs: ['go', 'test', './...'],
    };
  }

  if (existsSync(join(repoPath, 'Cargo.toml'))) {
    return {
      image: 'rust:1.83-alpine',
      installArgs: existsSync(join(repoPath, 'Cargo.lock')) ? ['cargo', 'fetch', '--locked'] : null,
      testArgs: ['cargo', 'test', '--offline'],
    };
  }

  if (existsSync(join(repoPath, 'pytest.ini')) || existsSync(join(repoPath, 'pyproject.toml'))) {
    return {
      image: 'python:3.12-alpine',
      installArgs: existsSync(join(repoPath, 'requirements.txt'))
        ? ['pip', 'install', '--no-cache-dir', '-r', 'requirements.txt']
        : null,
      testArgs: ['pytest'],
    };
  }

  return { error: 'No supported test suite detected — cannot verify patches without tests' };
}

function defaultCommandRunner(
  command: string,
  args: string[],
  options: { timeoutMs: number }
): Promise<CommandResult> {
  return new Promise((resolve) => {
    try {
      execFile(
        command,
        args,
        {
          timeout: options.timeoutMs,
          maxBuffer: 10 * 1024 * 1024,
          env: {
            PATH: [
              process.env.PATH,
              '/Applications/OrbStack.app/Contents/MacOS/xbin',
              '/opt/homebrew/bin',
              '/usr/local/bin',
              '/usr/bin',
              '/bin',
            ]
              .filter(Boolean)
              .join(':'),
            HOME: process.env.HOME ?? '/tmp',
          },
        },
        (error, stdout, stderr) => {
          if (error) {
            const timedOut = 'killed' in error && Boolean(error.killed);
            const code = typeof error.code === 'number' ? error.code : 1;
            resolve({ exitCode: code, stdout, stderr, timedOut });
            return;
          }
          resolve({ exitCode: 0, stdout, stderr, timedOut: false });
        }
      );
    } catch (err: unknown) {
      resolve({
        exitCode: 1,
        stdout: '',
        stderr: err instanceof Error ? err.message : String(err),
        timedOut: false,
      });
    }
  });
}
