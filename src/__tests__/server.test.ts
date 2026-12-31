import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { buildApp } from '../server/app.js';
import { config } from '../config.js';
import type { RunOptions } from '../pipeline/runner.js';

describe('HTTP API security (API_SECRET & no repoPath)', () => {
  let receivedOptions: RunOptions | null = null;

  it('rejects POST /api/trigger without Authorization header (401)', async () => {
    const app = await buildApp();
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/api/trigger',
        payload: { owner: 'org', repo: 'app' },
      });
      assert.equal(res.statusCode, 401);
    } finally {
      await app.close();
    }
  });

  it('rejects POST /api/repos with wrong Bearer token (401)', async () => {
    const app = await buildApp();
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/api/repos',
        headers: { authorization: 'Bearer wrong-secret' },
        payload: { owner: 'org', name: 'app' },
      });
      assert.equal(res.statusCode, 401);
    } finally {
      await app.close();
    }
  });

  it('rejects POST /api/trigger when repoPath is supplied (400)', async () => {
    const app = await buildApp();
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/api/trigger',
        headers: { authorization: `Bearer ${config.apiSecret}` },
        payload: { owner: 'org', repo: 'app', repoPath: '/etc' },
      });
      assert.equal(res.statusCode, 400);
      assert.match(res.body, /repoPath is not accepted/);
    } finally {
      await app.close();
    }
  });

  it('rejects POST /api/repos when GitHub App is not installed on repo (403)', async () => {
    const app = await buildApp({
      verifyInstallationFn: async (owner, repo) => {
        throw new Error(`GitHub App is not installed on ${owner}/${repo}`);
      },
    });
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/api/repos',
        headers: { authorization: `Bearer ${config.apiSecret}` },
        payload: { owner: 'org', name: 'uninstalled-repo' },
      });
      assert.equal(res.statusCode, 403);
      assert.match(res.body, /not installed/);
    } finally {
      await app.close();
    }
  });

  it('rejects POST /api/trigger when GitHub App is not installed on repo (403)', async () => {
    const app = await buildApp({
      verifyInstallationFn: async (owner, repo) => {
        throw new Error(`GitHub App is not installed on ${owner}/${repo}`);
      },
    });
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/api/trigger',
        headers: { authorization: `Bearer ${config.apiSecret}` },
        payload: { owner: 'org', repo: 'uninstalled-repo' },
      });
      assert.equal(res.statusCode, 403);
      assert.match(res.body, /not installed/);
    } finally {
      await app.close();
    }
  });

  it('rejects POST /api/trigger when per-repo AI consent is not granted (403)', async () => {
    const app = await buildApp({
      verifyInstallationFn: async () => 999,
    });
    try {
      await app.inject({
        method: 'POST',
        url: '/api/repos',
        headers: { authorization: `Bearer ${config.apiSecret}` },
        payload: { owner: 'org', name: 'no-consent-repo', allowAi: false },
      });

      const res = await app.inject({
        method: 'POST',
        url: '/api/trigger',
        headers: { authorization: `Bearer ${config.apiSecret}` },
        payload: { owner: 'org', repo: 'no-consent-repo' },
      });
      assert.equal(res.statusCode, 403);
      assert.match(res.body, /AI consent not granted/);
    } finally {
      await app.close();
    }
  });

  it('queues a run with valid API_SECRET, installed GitHub App, and per-repo AI consent, passing no repoPath', async () => {
    const app = await buildApp({
      verifyInstallationFn: async () => 999,
      runPipelineFn: async (opts) => {
        receivedOptions = opts;
        return {
          runId: opts.runId ?? 1,
          changes: [],
          locations: [],
          patches: [],
          testsPassed: true,
          verificationStatus: 'verified',
          isDraft: false,
          prUrl: null,
          error: null,
        };
      },
    });
    try {
      const reg = await app.inject({
        method: 'POST',
        url: '/api/repos',
        headers: { authorization: `Bearer ${config.apiSecret}` },
        payload: { owner: 'org', name: 'app', allowAi: true },
      });
      assert.equal(reg.statusCode, 200);

      const res = await app.inject({
        method: 'POST',
        url: '/api/trigger',
        headers: { authorization: `Bearer ${config.apiSecret}` },
        payload: { owner: 'org', repo: 'app', stripeVersion: '2024-06-20' },
      });
      assert.equal(res.statusCode, 200);
      const json = res.json() as { runId: number; status: string };
      assert.equal(json.status, 'queued');
      assert.ok(json.runId > 0);
      assert.ok(receivedOptions);
      assert.equal(receivedOptions.repoPath, undefined);
      assert.equal(receivedOptions.allowAi, true);
      assert.equal(receivedOptions.stripeVersion, '2024-06-20');
      assert.equal(receivedOptions.owner, 'org');
      assert.equal(receivedOptions.repo, 'app');
    } finally {
      await app.close();
    }
  });

  it('rejects POST /api/trigger with invalid stripeVersion (400)', async () => {
    const app = await buildApp({
      verifyInstallationFn: async () => 999,
    });
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/api/trigger',
        headers: { authorization: `Bearer ${config.apiSecret}` },
        payload: { owner: 'org', repo: 'app', stripeVersion: 'invalid-version' },
      });
      assert.equal(res.statusCode, 400);
      assert.match(res.body, /Invalid stripeVersion/);
    } finally {
      await app.close();
    }
  });

  after(() => {
    // Ensure config.apiSecret is required and non-empty
    assert.ok(typeof config.apiSecret === 'string' && config.apiSecret.length > 0);
  });
});
