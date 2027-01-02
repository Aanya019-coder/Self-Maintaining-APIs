#!/usr/bin/env node

import { Command } from 'commander';
import { resolve, join } from 'node:path';
import { existsSync } from 'node:fs';
import { styleText } from 'node:util';

const program = new Command();

program
  .name('patchpilot')
  .description('Detects API breaking changes and auto-generates verified PRs to fix your code.')
  .version('0.1.0');

program
  .command('watch')
  .description('Check for Stripe API spec changes (one-shot)')
  .option('--fixtures', 'Use fixture specs instead of live Stripe spec')
  .action(async (opts) => {
    const { config } = await import('../config.js');
    const { watchForChanges } = await import('../pipeline/watcher.js');

    console.log(styleText('cyan', '🔍 Checking for Stripe API changes...'));
    const result = await watchForChanges(opts.fixtures);

    if (result.breakingChanges.length === 0) {
      console.log(styleText('green', `✅ No breaking changes (spec version: ${result.specVersion})`));
    } else {
      console.log(styleText('yellow', `⚠️  Found ${result.breakingChanges.length} breaking change(s):`));
      for (const change of result.breakingChanges) {
        console.log(`  ${styleText('red', '•')} ${change.description}`);
        console.log(`    ${change.oldValue} → ${change.newValue}`);
      }
    }
  });

program
  .command('scan <repo-path>')
  .description('Scan a repo for Stripe API usages affected by known changes')
  .option('--fixtures', 'Use fixture specs for change detection')
  .option('--allow-ai', 'Consent to sending redacted code snippets to the AI model')
  .action(async (repoPath, opts) => {
    const { config } = await import('../config.js');
    const { watchForChanges } = await import('../pipeline/watcher.js');
    const { matchAffectedCode } = await import('../pipeline/matcher.js');

    const absPath = resolve(repoPath);
    if (!existsSync(absPath)) {
      console.error(styleText('red', `❌ Path not found: ${absPath}`));
      process.exit(1);
    }

    console.log(styleText('cyan', '🔍 Detecting breaking changes...'));
    const watchResult = await watchForChanges(opts.fixtures);

    if (watchResult.breakingChanges.length === 0) {
      console.log(styleText('green', '✅ No breaking changes to scan for.'));
      return;
    }

    console.log(styleText('cyan', `📂 Scanning ${absPath}...`));
    const locations = await matchAffectedCode(absPath, watchResult.breakingChanges, {
      allowAi: Boolean(opts.allowAi),
    });

    if (locations.length === 0) {
      console.log(styleText('green', '✅ No affected code found.'));
    } else {
      console.log(styleText('yellow', `📍 Found ${locations.length} affected location(s):`));
      for (const loc of locations) {
        const confidence = loc.confidence === 'high'
          ? styleText('red', 'HIGH')
          : loc.confidence === 'medium'
            ? styleText('yellow', 'MED')
            : styleText('dim', 'LOW');
        console.log(`  ${confidence} ${loc.file}:${loc.startLine} — ${loc.reason}`);
      }
    }
  });

