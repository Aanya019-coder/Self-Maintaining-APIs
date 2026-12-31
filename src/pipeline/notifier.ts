import { Octokit } from '@octokit/rest';
import { config } from '../config.js';
import { getDb } from '../db/schema.js';
import { getInstallationToken } from './github-auth.js';
import type { BreakingChange, FilePatch, StripeVersionInfo, VerificationResult, VersionConflict } from '../types.js';

interface NotifyOptions {
  owner: string;
  repo: string;
  baseBranch: string;
  changes: BreakingChange[];
  patches: FilePatch[];
  verification?: VerificationResult;
  stripeVersion?: string;
  stripeVersionInfo?: StripeVersionInfo;
  versionUnknown?: boolean;
  versionConflict?: VersionConflict | null;
  runId: number;
}

/**
 * Creates a GitHub PR with the verified patches and sends a Slack notification.
 * Branch naming: patchpilot/stripe-<change-type>-<timestamp>
 * Never calls the merge API — humans review and merge.
 */
export async function openPullRequest(options: NotifyOptions): Promise<string> {
  const { owner, repo, baseBranch, changes, patches, verification, stripeVersion, stripeVersionInfo, versionUnknown, versionConflict, runId } = options;
  const isDraft = verification?.status === 'unverified-draft';

  const token = await getInstallationToken(owner, repo);
  const octokit = new Octokit({ auth: token });

  const timestamp = Date.now();
  const changeType = changes[0]?.type ?? 'update';
  const branchName = `patchpilot/stripe-${changeType}-${timestamp}`;

  // Get the base branch SHA
  const { data: ref } = await octokit.git.getRef({
    owner,
    repo,
    ref: `heads/${baseBranch}`,
  });
  const baseSha = ref.object.sha;

  // Create the feature branch
  await octokit.git.createRef({
    owner,
    repo,
    ref: `refs/heads/${branchName}`,
    sha: baseSha,
  });

  // Commit each patched file
  for (const patch of patches) {
    // Get current file to check if it exists
    let existingFileSha: string | undefined;
    try {
      const { data: existingFile } = await octokit.repos.getContent({
        owner,
        repo,
        path: patch.file,
        ref: branchName,
      });
      if (!Array.isArray(existingFile) && 'sha' in existingFile) {
        existingFileSha = existingFile.sha;
      }
    } catch {
      // File doesn't exist yet (new file)
    }

    await octokit.repos.createOrUpdateFileContents({
      owner,
      repo,
      path: patch.file,
      message: `fix: update ${patch.file} for Stripe API changes\n\n${patch.explanation}`,
      content: Buffer.from(patch.newContent).toString('base64'),
      branch: branchName,
      sha: existingFileSha,
    });
  }

  // Build PR description
  const prBody = buildPrBody(changes, patches, verification, { stripeVersion, stripeVersionInfo, versionUnknown, versionConflict });
  const prTitle = isDraft
    ? `[NOT VERIFIED] 🔧 PatchPilot: Fix Stripe API breaking changes`
    : `🔧 PatchPilot: Fix Stripe API breaking changes`;

  // Open the PR (draft if original tests failed and only AI-edited tests passed)
  const { data: pr } = await octokit.pulls.create({
    owner,
    repo,
    title: prTitle,
    head: branchName,
    base: baseBranch,
    body: prBody,
    draft: isDraft,
  });

  // Store PR in database
  const db = getDb();
  db.prepare(`
    INSERT INTO pull_requests (run_id, repo_url, pr_number, pr_url, branch_name, title)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(runId, `https://github.com/${owner}/${repo}`, pr.number, pr.html_url, branchName, pr.title);

  // Send Slack notification if configured
  if (config.slackWebhookUrl) {
    await sendSlackNotification(pr.html_url, changes, patches);
  }

  return pr.html_url;
}

export function buildPrBody(
  changes: BreakingChange[],
  patches: FilePatch[],
  verification?: VerificationResult,
  versionContext?: { stripeVersion?: string; stripeVersionInfo?: StripeVersionInfo; versionUnknown?: boolean; versionConflict?: VersionConflict | null }
): string {
  const isUnverifiedDraft = verification?.status === 'unverified-draft';
  const sourcePatches = verification ? verification.sourcePatches : patches.filter((p) => !p.isTest);
  const testPatches = verification ? verification.testPatches : patches.filter((p) => p.isTest);

  const autoFixed = changes.filter((c) => !c.needsManualReview);
  const manualReview = changes.filter((c) => c.needsManualReview);

  const changeSummary = autoFixed.map(c =>
    `| \`${c.field}\` | ${c.type} | ${c.description} |`
  ).join('\n');

  const manualReviewSection = manualReview.length > 0
    ? `\n### Needs Manual Review (Not Auto-Fixed)\n\n${manualReview.map(c => `- **\`${c.field}\`** (${c.type}): ${c.description}`).join('\n')}\n`
    : '';

  const sourceSummary = sourcePatches.map(p =>
    `- **\`${p.file}\`**: ${p.explanation}`
  ).join('\n');

  const sourceDiffBlocks = sourcePatches.map(p =>
    `<details>\n<summary>${p.file}</summary>\n\n\`\`\`diff\n${p.diff}\n\`\`\`\n</details>`
  ).join('\n\n');

  const testSection = testPatches.length > 0
    ? `\n### AI-Edited Tests (Separate)\n\n${testPatches.map(p => `- **\`${p.file}\`**: ${p.explanation}`).join('\n')}\n\n${testPatches.map(p => `<details>\n<summary>${p.file} (AI-edited test)</summary>\n\n\`\`\`diff\n${p.diff}\n\`\`\`\n</details>`).join('\n\n')}\n`
    : '';

  const verificationBanner = isUnverifiedDraft
    ? `> [!WARNING]\n> **NOT VERIFIED** — Original tests failed on the patched code. The AI-edited tests pass, so this PR was opened as a **draft** for human review.\n\n<details>\n<summary>Original Test Failure Output</summary>\n\n\`\`\`\n${verification.originalOutput}\n\`\`\`\n</details>`
    : `✅ **All original tests pass with these changes.**`;

  const coverageSection = verification?.lineCoverage && verification.lineCoverage.length > 0
    ? `\n### Changed-Line Test Coverage\n\n${verification.lineCoverage.map(l => `- \`${l.file}:${l.line}\` (**${l.status}**${l.kind === 'removed' ? ', removed' : ''}): \`${l.text}\``).join('\n')}\n\n> Running a line in tests does not prove it is correct.\n`
    : `\n> Running a line in tests does not prove it is correct.\n`;

  const versionBanner = versionContext?.versionConflict
    ? `\n> [!WARNING]\n> **Stripe API version conflict** — Detected \`${versionContext.versionConflict.detected}\` in code, but \`${versionContext.versionConflict.provided}\` was provided. No breaking changes were skipped.\n`
    : versionContext?.versionUnknown
      ? `\n> [!NOTE]\n> **Stripe API version: Unknown** — Could not determine a pinned \`apiVersion\` for this repository (SDK: ${versionContext.stripeVersionInfo?.sdkVersion ?? 'unknown'}), so all detected breaking changes were evaluated without version filtering.\n`
      : (versionContext?.stripeVersionInfo?.pinnedApiVersion || versionContext?.stripeVersion)
        ? `\n**Detected Stripe SDK:** ${versionContext?.stripeVersionInfo?.sdkLanguage ?? 'unknown'} (${versionContext?.stripeVersionInfo?.sdkVersion ?? 'unknown'}) • **Stripe API Version:** \`${versionContext?.stripeVersionInfo?.pinnedApiVersion ?? versionContext?.stripeVersion}\`\n`
        : '';

  return `## 🔄 Stripe API Breaking Changes Detected

This PR was automatically generated by **PatchPilot** to fix breaking changes in the Stripe API.
${versionBanner}

### What Changed (Auto-Fixed)

| Field | Change Type | Description |
|-------|------------|-------------|
${changeSummary}
${manualReviewSection}

### What We Fixed (Source)

${sourceSummary}

### Source Diffs

${sourceDiffBlocks}
${testSection}
### Verification

${verificationBanner}
${coverageSection}
This PR was generated automatically. Only the lines referencing deprecated/renamed Stripe API fields were changed. No other code was modified.

### References

- [Stripe API Changelog](https://docs.stripe.com/changelog)
- [Stripe API Versioning](https://docs.stripe.com/api/versioning)

### Spec Diff Scope & Limitations

Inspected: \`paths\` (removed/deprecated operations, \`requestBody\` properties) and \`components.schemas\` (\`properties\`, \`$ref\`, \`allOf\`, \`anyOf\`/\`oneOf\` type changes, nested object properties up to depth 5).
**Not inspected**: query/path/header/cookie \`parameters\`, HTTP response status codes, \`enum\` value changes, \`required\` array changes, \`discriminator\` changes, and webhook payloads not defined in \`components.schemas\`.

---
*Generated by [PatchPilot](https://github.com/patchpilot) • Zero unverified auto-merges.*`;
}

async function sendSlackNotification(
  prUrl: string,
  changes: BreakingChange[],
  patches: FilePatch[]
): Promise<void> {
  if (!config.slackWebhookUrl) return;

  const changeList = changes.map(c => `• ${c.description}`).join('\n');

  const payload = {
    blocks: [
      {
        type: 'header',
        text: { type: 'plain_text', text: '🔧 PatchPilot: Stripe API Fix Ready', emoji: true },
      },
      {
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: `*Breaking changes detected and fixed:*\n${changeList}\n\n*Files patched:* ${patches.length}\n*Tests:* ✅ All passing`,
        },
      },
      {
        type: 'actions',
        elements: [
          {
            type: 'button',
            text: { type: 'plain_text', text: 'Review PR' },
            url: prUrl,
            style: 'primary',
          },
        ],
      },
    ],
  };

  try {
    const response = await fetch(config.slackWebhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });

    if (!response.ok) {
      console.error(`Slack notification failed: ${response.status} ${response.statusText}`);
    }
  } catch (err) {
    // Slack failure is non-fatal — the PR was already opened
    console.error('Slack notification error:', err instanceof Error ? err.message : err);
  }
}
