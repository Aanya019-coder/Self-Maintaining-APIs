import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from '../config.js';
import { getDb } from '../db/schema.js';
import { runPipeline } from '../pipeline/runner.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

export async function startServer(port: number): Promise<void> {
  const app = Fastify({ logger: true });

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

  app.post('/api/trigger', async (request, reply) => {
    // Bearer token gate — prevents anonymous pipeline triggers
    if (config.apiSecret) {
      const auth = request.headers.authorization;
      if (!auth || auth !== `Bearer ${config.apiSecret}`) {
        return reply.status(401).send({ error: 'Unauthorized' });
      }
    }

    const body = request.body as {
      repoPath: string;
      owner: string;
      repo: string;
      branch?: string;
      useFixtures?: boolean;
    };

    if (!body.repoPath || !body.owner || !body.repo) {
      return reply.status(400).send({ error: 'Missing required fields: repoPath, owner, repo' });
    }

    // Run pipeline asynchronously — return immediately with run ID
    const db = getDb();
    const run = db.prepare(
      "INSERT INTO pipeline_runs (status, repo_url) VALUES ('queued', ?)"
    ).run(`https://github.com/${body.owner}/${body.repo}`);
    const runId = Number(run.lastInsertRowid);

    // Fire and forget — client polls /api/runs for status
    runPipeline({
      repoPath: body.repoPath,
      owner: body.owner,
      repo: body.repo,
      baseBranch: body.branch,
      useFixtures: body.useFixtures,
    }).catch(err => {
      console.error(`Pipeline run ${runId} failed:`, err);
    });

    return { runId, status: 'queued' };
  });

  await app.listen({ port, host: '0.0.0.0' });
  console.log(`🚀 PatchPilot server running at http://localhost:${port}`);
}
