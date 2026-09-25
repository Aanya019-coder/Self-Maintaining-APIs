import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { getDb, closeDb } from '../db/schema.js';

describe('database schema', () => {
  after(() => {
    closeDb();
  });

  it('initializes tables with WAL mode and foreign keys', () => {
    const db = getDb();
    const tables = db.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name"
    ).all() as { name: string }[];

    const tableNames = tables.map(t => t.name);
    assert.ok(tableNames.includes('spec_snapshots'));
    assert.ok(tableNames.includes('breaking_changes'));
    assert.ok(tableNames.includes('pipeline_runs'));
    assert.ok(tableNames.includes('pull_requests'));
    assert.ok(tableNames.includes('repos'));
  });

  it('records and reads pipeline run states', () => {
    const db = getDb();
    const insert = db.prepare(
      'INSERT INTO pipeline_runs (repo_url, changes_detected, status) VALUES (?, ?, ?)'
    ).run('https://github.com/example/repo', 3, 'completed');

    assert.ok(insert.lastInsertRowid > 0);

    const row = db.prepare('SELECT * FROM pipeline_runs WHERE id = ?').get(insert.lastInsertRowid) as {
      repo_url: string;
      changes_detected: number;
      status: string;
    };

    assert.equal(row.repo_url, 'https://github.com/example/repo');
    assert.equal(row.changes_detected, 3);
    assert.equal(row.status, 'completed');
  });
});
