import { existsSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = join(__dirname, '..');

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    if (process.env.NODE_ENV === 'test') {
      return `mock-${name.toLowerCase()}`;
    }
    console.error(`FATAL: Missing required environment variable: ${name}`);
    console.error(`Copy .env.example to .env and fill in the required values.`);
    process.exit(1);
  }
  return value;
}

function optionalEnv(name: string, fallback: string): string {
  return process.env[name] || fallback;
}

function intEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = parseInt(raw, 10);
  if (Number.isNaN(parsed)) {
    console.error(`FATAL: Environment variable ${name} must be an integer, got: "${raw}"`);
    process.exit(1);
  }
  return parsed;
}

export const config = Object.freeze({
  get qwenApiKey(): string {
    return requireEnv('QWEN_API_KEY');
  },
  qwenBaseUrl: optionalEnv('QWEN_BASE_URL', 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1'),
  qwenModel: optionalEnv('QWEN_MODEL', 'qwen2.5-coder-32b-instruct'),
  get githubAppId(): string {
    return requireEnv('GITHUB_APP_ID');
  },
  get githubAppPrivateKey(): string {
    return requireEnv('GITHUB_APP_PRIVATE_KEY').replace(/\\n/g, '\n');
  },
  get apiSecret(): string {
    return requireEnv('API_SECRET');
  },

  slackWebhookUrl: process.env['SLACK_WEBHOOK_URL'] || null,

  stripeSpecUrl: optionalEnv(
    'STRIPE_SPEC_URL',
    'https://raw.githubusercontent.com/stripe/openapi/master/openapi/spec3.json'
  ),
  port: intEnv('PORT', 3000),
  pollIntervalMinutes: intEnv('POLL_INTERVAL_MINUTES', 60),
  testTimeoutMs: intEnv('TEST_TIMEOUT_MS', 300_000),

  projectRoot: PROJECT_ROOT,
  dataDir: join(PROJECT_ROOT, 'data'),
  fixturesDir: join(PROJECT_ROOT, 'fixtures'),
});

// Ensure data directory exists for SQLite DB
if (!existsSync(config.dataDir)) {
  mkdirSync(config.dataDir, { recursive: true });
}
