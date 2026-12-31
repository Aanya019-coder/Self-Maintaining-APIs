import { execFile } from 'node:child_process';
import { writeFileSync, mkdirSync, cpSync, rmSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import { join, dirname, basename } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { config } from '../config.js';
import { isTestFile } from './test-files.js';
import type { ChangedLineStatus, FilePatch, LineCoverageStatus, VerificationResult } from '../types.js';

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
  // Never allow any test file or test helper to be modified in Phase 1 (sourcePatches)
  const sourcePatches = patches.filter((p) => !p.isTest && !isTestFile(p.file));
  const testPatches = patches
    .filter((p) => p.isTest || isTestFile(p.file))
    .map((p) => ({ ...p, isTest: true }));

  // Phase 1: Original tests against patched source code
  const originalRes = await runSingleVerification(repoPath, sourcePatches, options);

  if (originalRes.passed) {
    const lineCoverage = buildChangedLineStatuses(
      sourcePatches,
      originalRes.originalContents,
      originalRes.executedLines,
      true,
      null,
      null
    );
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
      lineCoverage,
    };
  }

  // If no AI-edited tests exist (or no test suite at all), fail closed
  if (testPatches.length === 0 || originalRes.noTests) {
    const lineCoverage = buildChangedLineStatuses(
      sourcePatches,
      originalRes.originalContents,
      originalRes.executedLines,
      false,
      null,
      null
    );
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
      lineCoverage,
    };
  }

  // Phase 2: AI-edited tests against patched source code
  const updatedRes = await runSingleVerification(
    repoPath,
    [...sourcePatches, ...testPatches],
    options
  );

  const lineCoverage = buildChangedLineStatuses(
    sourcePatches,
    originalRes.originalContents,
    originalRes.executedLines,
    false,
    updatedRes.executedLines,
    updatedRes.passed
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
      lineCoverage,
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
    lineCoverage,
  };
}

