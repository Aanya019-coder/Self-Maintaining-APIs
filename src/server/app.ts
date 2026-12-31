import { timingSafeEqual } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import fastifyStatic from '@fastify/static';
import cron from 'node-cron';
import { join } from 'node:path';
import { config } from '../config.js';
import { getDb } from '../db/schema.js';
import { watchForChanges } from '../pipeline/watcher.js';
import { runPipeline, type RunOptions } from '../pipeline/runner.js';
import { enqueueSnapshotChangesForAllRepos, processPendingRepoWork } from '../pipeline/tracker.js';
import { verifyGitHubAppInstallation } from '../pipeline/github-auth.js';
import { isValidStripeApiVersion } from '../pipeline/version.js';
import type { PipelineResult } from '../types.js';

export interface ServerDeps {
  runPipelineFn?: (options: RunOptions) => Promise<PipelineResult>;
  verifyInstallationFn?: (owner: string, repo: string) => Promise<number>;
}

function isAuthorized(authHeader: string | undefined): boolean {
  if (!authHeader || !authHeader.startsWith('Bearer ')) return false;
  const token = authHeader.slice('Bearer '.length);
  const expected = config.apiSecret;
  if (token.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(token), Buffer.from(expected));
}

export async function buildApp(deps: ServerDeps = {}): Promise<FastifyInstance> {
  // Fail fast on server startup if required secrets are missing
  void config.apiSecret;
  void config.githubAppId;
  void config.githubAppPrivateKey;

  const runPipelineFn = deps.runPipelineFn ?? runPipeline;
  const verifyInstallationFn = deps.verifyInstallationFn ?? verifyGitHubAppInstallation;
  const app = Fastify({ logger: false });

  // Serve static landing page
  await app.register(fastifyStatic, {
    root: join(config.projectRoot, 'public'),
    prefix: '/',
  });

  // API routes
  app.get('/api/status', async () => {
    const db = getDb();
    const lastRun = db.prepare(
      'SELECT * FROM pipeline_runs ORDER BY started_at DESC LIMIT 1'
    ).get();
    const totalRuns = db.prepare('SELECT COUNT(*) as count FROM pipeline_runs').get() as { count: number };
    const totalPrs = db.prepare('SELECT COUNT(*) as count FROM pull_requests').get() as { count: number };
    const brokenPrs = db.prepare(
      "SELECT COUNT(*) as count FROM pipeline_runs WHERE tests_passed = 0 AND pr_opened = 1"
    ).get() as { count: number };

    return {
      status: 'healthy',
      lastRun,
      stats: {
        totalRuns: totalRuns.count,
        totalPrs: totalPrs.count,
        brokenPrs: brokenPrs.count,
      },
    };
  });

  app.get('/api/changes', async () => {
    const db = getDb();
    const changes = db.prepare(
      'SELECT * FROM breaking_changes ORDER BY detected_at DESC LIMIT 50'
    ).all();
    return { changes };
  });

  app.get('/api/runs', async () => {
    const db = getDb();
    const runs = db.prepare(
      'SELECT * FROM pipeline_runs ORDER BY started_at DESC LIMIT 20'
    ).all();
    return { runs };
  });

  app.get('/api/repos', async () => {
    const db = getDb();
    const repos = db.prepare('SELECT * FROM repos ORDER BY added_at DESC').all();
    return { repos };
  });

  app.post('/api/repos', async (request, reply) => {
    if (!isAuthorized(request.headers.authorization)) {
      return reply.status(401).send({ error: 'Unauthorized' });
    }

    const body = request.body as {
      owner?: string;
      name?: string;
      defaultBranch?: string;
      allowAi?: boolean;
    } | null;

    if (!body?.owner || !body?.name) {
      return reply.status(400).send({ error: 'Missing required fields: owner, name' });
    }

    try {
      await verifyInstallationFn(body.owner, body.name);
    } catch (err) {
      return reply.status(403).send({
        error: err instanceof Error ? err.message : `GitHub App is not installed on ${body.owner}/${body.name}`,
      });
    }

    const aiConsent = body.allowAi === true ? 1 : 0;
    const db = getDb();
    const cloneUrl = `https://github.com/${body.owner}/${body.name}.git`;
    db.prepare(`
      INSERT INTO repos (owner, name, clone_url, default_branch, ai_consent)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(owner, name) DO UPDATE SET
        default_branch = excluded.default_branch,
        ai_consent = excluded.ai_consent
    `).run(body.owner, body.name, cloneUrl, body.defaultBranch ?? 'main', aiConsent);

    return {
      owner: body.owner,
      name: body.name,
      defaultBranch: body.defaultBranch ?? 'main',
      allowAi: aiConsent === 1,
    };
  });

  app.post('/api/trigger', async (request, reply) => {
    // Mandatory Bearer token gate — prevents anonymous pipeline triggers
    if (!isAuthorized(request.headers.authorization)) {
      return reply.status(401).send({ error: 'Unauthorized' });
    }

    const body = request.body as Record<string, unknown> | null;
    if (!body || typeof body !== 'object') {
      return reply.status(400).send({ error: 'Invalid request body' });
    }

    if ('repoPath' in body) {
      return reply.status(400).send({ error: 'repoPath is not accepted by the HTTP API' });
    }

    const owner = typeof body.owner === 'string' ? body.owner : '';
    const repo = typeof body.repo === 'string' ? body.repo : '';
    const branch = typeof body.branch === 'string' ? body.branch : undefined;
    const useFixtures = typeof body.useFixtures === 'boolean' ? body.useFixtures : undefined;
    const stripeVersion = typeof body.stripeVersion === 'string' ? body.stripeVersion : undefined;

    if (!owner || !repo) {
      return reply.status(400).send({ error: 'Missing required fields: owner, repo' });
    }

    if (stripeVersion !== undefined && !isValidStripeApiVersion(stripeVersion)) {
      return reply.status(400).send({
        error: `Invalid stripeVersion "${stripeVersion}". Expected YYYY-MM-DD or YYYY-MM-DD.<release>.`,
      });
    }

    try {
      await verifyInstallationFn(owner, repo);
    } catch (err) {
      return reply.status(403).send({
        error: err instanceof Error ? err.message : `GitHub App is not installed on ${owner}/${repo}`,
      });
    }

    const db = getDb();
    const repoRow = db
      .prepare('SELECT ai_consent FROM repos WHERE owner = ? AND name = ?')
      .get(owner, repo) as { ai_consent: number } | undefined;

    if (!repoRow || repoRow.ai_consent !== 1) {
      return reply.status(403).send({
        error: `AI consent not granted for ${owner}/${repo}. Register the repo with allowAi: true first.`,
      });
    }

    // Run pipeline asynchronously — return immediately with run ID
    const run = db.prepare(
      "INSERT INTO pipeline_runs (status, repo_url) VALUES ('queued', ?)"
    ).run(`https://github.com/${owner}/${repo}`);
    const runId = Number(run.lastInsertRowid);

    // Fire and forget — client polls /api/runs for status (always clones from GitHub)
    runPipelineFn({
      owner,
      repo,
      baseBranch: branch,
      useFixtures,
      allowAi: true,
      stripeVersion,
      runId,
    }).catch(err => {
      console.error(`Pipeline run ${runId} failed:`, err);
    });

    return { runId, status: 'queued' };
  });

  return app;
}

