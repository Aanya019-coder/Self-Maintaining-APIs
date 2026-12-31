import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { simpleGit } from 'simple-git';
import { getDb } from '../db/schema.js';
import { watchForChanges } from './watcher.js';
import { detectStripeVersion, filterChangesForRepo, isValidStripeApiVersion } from './version.js';
import { getInstallationToken } from './github-auth.js';
import { buildSearchTerms, matchAffectedCode } from './matcher.js';
import { generateFixes } from './fixer.js';
import { verifyPatches } from './verifier.js';
import { openPullRequest } from './notifier.js';
import type { BreakingChange, PipelineResult } from '../types.js';

export interface RunOptions {
  repoPath?: string;
  owner: string;
  repo: string;
  baseBranch?: string;
  useFixtures?: boolean;
  skipPr?: boolean;
  allowAi?: boolean;
  stripeVersion?: string;
  runId?: number;
  changes?: BreakingChange[];
}

/**
 * Executes the full pipeline: watch → match → fix → verify → notify.
 * Each stage feeds its output directly to the next.
 * The entire run is tracked in SQLite for audit and dashboard display.
 */
export async function runPipeline(options: RunOptions): Promise<PipelineResult> {
  const { owner, repo, baseBranch = 'main', useFixtures = false, skipPr = false, allowAi = false, stripeVersion } = options;

  if (stripeVersion !== undefined && !isValidStripeApiVersion(stripeVersion)) {
    throw new Error(
      `Invalid Stripe API version "${stripeVersion}". Expected YYYY-MM-DD or YYYY-MM-DD.<release> (e.g. 2024-06-20 or 2026-09-30.endive).`
    );
  }

  const db = getDb();
  let runId = options.runId;
  if (runId !== undefined) {
    db.prepare(`UPDATE pipeline_runs SET status = 'started' WHERE id = ?`).run(runId);
  } else {
    const run = db.prepare(`
      INSERT INTO pipeline_runs (status, repo_url) VALUES ('started', ?)
    `).run(`https://github.com/${owner}/${repo}`);
    runId = Number(run.lastInsertRowid);
  }

  const updateRun = (fields: Record<string, unknown>) => {
    const sets = Object.entries(fields).map(([k, _]) => `${k} = ?`).join(', ');
    const values = Object.values(fields);
    db.prepare(`UPDATE pipeline_runs SET ${sets} WHERE id = ?`).run(...values, runId);
  };

  let tempCloneDir: string | null = null;
  let installationToken: string | null = null;

  try {
    let repoPath = options.repoPath;
    if (!repoPath) {
      installationToken = await getInstallationToken(owner, repo);
      tempCloneDir = join(tmpdir(), `patchpilot-clone-${randomUUID()}`);
      mkdirSync(tempCloneDir, { recursive: true });
      const cloneUrl = `https://x-access-token:${installationToken}@github.com/${owner}/${repo}.git`;
      console.log(`📥 Cloning ${owner}/${repo} (branch: ${baseBranch})...`);
      await simpleGit().clone(cloneUrl, tempCloneDir, ['--depth', '1', '--branch', baseBranch]);
      repoPath = tempCloneDir;
    }
    // Stage 1: Watch for spec changes (unless pre-supplied by tracker/retry)
    let detectedChanges: BreakingChange[];
    if (options.changes) {
      detectedChanges = options.changes;
    } else {
      console.log('🔍 Stage 1: Watching for Stripe API changes...');
      const watchResult = await watchForChanges(useFixtures);
      detectedChanges = watchResult.breakingChanges;
    }

    if (detectedChanges.length === 0) {
      updateRun({ status: 'completed', changes_detected: 0, finished_at: new Date().toISOString() });
      console.log('✅ No breaking changes detected.');
      return {
        runId,
        changes: [],
        locations: [],
        patches: [],
        testsPassed: true,
        verificationStatus: 'verified',
        isDraft: false,
        prUrl: null,
        error: null,
      };
    }

    console.log(`⚠️  Found ${detectedChanges.length} breaking change(s)`);
    updateRun({ changes_detected: detectedChanges.length });

    // Stage 1.5: Detect Stripe SDK & pinned API version
    const stripeVersionInfo = detectStripeVersion(repoPath);
    const { applicableChanges, skippedChanges, versionUnknown, versionConflict, effectiveVersion } = filterChangesForRepo(
      detectedChanges,
      stripeVersionInfo,
      stripeVersion
    );

    if (versionConflict) {
      console.log(
        `⚠️  Stripe API version conflict: detected "${versionConflict.detected}" in code vs provided "${versionConflict.provided}" — NOT skipping any changes.`
      );
    } else if (skippedChanges.length > 0) {
      console.log(`⏭  Skipped ${skippedChanges.length} change(s) not affecting Stripe API version (${effectiveVersion ?? 'N/A'})`);
    }
    if (versionUnknown) {
      console.log('⚠️  Stripe API version is unknown — breaking changes were NOT skipped.');
    }

    if (applicableChanges.length === 0) {
      updateRun({ status: 'completed', files_matched: 0, finished_at: new Date().toISOString() });
      console.log('✅ No breaking changes affect this repo\'s Stripe SDK / pinned API version.');
      return {
        runId,
        changes: detectedChanges,
        manualReviewChanges: [],
        locations: [],
        patches: [],
        testsPassed: true,
        verificationStatus: 'verified',
        isDraft: false,
        stripeVersionInfo,
        versionUnknown,
        versionConflict,
        prUrl: null,
        error: null,
      };
    }

    const manualReviewChanges = applicableChanges.filter((c) => c.needsManualReview);
    const autoFixableChanges = applicableChanges.filter((c) => !c.needsManualReview);

    for (const m of manualReviewChanges) {
      console.log(`📝 Needs manual review (not auto-fixed): ${m.description}`);
    }

    // Stage 2: Match affected code across ALL applicable changes (including manual-review items)
    console.log('📂 Stage 2: Scanning repo for affected code...');
    const locations = await matchAffectedCode(repoPath, applicableChanges, { allowAi });

    if (locations.length === 0) {
      updateRun({ status: 'completed', files_matched: 0, finished_at: new Date().toISOString() });
      console.log('✅ No affected code found in repo.');
      return {
        runId,
        changes: applicableChanges,
        manualReviewChanges,
        locations: [],
        patches: [],
        testsPassed: true,
        verificationStatus: 'verified',
        isDraft: false,
        stripeVersionInfo,
        versionUnknown,
        prUrl: null,
        error: null,
      };
    }

    console.log(`📍 Found ${locations.length} affected location(s)`);
    updateRun({ files_matched: locations.length });

    // Only auto-fixable changes and their matching locations are passed to Stage 3 (never manual-review items)
    const autoFixTerms = buildSearchTerms(autoFixableChanges);
    const autoFixableLocations = autoFixableChanges.length === 0
      ? []
      : locations.filter((loc) =>
          autoFixTerms.some((term) => loc.codeSnippet.includes(term) || loc.reason.includes(term))
        );

    if (autoFixableChanges.length === 0 || autoFixableLocations.length === 0) {
      updateRun({ status: 'completed', finished_at: new Date().toISOString() });
      console.log('ℹ️  Only manual-review changes matched in repo; skipping auto-fix.');
      return {
        runId,
        changes: applicableChanges,
        manualReviewChanges,
        locations,
        patches: [],
        testsPassed: true,
        verificationStatus: 'verified',
        isDraft: false,
        stripeVersionInfo,
        versionUnknown,
        versionConflict,
        prUrl: null,
        error: null,
      };
    }

    // Stage 3: Generate fixes (auto-fixable changes only)
    console.log('🛠  Stage 3: Generating code fixes...');
    const patches = await generateFixes(repoPath, autoFixableChanges, autoFixableLocations, { allowAi });

    if (patches.length === 0) {
      updateRun({ status: 'failed', error_message: 'Fix generation produced no patches', finished_at: new Date().toISOString() });
      console.error('❌ Fix generation failed — no patches produced.');
      return {
        runId,
        changes: applicableChanges,
        manualReviewChanges,
        locations,
        patches: [],
        testsPassed: false,
        verificationStatus: 'failed',
        isDraft: false,
        stripeVersionInfo,
        versionUnknown,
        prUrl: null,
        error: 'Fix generation failed',
      };
    }

    console.log(`🔧 Generated ${patches.length} patch(es)`);
    updateRun({ patches_generated: patches.length });

    // Stage 4: Verify patches (two-phase gate)
    console.log('✅ Stage 4: Running test suite against patches...');
    const verification = await verifyPatches(repoPath, patches);

    updateRun({ tests_passed: verification.passed ? 1 : 0 });

    if (!verification.passed) {
      updateRun({ status: 'failed', error_message: `Tests failed:\n${verification.output}`, finished_at: new Date().toISOString() });
      console.error('❌ Verification failed — PR will NOT be opened.');
      console.error(verification.output);
      return {
        runId,
        changes: applicableChanges,
        manualReviewChanges,
        locations,
        patches,
        testsPassed: false,
        verificationStatus: 'failed',
        isDraft: false,
        lineCoverage: verification.lineCoverage,
        stripeVersionInfo,
        versionUnknown,
        versionConflict,
        prUrl: null,
        error: 'Tests failed after patching',
      };
    }

    const isDraft = verification.status === 'unverified-draft';
    if (isDraft) {
      console.log('⚠️  Original tests failed, but AI-edited tests pass — PR will be opened as DRAFT (NOT VERIFIED).');
    } else {
      console.log('✅ Original tests pass on patched code!');
    }

    // Stage 5: Open PR + notify
    let prUrl: string | null = null;
    if (!skipPr) {
      console.log('📬 Stage 5: Opening pull request...');
      prUrl = await openPullRequest({
        owner,
        repo,
        baseBranch,
        changes: applicableChanges,
        patches: verification.patches,
        verification,
        stripeVersion,
        stripeVersionInfo,
        versionUnknown,
        versionConflict,
        runId,
      });
      console.log(`🎉 PR opened: ${prUrl}`);
      updateRun({ pr_opened: 1 });
    } else {
      console.log('⏭  Skipping PR creation (--skip-pr flag)');
    }

    updateRun({ status: 'completed', finished_at: new Date().toISOString() });

    return {
      runId,
      changes: applicableChanges,
      manualReviewChanges,
      locations,
      patches: verification.patches,
      testsPassed: true,
      verificationStatus: verification.status,
      isDraft,
      lineCoverage: verification.lineCoverage,
      stripeVersionInfo,
      versionUnknown,
      versionConflict,
      prUrl,
      error: null,
    };
  } catch (err) {
    const rawMessage = err instanceof Error ? err.message : String(err);
    const message = installationToken
      ? rawMessage.replaceAll(installationToken, '***')
      : rawMessage;
    updateRun({ status: 'failed', error_message: message, finished_at: new Date().toISOString() });
    console.error(`💥 Pipeline failed: ${message}`);
    return {
      runId,
      changes: [],
      locations: [],
      patches: [],
      testsPassed: false,
      verificationStatus: 'failed',
      isDraft: false,
      prUrl: null,
      error: message,
    };
  } finally {
    if (tempCloneDir) {
      try {
        rmSync(tempCloneDir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup of temporary clone
      }
    }
  }
}