program
  .command('run')
  .description('Full pipeline: detect changes → scan → fix → verify → open PR')
  .option('--repo <path>', 'Path to local repository (clones from GitHub if omitted)')
  .requiredOption('--owner <owner>', 'GitHub repo owner')
  .requiredOption('--name <name>', 'GitHub repo name')
  .option('--branch <branch>', 'Base branch for PR', 'main')
  .option('--fixtures', 'Use fixture specs for change detection')
  .option('--skip-pr', 'Skip PR creation (dry run)')
  .option('--allow-ai', 'Consent to sending redacted code to the AI model')
  .option('--stripe-version <version>', 'Your current Stripe API version (e.g. 2024-06-20 or 2026-09-30.endive)')
  .action(async (opts) => {
    const { config } = await import('../config.js');
    const { runPipeline } = await import('../pipeline/runner.js');
    const { isValidStripeApiVersion } = await import('../pipeline/version.js');

    if (opts.stripeVersion && !isValidStripeApiVersion(opts.stripeVersion)) {
      console.error(styleText('red', `❌ Invalid --stripe-version "${opts.stripeVersion}". Expected YYYY-MM-DD or YYYY-MM-DD.<release>.`));
      process.exit(1);
    }

    let absPath: string | undefined;
    if (opts.repo) {
      absPath = resolve(opts.repo);
      if (!existsSync(absPath)) {
        console.error(styleText('red', `❌ Path not found: ${absPath}`));
        process.exit(1);
      }
    }

    const result = await runPipeline({
      repoPath: absPath,
      owner: opts.owner,
      repo: opts.name,
      baseBranch: opts.branch,
      useFixtures: opts.fixtures,
      skipPr: opts.skipPr,
      allowAi: Boolean(opts.allowAi),
      stripeVersion: opts.stripeVersion,
    });

    console.log('\n' + styleText('bold', '📊 Pipeline Summary:'));
    console.log(`  Changes detected:      ${result.changes.length}`);
    console.log(`  Affected source files: ${new Set(result.locations.map((l) => l.file)).size} (${result.locations.length} location(s))`);
    console.log(`  Patches created:       ${result.patches.length}`);
    const runOriginalLabel = result.verificationStatus === 'verified'
      ? styleText('green', 'passed')
      : styleText('red', 'failed');
    const runAiLabel = result.verificationStatus === 'verified'
      ? styleText('dim', 'not needed')
      : result.verificationStatus === 'unverified-draft'
        ? styleText('green', 'passed')
        : result.patches.some((p) => p.isTest)
          ? styleText('red', 'failed')
          : styleText('dim', 'none');
    console.log(`  Original tests:        ${runOriginalLabel}`);
    console.log(`  AI-updated tests:      ${runAiLabel}`);
    console.log(`  Verification case:     ${result.verificationStatus}${result.isDraft ? ' (DRAFT PR: NOT VERIFIED)' : ''}`);
    if (result.lineCoverage && result.lineCoverage.length > 0) {
      console.log('  Changed-line coverage:');
      for (const lc of result.lineCoverage) {
        console.log(`    • ${lc.file}:${lc.line} [${lc.status}]${lc.kind === 'removed' ? ' (removed)' : ''}`);
      }
      console.log('  Note: Running a line in tests does not prove it is correct.');
    }
    if (result.versionConflict) {
      console.log(styleText('yellow', `  Stripe API ver:        CONFLICT (detected ${result.versionConflict.detected} vs provided ${result.versionConflict.provided}; no changes skipped)`));
    } else if (result.versionUnknown) {
      console.log(styleText('yellow', '  Stripe API ver:        unknown (changes not skipped)'));
    }
    console.log(`  PR URL:                ${result.prUrl ?? 'N/A'}`);

    if (result.error) {
      console.error(styleText('red', `\n❌ Error: ${result.error}`));
      process.exit(1);
    }
  });

