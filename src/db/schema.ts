import Database from 'better-sqlite3';
import { join } from 'node:path';
import { config } from '../config.js';

const DB_PATH = join(config.dataDir, 'state.db');

let db: Database.Database | null = null;

export function getDb(): Database.Database {
  if (db) return db;

  db = new Database(DB_PATH);
  // WAL mode for better concurrent read performance
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');

  initSchema(db);
  return db;
}

function initSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS spec_snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      hash TEXT NOT NULL UNIQUE,
      spec_version TEXT,
      fetched_at TEXT NOT NULL DEFAULT (datetime('now')),
      source_url TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS breaking_changes (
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

    CREATE TABLE IF NOT EXISTS pipeline_runs (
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

    CREATE TABLE IF NOT EXISTS pull_requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id INTEGER NOT NULL REFERENCES pipeline_runs(id),
      repo_url TEXT NOT NULL,
      pr_number INTEGER NOT NULL,
      pr_url TEXT NOT NULL,
      branch_name TEXT NOT NULL,
      title TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      merged_at TEXT
    );

    CREATE TABLE IF NOT EXISTS repos (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      owner TEXT NOT NULL,
      name TEXT NOT NULL,
      clone_url TEXT NOT NULL,
      default_branch TEXT NOT NULL DEFAULT 'main',
      ai_consent INTEGER NOT NULL DEFAULT 0,
      added_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(owner, name)
    );

    CREATE TABLE IF NOT EXISTS repo_change_status (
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

  // Migrate existing repos tables that predate ai_consent
  const repoCols = db.prepare('PRAGMA table_info(repos)').all() as { name: string }[];
  if (!repoCols.some((c) => c.name === 'ai_consent')) {
    db.exec('ALTER TABLE repos ADD COLUMN ai_consent INTEGER NOT NULL DEFAULT 0');
  }
}

export function closeDb(): void {
  if (db) {
    db.close();
    db = null;
  }
}