export async function startServer(port: number): Promise<void> {
  const app = await buildApp();

  await app.listen({ port, host: '0.0.0.0' });
  console.log(`🚀 PatchPilot server running at http://localhost:${port}`);

  // Schedule periodic live Stripe spec polling
  const interval = Math.max(1, config.pollIntervalMinutes);
  const cronExpr = interval >= 60
    ? `0 */${Math.max(1, Math.floor(interval / 60))} * * *`
    : `*/${interval} * * * *`;

  cron.schedule(cronExpr, async () => {
    try {
      console.log('⏰ Scheduled spec check starting...');
      const db = getDb();
      const watchResult = await watchForChanges(false);

      if (watchResult.breakingChanges.length > 0 && watchResult.snapshotId !== undefined) {
        enqueueSnapshotChangesForAllRepos(db, watchResult.snapshotId);
      }

      // Process all pending and retryable failed (repo, change) items so no repo is skipped
      await processPendingRepoWork(db, (item) =>
        runPipeline({
          owner: item.owner,
          repo: item.name,
          baseBranch: item.defaultBranch,
          useFixtures: false,
          allowAi: item.aiConsent,
          changes: item.changes,
        })
      );
    } catch (err) {
      console.error('Scheduled poll failed:', err instanceof Error ? err.message : err);
    }
  });
}