program
  .command('report [repo-path]')
  .description('Read-only impact report between two Stripe OpenAPI specs (no GitHub App, API_SECRET, or Docker needed)')
  .option('--repo <path>', 'Path to local repository')
  .requiredOption('--from <spec>', 'Old Stripe spec version tag (e.g. v2500) or JSON file path')
  .requiredOption('--to <spec>', 'New Stripe spec version tag (e.g. v2608) or JSON file path')
  .option('--allow-ai', 'Use AI (Qwen) to refine affected locations (redacts secrets)')
  .option('--stripe-version <version>', 'Your current Stripe API version (e.g. 2024-06-20 or 2026-09-30.endive)')
  .action(async (repoPath, opts) => {
    const { runReport } = await import('../pipeline/report.js');
    const { isValidStripeApiVersion } = await import('../pipeline/version.js');

    if (opts.stripeVersion && !isValidStripeApiVersion(opts.stripeVersion)) {
      console.error(styleText('red', `❌ Invalid --stripe-version "${opts.stripeVersion}". Expected YYYY-MM-DD or YYYY-MM-DD.<release>.`));
      process.exit(1);
    }

    const targetRepo = opts.repo ?? repoPath;
    if (!targetRepo) {
      console.error(styleText('red', '❌ Provide a repository path via --repo <path> or positional <repo-path>'));
      process.exit(1);
    }
    const absPath = resolve(targetRepo);
    if (!existsSync(absPath)) {
      console.error(styleText('red', `❌ Path not found: ${absPath}`));
      process.exit(1);
    }

    console.log(styleText('cyan', `🔍 Comparing Stripe specs ${opts.from} → ${opts.to} against ${targetRepo}...`));
    const report = await runReport({
      repoPath: absPath,
      from: opts.from,
      to: opts.to,
      allowAi: Boolean(opts.allowAi),
      stripeVersion: opts.stripeVersion,
    });

    console.log('\n' + styleText('bold', '📋 PatchPilot Read-Only Report'));
    console.log(`  Spec versions:     ${report.fromVersion} → ${report.toVersion}`);
    console.log(`  Searched:          ${report.searchedFilesCount} source file(s) for ${report.searchedChangesCount} applicable change(s)`);
    console.log(`  AI refinement:     ${report.usedAi ? 'enabled (--allow-ai)' : 'disabled (static grep only; pass --allow-ai to refine)'}`);
    if (report.versionConflict) {
      console.log(styleText('yellow', `  Stripe API ver:    CONFLICT (detected ${report.versionConflict.detected} vs provided ${report.versionConflict.provided}; no changes skipped)`));
    } else if (report.versionUnknown) {
      console.log(styleText('yellow', '  Stripe API ver:    unknown (changes not skipped)'));
    } else if (report.effectiveVersion) {
      console.log(`  Stripe API ver:    ${report.effectiveVersion} (SDK: ${report.stripeVersionInfo.sdkVersion ?? 'unknown'})`);
    }

    console.log(`\n  Found in your code (${report.foundInCode.length} change(s) across ${report.affectedFiles.length} file(s)):`);
    if (report.foundInCode.length === 0) {
      console.log('    (none)');
    } else {
      for (const item of report.foundInCode) {
        const tag = item.change.needsManualReview ? styleText('yellow', ' [needs manual review]') : '';
        console.log(`    • [${item.change.type}] ${item.change.description}${tag}`);
        for (const loc of item.locations) {
          console.log(`      - ${loc.file}:${loc.startLine} [not checked]: ${loc.codeSnippet.trim()}`);
        }
      }
    }

    console.log(`\n  Possible matches (indirect references, call unresolved) (${report.possibleMatches.length}):`);
    if (report.possibleMatches.length === 0) {
      console.log('    (none)');
    } else {
      for (const loc of report.possibleMatches) {
        console.log(`    • ${loc.file}:${loc.startLine} [not checked] (possible match): ${loc.codeSnippet.trim()}`);
      }
    }

    console.log(`\n  No match found: ${report.noMatchFound.length} change(s) (collapsed; absence of a static match does not mean the repo is safe)`);

    console.log(`\n  Could not be searched (${report.couldNotBeSearched.length}):`);
    if (report.couldNotBeSearched.length === 0) {
      console.log('    (none)');
    } else {
      for (const item of report.couldNotBeSearched) {
        console.log(`    • [${item.change.type}] ${item.change.description} — ${item.reason}`);
      }
    }

    console.log('\n  Note: Read-only report does not run tests; running a line in tests does not prove it is correct.');

    console.log('\n  Not inspected by spec diff:');
    for (const item of report.uninspected) {
      console.log(`    - ${item}`);
    }
  });

