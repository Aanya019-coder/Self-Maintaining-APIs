import type Database from 'better-sqlite3';
import type { BreakingChange, PipelineResult } from '../types.js';

export interface RepoWorkItem {
  repoId: number;
  owner: string;
  name: string;
  defaultBranch: string;
  aiConsent: boolean;
  snapshotId: number;
  changeIds: number[];
  changes: BreakingChange[];
}

export const DEFAULT_MAX_ATTEMPTS = 3;

/**
 * Enqueues all breaking changes from a snapshot as 'pending' for every registered repo.
 * Uses INSERT OR IGNORE so existing statuses are preserved.
 */
export function enqueueSnapshotChangesForAllRepos(
  db: Database.Database,
  snapshotId: number
): number {
  const repos = db.prepare('SELECT id FROM repos').all() as { id: number }[];
  const changes = db
    .prepare('SELECT id FROM breaking_changes WHERE snapshot_id = ?')
    .all(snapshotId) as { id: number }[];

  if (repos.length === 0 || changes.length === 0) return 0;

  const insert = db.prepare(`
    INSERT OR IGNORE INTO repo_change_status (repo_id, snapshot_id, change_id, status, attempts)
    VALUES (?, ?, ?, 'pending', 0)
  `);

  let inserted = 0;
  const tx = db.transaction(() => {
    for (const repo of repos) {
      for (const change of changes) {
        const res = insert.run(repo.id, snapshotId, change.id);
        inserted += res.changes;
      }
    }
  });
  tx();

  return inserted;
}

/**
 * Returns pending or retryable failed changes grouped by repo.
 * Never skips a repo whose previous run failed (until maxAttempts is reached).
 */
export function getPendingRepoWork(
  db: Database.Database,
  maxAttempts: number = DEFAULT_MAX_ATTEMPTS
): RepoWorkItem[] {
  const rows = db
    .prepare(
      `
    SELECT
      rcs.repo_id,
      r.owner,
      r.name,
      r.default_branch,
      r.ai_consent,
      rcs.snapshot_id,
      rcs.change_id,
      bc.change_type,
      bc.api_path,
      bc.method,
      bc.field,
      bc.old_value,
      bc.new_value,
      bc.description,
      bc.changelog_url
    FROM repo_change_status rcs
    JOIN repos r ON r.id = rcs.repo_id
    JOIN breaking_changes bc ON bc.id = rcs.change_id
    WHERE rcs.status IN ('pending', 'failed')
      AND rcs.attempts < ?
    ORDER BY rcs.repo_id ASC, rcs.change_id ASC
  `
    )
    .all(maxAttempts) as {
    repo_id: number;
    owner: string;
    name: string;
    default_branch: string;
    ai_consent: number;
    snapshot_id: number;
    change_id: number;
    change_type: BreakingChange['type'];
    api_path: string;
    method: string;
    field: string;
    old_value: string | null;
    new_value: string | null;
    description: string;
    changelog_url: string | null;
  }[];

  const grouped = new Map<number, RepoWorkItem>();

  for (const row of rows) {
    let item = grouped.get(row.repo_id);
    if (!item) {
      item = {
        repoId: row.repo_id,
        owner: row.owner,
        name: row.name,
        defaultBranch: row.default_branch,
        aiConsent: row.ai_consent === 1,
        snapshotId: row.snapshot_id,
        changeIds: [],
        changes: [],
      };
      grouped.set(row.repo_id, item);
    }

    item.changeIds.push(row.change_id);
    item.changes.push({
      type: row.change_type,
      path: row.api_path,
      method: row.method,
      field: row.field,
      oldValue: row.old_value ?? '',
      newValue: row.new_value ?? '',
      description: row.description,
      changelogUrl: row.changelog_url ?? undefined,
    });
  }

  return [...grouped.values()];
}

export function markRepoChangesProcessing(
  db: Database.Database,
  repoId: number,
  changeIds: number[]
): void {
  const stmt = db.prepare(`
    UPDATE repo_change_status
    SET status = 'processing',
        attempts = attempts + 1,
        updated_at = datetime('now')
    WHERE repo_id = ? AND change_id = ?
  `);

  const tx = db.transaction(() => {
    for (const changeId of changeIds) {
      stmt.run(repoId, changeId);
    }
  });
  tx();
}

export function markRepoChangesResult(
  db: Database.Database,
  repoId: number,
  changeIds: number[],
  success: boolean,
  errorMessage: string | null,
  runId?: number
): void {
  const stmt = db.prepare(`
    UPDATE repo_change_status
    SET status = ?,
        last_error = ?,
        run_id = COALESCE(?, run_id),
        updated_at = datetime('now')
    WHERE repo_id = ? AND change_id = ?
  `);

  const status = success ? 'completed' : 'failed';
  const tx = db.transaction(() => {
    for (const changeId of changeIds) {
      stmt.run(status, errorMessage, runId ?? null, repoId, changeId);
    }
  });
  tx();
}

export type WorkExecutor = (item: RepoWorkItem) => Promise<PipelineResult>;

/**
 * Processes all pending/retryable repo work items sequentially.
 * If one repo throws or fails verification, marks it 'failed' and continues
 * to the remaining repos so no repo is skipped.
 */
export async function processPendingRepoWork(
  db: Database.Database,
  execute: WorkExecutor,
  maxAttempts: number = DEFAULT_MAX_ATTEMPTS
): Promise<{ processed: number; succeeded: number; failed: number }> {
  const items = getPendingRepoWork(db, maxAttempts);
  let succeeded = 0;
  let failed = 0;

  for (const item of items) {
    markRepoChangesProcessing(db, item.repoId, item.changeIds);
    try {
      const result = await execute(item);
      if (result.error || !result.testsPassed) {
        failed++;
        markRepoChangesResult(
          db,
          item.repoId,
          item.changeIds,
          false,
          result.error ?? 'Verification failed',
          result.runId
        );
      } else {
        succeeded++;
        markRepoChangesResult(db, item.repoId, item.changeIds, true, null, result.runId);
      }
    } catch (err) {
      failed++;
      const message = err instanceof Error ? err.message : String(err);
      markRepoChangesResult(db, item.repoId, item.changeIds, false, message);
    }
  }

  return { processed: items.length, succeeded, failed };
}
