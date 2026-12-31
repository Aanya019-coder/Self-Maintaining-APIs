import { describe, it, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import {
  enqueueSnapshotChangesForAllRepos,
  getPendingRepoWork,
  processPendingRepoWork,
} from '../pipeline/tracker.js';
import type { PipelineResult } from '../types.js';

function createTestDb(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  db.exec(`
    CREATE TABLE spec_snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      hash TEXT NOT NULL UNIQUE,
      spec_version TEXT,
      fetched_at TEXT NOT NULL DEFAULT (datetime('now')),
      source_url TEXT NOT NULL
    );
    CREATE TABLE breaking_changes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      snapshot_id INTEGER NOT NULL REFERENCES spec_snapshots(id),
      change_type TEXT NOT NULL,
      api_path TEXT NOT NULL,
      method TEXT NOT NULL,
      field TEXT NOT NULL,
      old_value TEXT,
      new_value TEXT,
      description TEXT NOT NULL,
      changelog_url TEXT,
      detected_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE pipeline_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      status TEXT NOT NULL DEFAULT 'started',
      repo_url TEXT NOT NULL,
      changes_detected INTEGER NOT NULL DEFAULT 0,
      files_matched INTEGER NOT NULL DEFAULT 0,
      patches_generated INTEGER NOT NULL DEFAULT 0,
      tests_passed INTEGER,
      pr_opened INTEGER NOT NULL DEFAULT 0,
      started_at TEXT NOT NULL DEFAULT (datetime('now')),
      finished_at TEXT,
      error_message TEXT
    );
    CREATE TABLE repos (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      owner TEXT NOT NULL,
      name TEXT NOT NULL,
      clone_url TEXT NOT NULL,
      default_branch TEXT NOT NULL DEFAULT 'main',
      ai_consent INTEGER NOT NULL DEFAULT 0,
      added_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(owner, name)
    );
    CREATE TABLE repo_change_status (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      repo_id INTEGER NOT NULL REFERENCES repos(id),
      snapshot_id INTEGER NOT NULL REFERENCES spec_snapshots(id),
      change_id INTEGER NOT NULL REFERENCES breaking_changes(id),
      status TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      run_id INTEGER REFERENCES pipeline_runs(id),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(repo_id, change_id)
    );
  `);
  return db;
}

describe('repo_change_status tracker', () => {
  let db: Database.Database;
  let snapshotId: number;

  beforeEach(() => {
    db = createTestDb();
    const snap = db
      .prepare("INSERT INTO spec_snapshots (hash, spec_version, source_url) VALUES ('h1', '2024', 'https://example.com')")
      .run();
    snapshotId = Number(snap.lastInsertRowid);

    db.prepare(
      "INSERT INTO breaking_changes (snapshot_id, change_type, api_path, method, field, old_value, new_value, description) VALUES (?, 'field-renamed', '/v1/charges', 'POST', 'source', 'source', 'payment_method', 'source renamed')"
    ).run(snapshotId);

    db.prepare("INSERT INTO repos (owner, name, clone_url) VALUES ('org', 'repo-a', 'https://github.com/org/repo-a.git')").run();
    db.prepare("INSERT INTO repos (owner, name, clone_url) VALUES ('org', 'repo-b', 'https://github.com/org/repo-b.git')").run();
    db.prepare("INSERT INTO pipeline_runs (id, status, repo_url) VALUES (1, 'completed', 'https://github.com/org/repo-b')").run();
  });

  after(() => {
    db?.close();
  });

  it('enqueues pending work for every repo without duplicates', () => {
    const first = enqueueSnapshotChangesForAllRepos(db, snapshotId);
    const second = enqueueSnapshotChangesForAllRepos(db, snapshotId);
    assert.equal(first, 2);
    assert.equal(second, 0);
    assert.equal(getPendingRepoWork(db).length, 2);
  });

  it('does not skip repo-b when repo-a fails, and retries repo-a on next pass', async () => {
    enqueueSnapshotChangesForAllRepos(db, snapshotId);

    let repoAFail = true;
    const executed: string[] = [];

    const makeResult = (overrides: Partial<PipelineResult>): PipelineResult => ({
      runId: 1,
      changes: [],
      locations: [],
      patches: [],
      testsPassed: true,
      verificationStatus: 'verified',
      isDraft: false,
      prUrl: null,
      error: null,
      ...overrides,
    });

    // Pass 1: repo-a throws, repo-b succeeds
    const pass1 = await processPendingRepoWork(db, async (item) => {
      executed.push(item.name);
      if (item.name === 'repo-a' && repoAFail) {
        throw new Error('Transient network error');
      }
      return makeResult({});
    });

    assert.deepEqual(executed, ['repo-a', 'repo-b']);
    assert.equal(pass1.processed, 2);
    assert.equal(pass1.succeeded, 1);
    assert.equal(pass1.failed, 1);

    // Only repo-a should still be pending/retryable
    const pendingAfterPass1 = getPendingRepoWork(db);
    assert.equal(pendingAfterPass1.length, 1);
    assert.equal(pendingAfterPass1[0].name, 'repo-a');

    // Pass 2: repo-a retries and succeeds
    repoAFail = false;
    const pass2 = await processPendingRepoWork(db, async (item) => {
      executed.push(item.name);
      return makeResult({});
    });

    assert.equal(pass2.processed, 1);
    assert.equal(pass2.succeeded, 1);
    assert.equal(pass2.failed, 0);
    assert.equal(getPendingRepoWork(db).length, 0);
  });

  it('stops retrying after maxAttempts failures', async () => {
    enqueueSnapshotChangesForAllRepos(db, snapshotId);

    for (let i = 0; i < 3; i++) {
      await processPendingRepoWork(
        db,
        async () => ({
          runId: 1,
          changes: [],
          locations: [],
          patches: [],
          testsPassed: false,
          verificationStatus: 'failed',
          isDraft: false,
          prUrl: null,
          error: 'Tests failed',
        }),
        3
      );
    }

    assert.equal(getPendingRepoWork(db, 3).length, 0);
  });
});