program
  .command('demo')
  .description('Run the full pipeline on the included demo repo with historical Stripe changes')
  .option('--skip-pr', 'Skip PR creation (default for demo)', true)
  .option('--allow-ai', 'Consent to sending redacted code to the AI model')
  .action(async (opts) => {
    const { config } = await import('../config.js');
    const { runPipeline } = await import('../pipeline/runner.js');

    const demoRepoPath = join(config.projectRoot, 'demo-repo');
    if (!existsSync(demoRepoPath)) {
      console.error(styleText('red', '❌ Demo repo not found. Run from the project root.'));
      process.exit(1);
    }

    console.log(styleText('bold', '\n🚀 PatchPilot Demo'));
    console.log(styleText('dim', 'Running the full pipeline on historical Stripe API breaking changes...\n'));

    const result = await runPipeline({
      repoPath: demoRepoPath,
      owner: 'demo',
      repo: 'stripe-app',
      useFixtures: true,
      skipPr: opts.skipPr !== false,
      allowAi: Boolean(opts.allowAi),
    });

    console.log('\n' + styleText('bold', '📊 Demo Results:'));
    console.log(`  Breaking changes:  ${result.changes.length}`);
    for (const c of result.changes) {
      const tag = c.needsManualReview ? styleText('yellow', ' [needs manual review]') : '';
      console.log(`    ${styleText('yellow', '•')} ${c.description}${tag}`);
    }
    const affectedFilesCount = new Set(result.locations.map((l) => l.file)).size;
    console.log(`  Affected source files: ${affectedFilesCount} (${result.locations.length} location(s))`);
    console.log(`  Patches generated:     ${result.patches.length}`);
    for (const p of result.patches) {
      console.log(`    ${styleText('green', '•')} ${p.file}: ${p.explanation}`);
    }
    const originalTestsLabel = result.verificationStatus === 'verified'
      ? styleText('green', 'passed')
      : styleText('red', 'failed');
    const aiUpdatedTestsLabel = result.verificationStatus === 'verified'
      ? styleText('dim', 'not needed')
      : result.verificationStatus === 'unverified-draft'
        ? styleText('green', 'passed')
        : result.patches.some((p) => p.isTest)
          ? styleText('red', 'failed')
          : styleText('dim', 'none');
    console.log(`  Original tests:        ${originalTestsLabel}`);
    console.log(`  AI-updated tests:      ${aiUpdatedTestsLabel}`);
    console.log(`  Verification case:     ${result.verificationStatus}${result.isDraft ? ' (would open DRAFT PR: NOT VERIFIED)' : ''}`);
    if (result.lineCoverage && result.lineCoverage.length > 0) {
      console.log('  Changed-line coverage:');
      for (const lc of result.lineCoverage) {
        console.log(`    • ${lc.file}:${lc.line} [${lc.status}]${lc.kind === 'removed' ? ' (removed)' : ''}`);
      }
      console.log('  Note: Running a line in tests does not prove it is correct.');
    }
    if (result.versionUnknown) {
      console.log(styleText('yellow', '  Stripe API ver:    unknown (changes not skipped)'));
    } else if (result.stripeVersionInfo?.pinnedApiVersion) {
      console.log(`  Stripe API ver:    ${result.stripeVersionInfo.pinnedApiVersion} (SDK: ${result.stripeVersionInfo.sdkVersion ?? 'unknown'})`);
    }
  });

program
  .command('serve')
  .description('Start the web server (API + landing page)')
  .option('--port <port>', 'Port to listen on', '3000')
  .action(async (opts) => {
    const { startServer } = await import('../server/app.js');
    await startServer(parseInt(opts.port, 10));
  });

program
  .command('status')
  .description('Show system status, recent runs, and metrics')
  .action(async () => {
    const { getDb } = await import('../db/schema.js');
    const db = getDb();
    const totalRuns = db.prepare('SELECT COUNT(*) as count FROM pipeline_runs').get() as { count: number };
    const totalPrs = db.prepare('SELECT COUNT(*) as count FROM pull_requests').get() as { count: number };
    const lastRun = db.prepare('SELECT * FROM pipeline_runs ORDER BY started_at DESC LIMIT 1').get() as {
      id: number;
      status: string;
      repo_url: string;
      changes_detected: number;
    } | undefined;

    console.log(styleText('bold', '\n📊 PatchPilot Status:'));
    console.log(`  Total runs:     ${totalRuns.count}`);
    console.log(`  Total PRs:      ${totalPrs.count}`);
    if (lastRun) {
      console.log(`  Last run:       ID #${lastRun.id} (${lastRun.status}) on ${lastRun.repo_url}`);
      console.log(`  Changes caught: ${lastRun.changes_detected}`);
    }
  });

program.parse();
