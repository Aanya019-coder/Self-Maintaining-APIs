import { getDb } from '../db/schema.js';
import { watchForChanges } from './watcher.js';
import { matchAffectedCode } from './matcher.js';
import { generateFixes } from './fixer.js';
import { verifyPatches } from './verifier.js';
import { openPullRequest } from './notifier.js';
import type { PipelineResult } from '../types.js';

interface RunOptions {
  repoPath: string;
  owner: string;
  repo: string;
  baseBranch?: string;
  useFixtures?: boolean;
  skipPr?: boolean;
}

/**
 * Executes the full pipeline: watch → match → fix → verify → notify.
 * Each stage feeds its output directly to the next.
 * The entire run is tracked in SQLite for audit and dashboard display.
 */
export async function runPipeline(options: RunOptions): Promise<PipelineResult> {
  const { repoPath, owner, repo, baseBranch = 'main', useFixtures = false, skipPr = false } = options;

  const db = getDb();
  const run = db.prepare(`
    INSERT INTO pipeline_runs (status, repo_url) VALUES ('started', ?)
  `).run(`https://github.com/${owner}/${repo}`);
  const runId = Number(run.lastInsertRowid);

  const updateRun = (fields: Record<string, unknown>) => {
    const sets = Object.entries(fields).map(([k, _]) => `${k} = ?`).join(', ');
    const values = Object.values(fields);
    db.prepare(`UPDATE pipeline_runs SET ${sets} WHERE id = ?`).run(...values, runId);
  };

  try {
    // Stage 1: Watch for spec changes
    console.log('🔍 Stage 1: Watching for Stripe API changes...');
    const watchResult = await watchForChanges(useFixtures);

    if (watchResult.breakingChanges.length === 0) {
      updateRun({ status: 'completed', changes_detected: 0, finished_at: new Date().toISOString() });
      console.log('✅ No breaking changes detected.');
      return { runId, changes: [], locations: [], patches: [], testsPassed: true, prUrl: null, error: null };
    }

    console.log(`⚠️  Found ${watchResult.breakingChanges.length} breaking change(s)`);
    updateRun({ changes_detected: watchResult.breakingChanges.length });

    // Stage 2: Match affected code
    console.log('📂 Stage 2: Scanning repo for affected code...');
    const locations = await matchAffectedCode(repoPath, watchResult.breakingChanges);

    if (locations.length === 0) {
      updateRun({ status: 'completed', files_matched: 0, finished_at: new Date().toISOString() });
      console.log('✅ No affected code found in repo.');
      return { runId, changes: watchResult.breakingChanges, locations: [], patches: [], testsPassed: true, prUrl: null, error: null };
    }

    console.log(`📍 Found ${locations.length} affected location(s)`);
    updateRun({ files_matched: locations.length });

    // Stage 3: Generate fixes
    console.log('🛠  Stage 3: Generating code fixes...');
    const patches = await generateFixes(repoPath, watchResult.breakingChanges, locations);

    if (patches.length === 0) {
      updateRun({ status: 'failed', error_message: 'Fix generation produced no patches', finished_at: new Date().toISOString() });
      console.error('❌ Fix generation failed — no patches produced.');
      return { runId, changes: watchResult.breakingChanges, locations, patches: [], testsPassed: false, prUrl: null, error: 'Fix generation failed' };
    }

    console.log(`🔧 Generated ${patches.length} patch(es)`);
    updateRun({ patches_generated: patches.length });

    // Stage 4: Verify patches
    console.log('✅ Stage 4: Running test suite against patches...');
    const verification = await verifyPatches(repoPath, patches);

    updateRun({ tests_passed: verification.passed ? 1 : 0 });

    if (!verification.passed) {
      updateRun({ status: 'failed', error_message: `Tests failed:\n${verification.output}`, finished_at: new Date().toISOString() });
      console.error('❌ Tests failed — PR will NOT be opened.');
      console.error(verification.output);
      return { runId, changes: watchResult.breakingChanges, locations, patches, testsPassed: false, prUrl: null, error: 'Tests failed after patching' };
    }

    console.log('✅ All tests pass!');

    // Stage 5: Open PR + notify
    let prUrl: string | null = null;
    if (!skipPr) {
      console.log('📬 Stage 5: Opening pull request...');
      prUrl = await openPullRequest({
        owner,
        repo,
        baseBranch,
        changes: watchResult.breakingChanges,
        patches: verification.patches,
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
      changes: watchResult.breakingChanges,
      locations,
      patches: verification.patches,
      testsPassed: true,
      prUrl,
      error: null,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    updateRun({ status: 'failed', error_message: message, finished_at: new Date().toISOString() });
    console.error(`💥 Pipeline failed: ${message}`);
    return { runId, changes: [], locations: [], patches: [], testsPassed: false, prUrl: null, error: message };
  }
}
