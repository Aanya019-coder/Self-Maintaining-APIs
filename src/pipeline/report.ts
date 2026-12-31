import { existsSync, readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { diffSpecs } from './watcher.js';
import { detectStripeVersion, filterChangesForRepo } from './version.js';
import { buildSearchTerms, collectCodeFiles, matchAffectedCode, staticGrep } from './matcher.js';
import { isTestFile } from './test-files.js';
import type { LlmClient } from './llm.js';
import type { AffectedLocation, BreakingChange, StripeVersionInfo, VersionConflict } from '../types.js';

export const UNINSPECTED_SPEC_AREAS = [
  'Query, path, header, and cookie parameters',
  'HTTP response status codes',
  'Enum value additions/removals',
  'Required array changes',
  'Discriminator changes',
  'Webhook payloads not defined in components.schemas',
] as const;

export interface ReportOptions {
  repoPath: string;
  from: string;
  to: string;
  allowAi?: boolean;
  stripeVersion?: string;
  llmClient?: LlmClient;
}

export interface FoundChangeMatch {
  change: BreakingChange;
  locations: AffectedLocation[];
}

export interface UnsearchedChange {
  change: BreakingChange;
  reason: string;
}

export interface ReportResult {
  fromVersion: string;
  toVersion: string;
  stripeVersionInfo: StripeVersionInfo;
  effectiveVersion: string | null;
  versionUnknown: boolean;
  versionConflict: VersionConflict | null;
  usedAi: boolean;
  searchedFilesCount: number;
  searchedChangesCount: number;
  applicableChanges: BreakingChange[];
  autoFixableChanges: BreakingChange[];
  manualReviewChanges: BreakingChange[];
  foundInCode: FoundChangeMatch[];
  noMatchFound: BreakingChange[];
  couldNotBeSearched: UnsearchedChange[];
  affectedLocations: AffectedLocation[];
  affectedFiles: string[];
  uninspected: readonly string[];
}

/**
 * Loads an OpenAPI spec from a local file path or a published stripe/openapi tag/ref (e.g. "v2500").
 */
export async function loadStripeSpec(specOrPath: string): Promise<Record<string, unknown>> {
  const localPath = resolve(specOrPath);
  if (existsSync(localPath)) {
    return JSON.parse(readFileSync(localPath, 'utf-8')) as Record<string, unknown>;
  }

  const safeTag = encodeURIComponent(specOrPath);
  const url = `https://raw.githubusercontent.com/stripe/openapi/${safeTag}/openapi/spec3.json`;
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) {
    throw new Error(`Failed to fetch Stripe spec "${specOrPath}" from ${url}: ${response.status} ${response.statusText}`);
  }
  return (await response.json()) as Record<string, unknown>;
}

/**
 * Read-only report: diffs two Stripe OpenAPI specs and scans a local repository
 * for ALL applicable changes (including needsManualReview), without ever auto-fixing.
 * Requires no GitHub App, no API_SECRET, and no Docker.
 * Uses AI refinement only when allowAi=true.
 */
export async function runReport(options: ReportOptions): Promise<ReportResult> {
  const absRepoPath = resolve(options.repoPath);
  if (!existsSync(absRepoPath)) {
    throw new Error(`Repository path not found: ${absRepoPath}`);
  }

  const [oldSpec, newSpec] = await Promise.all([
    loadStripeSpec(options.from),
    loadStripeSpec(options.to),
  ]);

  const fromVersion = String((oldSpec.info as { version?: string } | undefined)?.version ?? options.from);
  const toVersion = String((newSpec.info as { version?: string } | undefined)?.version ?? options.to);

  const rawChanges = diffSpecs(oldSpec, newSpec).map((c) => ({
    ...c,
    specVersion: toVersion,
    needsManualReview: c.needsManualReview ?? (c.type !== 'field-renamed'),
  }));

  const stripeVersionInfo = detectStripeVersion(absRepoPath);
  const { applicableChanges, versionUnknown, versionConflict, effectiveVersion } = filterChangesForRepo(
    rawChanges,
    stripeVersionInfo,
    options.stripeVersion
  );

  const manualReviewChanges = applicableChanges.filter((c) => c.needsManualReview);
  const autoFixableChanges = applicableChanges.filter((c) => !c.needsManualReview);

  const codeFiles = collectCodeFiles(absRepoPath).filter(
    (fullPath) => !isTestFile(relative(absRepoPath, fullPath))
  );
  const searchedFilesCount = codeFiles.length;
  const searchedChangesCount = applicableChanges.length;

  let affectedLocations: AffectedLocation[] = [];
  if (applicableChanges.length > 0 && searchedFilesCount > 0) {
    if (options.allowAi) {
      affectedLocations = await matchAffectedCode(absRepoPath, applicableChanges, {
        allowAi: true,
        llmClient: options.llmClient,
      });
    } else {
      const terms = buildSearchTerms(applicableChanges);
      const candidates = staticGrep(absRepoPath, codeFiles, terms);
      affectedLocations = candidates.flatMap((c) =>
        c.matchedLines.map((m) => ({
          file: c.relativePath,
          startLine: m.line,
          endLine: m.line,
          codeSnippet: m.text,
          confidence: 'medium' as const,
          reason: `Static match for: ${c.matchedTerms.join(', ')} (AI disabled; pass --allow-ai to refine)`,
        }))
      );
    }
  }

  const foundInCode: FoundChangeMatch[] = [];
  const noMatchFound: BreakingChange[] = [];
  const couldNotBeSearched: UnsearchedChange[] = [];

  for (const change of applicableChanges) {
    if (searchedFilesCount === 0) {
      couldNotBeSearched.push({ change, reason: 'No non-test source files found in repository' });
      continue;
    }

    const changeTerms = buildSearchTerms([change]);
    if (changeTerms.length === 0) {
      couldNotBeSearched.push({ change, reason: 'No searchable identifier longer than 2 characters' });
      continue;
    }

    const matchingLocs = affectedLocations.filter((loc) =>
      changeTerms.some(
        (term) => loc.codeSnippet.includes(term) || loc.reason.includes(term)
      )
    );

    if (matchingLocs.length > 0) {
      foundInCode.push({ change, locations: matchingLocs });
    } else {
      noMatchFound.push(change);
    }
  }

  const affectedFiles = [...new Set(affectedLocations.map((l) => l.file))];

  return {
    fromVersion,
    toVersion,
    stripeVersionInfo,
    effectiveVersion,
    versionUnknown,
    versionConflict,
    usedAi: Boolean(options.allowAi),
    searchedFilesCount,
    searchedChangesCount,
    applicableChanges,
    autoFixableChanges,
    manualReviewChanges,
    foundInCode,
    noMatchFound,
    couldNotBeSearched,
    affectedLocations,
    affectedFiles,
    uninspected: UNINSPECTED_SPEC_AREAS,
  };
}