async function runSingleVerification(
  repoPath: string,
  patches: FilePatch[],
  options: VerifyOptions
): Promise<{
  passed: boolean;
  output: string;
  noTests?: boolean;
  originalContents: Map<string, string>;
  executedLines: Map<string, Set<number>> | null;
}> {
  const runner = options.commandRunner ?? defaultCommandRunner;
  const cpuLimit = options.cpuLimit ?? '1';
  const memoryLimit = options.memoryLimit ?? '512m';
  const testTimeoutMs = options.testTimeoutMs ?? config.testTimeoutMs;
  const installTimeoutMs = options.installTimeoutMs ?? config.testTimeoutMs;
  const originalContents = new Map<string, string>();

  // Fail closed if Docker is not available or daemon is not running
  const dockerCheck = await runner('docker', ['info', '--format', '{{.ServerVersion}}'], {
    timeoutMs: 10_000,
  });
  if (dockerCheck.exitCode !== 0) {
    const detail = [dockerCheck.stderr, dockerCheck.stdout].filter(Boolean).join('\n').trim();
    return {
      passed: false,
      output: `Docker is required for verification but is unavailable or not running${detail ? `: ${detail}` : ''}`,
      originalContents,
      executedLines: null,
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

    // Apply patches to the temp copy, recording original contents for coverage diffing
    for (const patch of patches) {
      const targetPath = join(workDir, patch.file);
      if (existsSync(targetPath)) {
        originalContents.set(patch.file, readFileSync(targetPath, 'utf-8'));
      }
      mkdirSync(dirname(targetPath), { recursive: true });
      writeFileSync(targetPath, patch.newContent, 'utf-8');
    }

    const planResult = detectContainerPlan(workDir);
    if ('error' in planResult) {
      const noTests = planResult.error.includes('No test script') || planResult.error.includes('No supported test suite');
      return { passed: false, output: planResult.error, noTests, originalContents, executedLines: null };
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
          originalContents,
          executedLines: null,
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

    const sourceOnly = patches.filter((p) => !p.isTest && !isTestFile(p.file));
    const covDir = join(workDir, '.patchpilot-cov');
    const executedLines = existsSync(covDir)
      ? collectExecutedLines(covDir, sourceOnly)
      : null;

    if (testRes.timedOut) {
      return {
        passed: false,
        output: `Tests timed out after ${testTimeoutMs}ms:\n${output}`,
        originalContents,
        executedLines,
      };
    }

    if (testRes.exitCode !== 0) {
      return {
        passed: false,
        output: `Tests failed:\n${output}`,
        originalContents,
        executedLines,
      };
    }

    // Ensure tests actually executed the changed source lines when coverage is available
    if (sourceOnly.length > 0) {
      if (existsSync(covDir)) {
        const unexecuted = findUnexecutedChangedLines(covDir, sourceOnly, originalContents);
        if (unexecuted.length > 0) {
          return {
            passed: false,
            output: `Tests passed but never executed changed lines:\n${unexecuted.join('\n')}\n\n${output}`,
            originalContents,
            executedLines,
          };
        }
      } else if (!options.commandRunner && planResult.image.startsWith('node:')) {
        return {
          passed: false,
          output: `Tests passed but no coverage data was produced to verify changed lines were executed.\n\n${output}`,
          originalContents,
          executedLines: null,
        };
      }
    }

    return { passed: true, output, originalContents, executedLines };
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
    ...(opts.networkNone ? ['-e', 'NODE_V8_COVERAGE=/workspace/.patchpilot-cov'] : []),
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

export function getChangedLineNumbers(oldContent: string, newContent: string): number[] {
  const oldLines = oldContent.split('\n');
  const newLines = newContent.split('\n');
  const changed: number[] = [];

  for (let i = 0; i < newLines.length; i++) {
    const line = newLines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*')) {
      continue;
    }
    if (oldLines[i] !== line) {
      changed.push(i + 1);
    }
  }
  return changed;
}

interface V8CovEntry {
  url: string;
  functions?: {
    ranges?: { startOffset: number; endOffset: number; count: number }[];
  }[];
}

export function collectExecutedLines(
  covDir: string,
  sourcePatches: FilePatch[]
): Map<string, Set<number>> {
  const covFiles = readdirSync(covDir).filter((f) => f.endsWith('.json'));
  const entriesBySuffix = new Map<string, V8CovEntry[]>();

  for (const file of covFiles) {
    try {
      const parsed = JSON.parse(readFileSync(join(covDir, file), 'utf-8')) as { result?: V8CovEntry[] };
      for (const entry of parsed.result ?? []) {
        if (!entry.url) continue;
        const list = entriesBySuffix.get(entry.url) ?? [];
        list.push(entry);
        entriesBySuffix.set(entry.url, list);
      }
    } catch {
      // Ignore malformed coverage chunk
    }
  }

  const executedByFile = new Map<string, Set<number>>();
  for (const patch of sourcePatches) {
    const normalizedFile = patch.file.replace(/\\/g, '/');
    const matchingEntries: V8CovEntry[] = [];
    for (const [url, entries] of entriesBySuffix) {
      if (url.endsWith(`/${normalizedFile}`) || url.endsWith(normalizedFile)) {
        matchingEntries.push(...entries);
      }
    }

    const executed = new Set<number>();
    const lines = patch.newContent.split('\n');
    let offset = 0;
    for (let i = 0; i < lines.length; i++) {
      const spanStart = offset;
      const spanEnd = offset + lines[i].length;
      offset += lines[i].length + 1;

      for (const entry of matchingEntries) {
        let hit = false;
        for (const fn of entry.functions ?? []) {
          for (const r of fn.ranges ?? []) {
            if (r.count > 0 && r.startOffset <= spanEnd && r.endOffset > spanStart) {
              hit = true;
              break;
            }
          }
          if (hit) break;
        }
        if (hit) {
          executed.add(i + 1);
          break;
        }
      }
    }

    executedByFile.set(patch.file, executed);
  }

  return executedByFile;
}

export function buildChangedLineStatuses(
  sourcePatches: FilePatch[],
  originalContents: Map<string, string>,
  phase1Executed: Map<string, Set<number>> | null,
  phase1Passed: boolean,
  phase2Executed: Map<string, Set<number>> | null,
  phase2Passed: boolean | null
): ChangedLineStatus[] {
  const results: ChangedLineStatus[] = [];

  for (const patch of sourcePatches) {
    const oldContent = originalContents.get(patch.file) ?? '';
    const oldLines = oldContent.split('\n');
    const newLines = patch.newContent.split('\n');
    const changedLines = getChangedLineNumbers(oldContent, patch.newContent);

    const p1Set = phase1Executed?.get(patch.file);
    const p2Set = phase2Executed?.get(patch.file);
    const hasCoverageData = phase1Executed !== null || phase2Executed !== null;

    for (const lineNum of changedLines) {
      let status: LineCoverageStatus;
      if (!hasCoverageData) {
        status = 'not checked';
      } else if (p1Set?.has(lineNum)) {
        status = phase1Passed
          ? 'executed by original tests (passed)'
          : 'executed by original tests (failed)';
      } else if (p2Set?.has(lineNum)) {
        status = phase2Passed
          ? 'executed only by AI-updated tests (passed)'
          : 'executed only by AI-updated tests (failed)';
      } else {
        status = 'not run';
      }

      results.push({
        file: patch.file,
        line: lineNum,
        kind: 'changed',
        text: (newLines[lineNum - 1] ?? '').trim(),
        status,
      });
    }

    // Any non-comment lines removed from the old file (beyond newLines length or deleted at EOF)
    const newSet = new Set(newLines);
    for (let i = 0; i < oldLines.length; i++) {
      const trimmed = oldLines[i].trim();
      if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*')) {
        continue;
      }
      if ((i >= newLines.length || newLines[i] === '') && !newSet.has(oldLines[i])) {
        results.push({
          file: patch.file,
          line: i + 1,
          kind: 'removed',
          text: trimmed,
          status: 'not checked',
        });
      }
    }
  }

  return results;
}

export function findUnexecutedChangedLines(
  covDir: string,
  sourcePatches: FilePatch[],
  originalContents: Map<string, string>
): string[] {
  const covFiles = readdirSync(covDir).filter((f) => f.endsWith('.json'));
  const entriesBySuffix = new Map<string, V8CovEntry[]>();

  for (const file of covFiles) {
    try {
      const parsed = JSON.parse(readFileSync(join(covDir, file), 'utf-8')) as { result?: V8CovEntry[] };
      for (const entry of parsed.result ?? []) {
        if (!entry.url) continue;
        const list = entriesBySuffix.get(entry.url) ?? [];
        list.push(entry);
        entriesBySuffix.set(entry.url, list);
      }
    } catch {
      // Ignore malformed coverage chunk
    }
  }

  const failures: string[] = [];

  for (const patch of sourcePatches) {
    const oldContent = originalContents.get(patch.file) ?? '';
    const changedLines = getChangedLineNumbers(oldContent, patch.newContent);
    if (changedLines.length === 0) continue;

    const normalizedFile = patch.file.replace(/\\/g, '/');
    const matchingEntries: V8CovEntry[] = [];
    for (const [url, entries] of entriesBySuffix) {
      if (url.endsWith(`/${normalizedFile}`) || url.endsWith(normalizedFile)) {
        matchingEntries.push(...entries);
      }
    }

    if (matchingEntries.length === 0) {
      failures.push(`- ${patch.file}: file was never executed by tests (changed lines: ${changedLines.join(', ')})`);
      continue;
    }

    // Compute byte/char offset ranges for each 1-indexed line in patch.newContent
    const lines = patch.newContent.split('\n');
    const lineOffsets: { start: number; end: number }[] = [];
    let offset = 0;
    for (const line of lines) {
      lineOffsets.push({ start: offset, end: offset + line.length });
      offset += line.length + 1;
    }

    const uncovered: number[] = [];
    for (const lineNum of changedLines) {
      const span = lineOffsets[lineNum - 1];
      if (!span) continue;

      let executed = false;
      for (const entry of matchingEntries) {
        for (const fn of entry.functions ?? []) {
          for (const r of fn.ranges ?? []) {
            if (r.count > 0 && r.startOffset <= span.end && r.endOffset > span.start) {
              executed = true;
              break;
            }
          }
          if (executed) break;
        }
        if (executed) break;
      }

      if (!executed) {
        uncovered.push(lineNum);
      }
    }

    if (uncovered.length > 0) {
      failures.push(`- ${patch.file}: changed line(s) ${uncovered.join(', ')} never executed`);
    }
  }

  return failures;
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
