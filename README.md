# ⚡ PatchPilot

**Self-Maintaining APIs** — Detects Stripe API breaking changes and auto-generates verified PRs to fix your code.

---

## How PatchPilot Works

PatchPilot runs a multi-stage pipeline (`watch → version check → match → fix → verify → notify`) orchestrated by [`runPipeline`](src/pipeline/runner.ts) and tracked in SQLite (`data/state.db`):

```
OpenAPI Spec (Live URL or Fixtures)
   │
   ▼
1. Watcher (src/pipeline/watcher.ts)
   │  Fetches spec, stores gzipped snapshot in data/specs/<hash>.json.gz,
   │  diffs against previous snapshot → BreakingChange[]
   ▼
2. Version Check (src/pipeline/version.ts)
   │  Detects Stripe SDK & pinned apiVersion; skips changes for older pinned
   │  versions; flags unknown versions without skipping
   ▼
3. Matcher (src/pipeline/matcher.ts)
   │  Excludes test files/helpers, requires AI consent + redacts secrets,
   │  then runs static grep + Qwen refinement → AffectedLocation[]
   ▼
4. Fixer (src/pipeline/fixer.ts)
   │  Requires AI consent + redacts secrets; prompts Qwen (up to 3 retries)
   │  for minimal source fixes (and co-located testPatch only) → FilePatch[]
   ▼
5. Verifier (src/pipeline/verifier.ts)
   │  Docker-isolated two-phase gate (fail-closed if Docker unavailable):
   │   • Step A: Lockfile install (--ignore-scripts, no secrets)
   │   • Step B: Tests (--network=none, CPU/memory/time limits, no secrets)
   │  Phase 1: Untouched original tests on patched source + V8 changed-line coverage
   │  Phase 2: AI-edited tests on patched source (only if Phase 1 fails)
   ▼
6. Notifier (src/pipeline/notifier.ts)
      GitHub App least-privilege PR (contents:write, pull_requests:write, metadata:read)
      • Original tests pass → Normal PR
      • Original tests fail & AI tests pass → Draft PR marked "NOT VERIFIED"
      • Updated tests fail or no tests → No PR
```

---

## Implemented Guarantees & Security

- **Containerized Verification**: Runs dependency installation from lockfiles (`package-lock.json` tested in real Docker containers; `pnpm`, `yarn`, `go`, `cargo`, and `pytest` plans are implemented but not container-tested) with `--ignore-scripts` and no secrets, then runs tests in a separate container with `--network=none`, `--cap-drop=ALL`, `--security-opt=no-new-privileges`, `--cpus`, `--memory`, and `TEST_TIMEOUT_MS` timeout. Fails closed if Docker is unavailable or no test suite exists.
- **Original Test Gate & Coverage Check**: Test files and helpers are excluded from `matcher.ts` and `sourcePatches`, so Phase 1 always runs untouched original tests against patched source code. For Node.js repos, `NODE_V8_COVERAGE` verifies that every changed non-comment line was executed; if tests never execute a changed line, the patch is not marked verified. AI-edited tests (`testPatch`) are separated in the PR body and only used to open a **draft PR** marked `NOT VERIFIED` (with original failure output) when original tests fail and updated tests pass.
- **Safe Migration Boundaries & Diff Scope**:
  - Inspected by [`watcher.ts`](src/pipeline/watcher.ts): `paths` (removed/deprecated operations, `requestBody` properties) and `components.schemas` (`properties`, `$ref`, `allOf`, `anyOf`/`oneOf` type changes, and nested object properties up to depth 5).
  - **Not inspected**: query/path/header/cookie `parameters`, HTTP response status codes, `enum` value changes, `required` array changes, `discriminator` changes, and webhook payloads not defined in `components.schemas`.
  - Only 1:1 field renames are auto-fixed; endpoint deprecations (e.g., `POST /v1/charges` → PaymentIntents), type changes, unclear renames, and structural removals (e.g., `default_source` → `invoice_settings.default_payment_method`) are flagged as **Needs Manual Review** and skipped by auto-fix.
- **Per-Repo & Change Tracking**: `repo_change_status` in SQLite tracks `(repo_id, change_id)` so failed runs retry (up to 3 attempts) and no repository is skipped.
- **Mandatory API Auth & No Local Path Exposure**: `API_SECRET` is required at startup (constant-time Bearer check) for `POST /api/repos` and `POST /api/trigger`. `repoPath` is rejected by the HTTP API; triggered runs shallow-clone from GitHub.
- **Least-Privilege GitHub App Auth**: Uses RS256 JWT + repo-scoped installation tokens (`contents: write`, `pull_requests: write`, `metadata: read`). Repo registration and triggers fail closed (`403`) if the GitHub App is not installed on the target repo.
- **AI Consent & Secret Redaction**: Requires `--allow-ai` (CLI) or per-repo `ai_consent` (server) before sending any code to Qwen, and redacts keys/tokens/private keys (`sk_live_...`, `whsec_...`, `ghp_...`, `AKIA...`, `Bearer ...`, PEM blocks, etc.) via [`redactSecrets`](src/pipeline/redact.ts).
- **No Auto-Merge**: The GitHub merge API is never called.

---

### Quick Start (Self-Hosted Beta)

#### 1. Read-Only Impact Report (No Secrets, GitHub App, or Docker Required)

If you just want to check a local repository against two Stripe OpenAPI versions:

```bash
git clone https://github.com/Aanya019-coder/Self-Maintaining-APIs.git
cd Self-Maintaining-APIs
npm install
npm run build

# Compare two published Stripe OpenAPI releases (or local spec JSON files)
node dist/cli/index.js report --repo ./demo-repo --from v2500 --to v2608
node dist/cli/index.js report --repo ./demo-repo --from fixtures/stripe-spec-old.json --to fixtures/stripe-spec-new.json
```

