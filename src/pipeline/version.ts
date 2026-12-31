import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { extname, join } from 'node:path';
import type { BreakingChange, StripeVersionInfo } from '../types.js';

const IGNORE_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next', 'coverage', '__pycache__']);
const CODE_EXTENSIONS = new Set(['.ts', '.js', '.tsx', '.jsx', '.mjs', '.cjs', '.py', '.rb', '.go', '.java']);
const SECRET_PATTERNS = [/\.env/, /\.secret\./, /\.key$/, /credentials/i, /\.pem$/];

const API_VERSION_PATTERNS = [
  /apiVersion\s*:\s*['"](\d{4}-\d{2}-\d{2}(?:\.[a-z0-9_-]+)?)['"]/g,
  /api_version\s*=\s*['"](\d{4}-\d{2}-\d{2}(?:\.[a-z0-9_-]+)?)['"]/g,
  /APIVersion\s*=\s*(?:stripe\.String\()?['"](\d{4}-\d{2}-\d{2}(?:\.[a-z0-9_-]+)?)['"]/g,
];

/**
 * Detects whether a repository uses a Stripe SDK, its SDK version,
 * and whether a Stripe API version is pinned in source code.
 */
export function detectStripeVersion(repoPath: string): StripeVersionInfo {
  const sdk = detectSdk(repoPath);
  const pinnedApiVersion = detectPinnedApiVersion(repoPath);

  if (!sdk.usesStripe && hasStripeImport(repoPath)) {
    return {
      usesStripe: true,
      sdkLanguage: sdk.sdkLanguage,
      sdkVersion: null,
      pinnedApiVersion,
    };
  }

  return {
    usesStripe: sdk.usesStripe,
    sdkLanguage: sdk.sdkLanguage,
    sdkVersion: sdk.sdkVersion,
    pinnedApiVersion,
  };
}

function detectSdk(repoPath: string): {
  usesStripe: boolean;
  sdkLanguage: StripeVersionInfo['sdkLanguage'];
  sdkVersion: string | null;
} {
  const pkgPath = join(repoPath, 'package.json');
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8')) as {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      const depVer = pkg.dependencies?.stripe ?? pkg.devDependencies?.stripe;
      if (depVer) {
        const lockVer = readNodeLockStripeVersion(repoPath);
        return { usesStripe: true, sdkLanguage: 'node', sdkVersion: lockVer ?? depVer };
      }
    } catch {
      // Ignore malformed package.json
    }
  }

  const reqPath = join(repoPath, 'requirements.txt');
  if (existsSync(reqPath)) {
    const req = readFileSync(reqPath, 'utf-8');
    const match = req.match(/^stripe(?:[=<>!~]+([^\s#]+))?/m);
    if (match) {
      return { usesStripe: true, sdkLanguage: 'python', sdkVersion: match[1] ?? null };
    }
  }

  const pyProjectPath = join(repoPath, 'pyproject.toml');
  if (existsSync(pyProjectPath)) {
    const py = readFileSync(pyProjectPath, 'utf-8');
    const match = py.match(/["']stripe(?:[=<>!~]+([^"'\s]+))?["']/);
    if (match) {
      return { usesStripe: true, sdkLanguage: 'python', sdkVersion: match[1] ?? null };
    }
  }

  const goModPath = join(repoPath, 'go.mod');
  if (existsSync(goModPath)) {
    const goMod = readFileSync(goModPath, 'utf-8');
    const match = goMod.match(/github\.com\/stripe\/stripe-go(?:\/v\d+)?\s+(v[^\s]+)/);
    if (match) {
      return { usesStripe: true, sdkLanguage: 'go', sdkVersion: match[1] };
    }
  }

  const gemfilePath = join(repoPath, 'Gemfile');
  if (existsSync(gemfilePath)) {
    const gemfile = readFileSync(gemfilePath, 'utf-8');
    const match = gemfile.match(/gem\s+['"]stripe['"](?:\s*,\s*['"]([^'"]+)['"])?/);
    if (match) {
      return { usesStripe: true, sdkLanguage: 'ruby', sdkVersion: match[1] ?? null };
    }
  }

  return { usesStripe: false, sdkLanguage: 'unknown', sdkVersion: null };
}

function readNodeLockStripeVersion(repoPath: string): string | null {
  const lockPath = join(repoPath, 'package-lock.json');
  if (!existsSync(lockPath)) return null;
  try {
    const lock = JSON.parse(readFileSync(lockPath, 'utf-8')) as {
      packages?: Record<string, { version?: string }>;
      dependencies?: Record<string, { version?: string }>;
    };
    return (
      lock.packages?.['node_modules/stripe']?.version ??
      lock.dependencies?.stripe?.version ??
      null
    );
  } catch {
    return null;
  }
}

function collectSourceFiles(repoPath: string): string[] {
  const files: string[] = [];
  function walk(dir: string): void {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (IGNORE_DIRS.has(entry.name)) continue;
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (CODE_EXTENSIONS.has(extname(entry.name))) {
        if (SECRET_PATTERNS.some((p) => p.test(entry.name))) continue;
        if (statSync(fullPath).size > 100_000) continue;
        files.push(fullPath);
      }
    }
  }
  walk(repoPath);
  return files;
}

function hasStripeImport(repoPath: string): boolean {
  for (const file of collectSourceFiles(repoPath)) {
    const content = readFileSync(file, 'utf-8');
    if (/(?:from|require\(|import)\s+['"]?stripe\b/i.test(content)) {
      return true;
    }
  }
  return false;
}

function detectPinnedApiVersion(repoPath: string): string | null {
  const found = new Set<string>();
  for (const file of collectSourceFiles(repoPath)) {
    const content = readFileSync(file, 'utf-8');
    for (const pattern of API_VERSION_PATTERNS) {
      pattern.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = pattern.exec(content)) !== null) {
        if (match[1]) found.add(match[1]);
      }
    }
  }
  // Only return a pinned version if unambiguous
  if (found.size === 1) {
    return [...found][0];
  }
  return null;
}

function extractDatePrefix(version: string | undefined | null): string | null {
  if (!version) return null;
  const match = version.match(/^(\d{4}-\d{2}-\d{2})/);
  return match ? match[1] : null;
}

export interface VersionFilterResult {
  applicableChanges: BreakingChange[];
  skippedChanges: BreakingChange[];
  versionUnknown: boolean;
}

/**
 * Filters breaking changes based on the repo's Stripe SDK & pinned API version.
 * - If the repo does not use Stripe: skips all changes.
 * - If the repo's pinned API version or a change's specVersion is unknown:
 *   does NOT skip the change and flags versionUnknown = true.
 * - If pinnedApiVersion < change.specVersion: skips the change (repo is pinned to an older API version).
 */
export function filterChangesForRepo(
  changes: BreakingChange[],
  info: StripeVersionInfo
): VersionFilterResult {
  if (!info.usesStripe) {
    return { applicableChanges: [], skippedChanges: changes, versionUnknown: false };
  }

  const pinnedDate = extractDatePrefix(info.pinnedApiVersion);
  if (!pinnedDate) {
    return { applicableChanges: changes, skippedChanges: [], versionUnknown: true };
  }

  const applicableChanges: BreakingChange[] = [];
  const skippedChanges: BreakingChange[] = [];
  let versionUnknown = false;

  for (const change of changes) {
    const changeDate = extractDatePrefix(change.specVersion);
    if (!changeDate) {
      versionUnknown = true;
      applicableChanges.push(change);
      continue;
    }

    if (pinnedDate < changeDate) {
      skippedChanges.push(change);
    } else {
      applicableChanges.push(change);
    }
  }

  return { applicableChanges, skippedChanges, versionUnknown };
}