Pass `--allow-ai` (requires `QWEN_API_KEY` in `.env`) to refine static matches with Qwen after redacting in-file secrets.

#### 2. Full Auto-Fix & PR Setup (Docker + Qwen + GitHub App)

- **Node.js** `>= 22.0.0`
- **Docker** (daemon running; verification fails closed if unavailable)
- **Qwen API key** (`QWEN_API_KEY`, OpenAI-compatible endpoint such as OpenRouter, DashScope, or Ollama)
- **GitHub App** (`GITHUB_APP_ID` and `GITHUB_APP_PRIVATE_KEY`) with `Contents: Read & write`, `Pull requests: Read & write`, and `Metadata: Read-only`

```bash
cp .env.example .env
# Fill in QWEN_API_KEY, GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY, and API_SECRET in .env
npm run build
```

### Run Tests

```bash
# Unit + containerized integration tests
npm test

# Real Docker container integration tests only
npm run test:integration
```

### Run the Demo

```bash
# Runs the pipeline on ./demo-repo with fixture specs (--skip-pr)
node --env-file=.env dist/cli/index.js demo --allow-ai
```

---

## CLI Reference

| Command | Description |
|---------|-------------|
| `patchpilot report <repo-path> --from <spec> --to <spec> [--allow-ai]` | Read-only impact report (no GitHub App, `API_SECRET`, or Docker required) |
| `patchpilot watch [--fixtures]` | One-shot check for Stripe OpenAPI spec changes (live URL or fixtures) |
| `patchpilot scan <repo-path> [--fixtures] --allow-ai` | Scan a local repo for affected Stripe API usages |
| `patchpilot run [--repo <path>] --owner <gh-owner> --name <gh-repo> [--branch main] [--fixtures] [--skip-pr] --allow-ai` | Run the full pipeline (clones from GitHub if `--repo` is omitted) |
| `patchpilot demo [--skip-pr] [--allow-ai]` | Run the pipeline on `./demo-repo` with fixture specs |
| `patchpilot serve [--port 3000]` | Start the Fastify API server and `node-cron` spec poller |
| `patchpilot status` | Print total runs, total PRs, and latest run summary from SQLite |

---

## Web Server & API (`src/server/app.ts`)

Start the server:

```bash
npm run serve
# Open http://localhost:3000
```

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/api/status` | None | Health status, latest run, and aggregate counts |
| `GET` | `/api/changes` | None | Latest 50 detected `breaking_changes` |
| `GET` | `/api/runs` | None | Latest 20 `pipeline_runs` |
| `GET` | `/api/repos` | None | Registered repositories |
| `POST` | `/api/repos` | Bearer `API_SECRET` | Register a repo (`{ owner, name, defaultBranch?, allowAi? }`); requires GitHub App installation |
| `POST` | `/api/trigger` | Bearer `API_SECRET` | Queue an async run (`{ owner, repo, branch?, useFixtures? }`); requires GitHub App installation and per-repo `allowAi: true` |

---

## Configuration (`.env`)

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `QWEN_API_KEY` | Yes | — | API key for OpenAI-compatible Qwen endpoint |
| `QWEN_BASE_URL` | No | `https://dashscope-intl.aliyuncs.com/compatible-mode/v1` | OpenAI-compatible base URL (DashScope, OpenRouter, Ollama, etc.) |
| `QWEN_MODEL` | No | `qwen2.5-coder-32b-instruct` | Model name |
| `GITHUB_APP_ID` | Yes | — | GitHub App ID |
| `GITHUB_APP_PRIVATE_KEY` | Yes | — | GitHub App RSA private key (PEM, `\n`-escaped) |
| `API_SECRET` | Yes | — | Bearer token protecting `POST /api/trigger` and `POST /api/repos` |
| `SLACK_WEBHOOK_URL` | No | `null` | Slack incoming webhook for PR notifications |
| `STRIPE_SPEC_URL` | No | Stripe `spec3.json` raw URL | OpenAPI spec URL to monitor |
| `PORT` | No | `3000` | HTTP server port |
| `POLL_INTERVAL_MINUTES` | No | `60` | Spec polling interval in minutes |
| `TEST_TIMEOUT_MS` | No | `300000` | Container test timeout in milliseconds |

---

## Project Structure

```
src/
├── cli/index.ts          # Commander CLI entry point
├── config.ts             # Fail-fast environment configuration
├── types.ts              # Shared pipeline types & node-cron.d.ts
├── db/schema.ts          # SQLite schema (WAL mode, foreign keys)
├── pipeline/
│   ├── watcher.ts        # OpenAPI spec fetch, gzip snapshot cache, structural diff
│   ├── version.ts        # Stripe SDK & pinned apiVersion detection
│   ├── redact.ts         # In-file secret redaction
│   ├── llm.ts            # OpenAI-compatible Qwen client
│   ├── matcher.ts        # Consent-gated static grep + Qwen refinement
│   ├── fixer.ts          # Consent-gated Qwen patch generation + retry
│   ├── verifier.ts       # Docker-isolated lockfile install & two-phase test gate
│   ├── github-auth.ts    # GitHub App JWT & least-privilege installation tokens
│   ├── notifier.ts       # GitHub PR / draft PR creation + Slack webhook
│   ├── tracker.ts        # Per-repo & change status tracking + retries
│   └── runner.ts         # Pipeline orchestrator + simple-git shallow clone
├── server/app.ts         # Fastify API server + node-cron scheduler
└── __tests__/            # Unit & real-container integration tests
public/                   # Static dashboard & landing page
demo-repo/                # Sample Stripe Node.js app for demo runs
fixtures/                 # Historical Stripe OpenAPI spec excerpts
```

## License

MIT
