# PatchPilot Codebase Guide

## What PatchPilot Does (in 5 Lines)

1. PatchPilot compares two Stripe OpenAPI spec files (or fetches the latest live spec) to find breaking API changes.
2. In read-only `report` mode, it scans a local codebase for those changes without needing Docker, AI keys, or GitHub credentials.
3. In `run` or `demo` mode (with `--allow-ai`), it redacts secrets, asks a Qwen AI model to locate and patch auto-fixable renames, and optionally updates co-located tests.
4. Before opening any PR, it copies the repo into isolated Docker containers: first installing dependencies with `--ignore-scripts`, then running tests with `--network=none`.
5. If original tests pass (and changed lines ran), it opens a normal PR; if original tests fail but AI-updated tests pass, it opens a `NOT VERIFIED` draft PR; otherwise it opens no PR.

---

## Every Tracked File in This Repository

### Root & Configuration Files

| File | Job | Main Functions / Exports | Inputs | Outputs | Used By |
|---|---|---|---|---|---|
| `package.json` | Defines project name, Node `>=22.0.0`, npm scripts (`build`, `test`, `serve`, `demo`), and dependencies | N/A (JSON manifest) | N/A | Package metadata & scripts | `npm`, Node.js |
| `package-lock.json` | Generated npm lockfile pinning exact dependency versions | N/A (generated JSON) | `npm install` | Exact dependency tree | `npm ci` |
| `tsconfig.json` | TypeScript compiler settings (`src/` → `dist/`, `Node16` modules, `strict: true`) | N/A (JSON config) | `src/**/*.ts` | Compiled JS/d.ts in `dist/` | `tsc` (`npm run build`) |
| `.env.example` | Template showing required and optional environment variables | N/A (env template) | N/A | Reference for `.env` | Developers / self-hosters |
| `.gitignore` | Prevents committing `.env`, `*.key`, `*.secret.*`, `dist/`, `node_modules/`, `data/` | N/A (ignore rules) | N/A | Git ignore list | `git` |
| `README.md` | Project documentation, quick start, CLI/API reference | N/A (Markdown) | N/A | Human docs | Users / developers |

### Core Source Files (`src/`)

| File | Job | Main Functions / Exports | Inputs | Outputs | Used By |
|---|---|---|---|---|---|
| `src/types.ts` | Defines all TypeScript interfaces shared across pipeline stages | `BreakingChange`, `StripeVersionInfo`, `AffectedLocation`, `FilePatch`, `VerificationStatus`, `LineCoverageStatus`, `ChangedLineStatus`, `PipelineResult`, `VerificationResult` | N/A | Type definitions | Almost all files in `src/` |
| `src/types/node-cron.d.ts` | Minimal TypeScript declaration for `node-cron` | `ScheduledTask`, `schedule()` | Cron string + callback | `ScheduledTask` | `src/server/app.ts` |
| `src/config.ts` | Reads environment variables; exits with code 1 if required secrets are missing outside `NODE_ENV=test`; creates `data/` | `config` (frozen object with getters for `qwenApiKey`, `githubAppId`, `githubAppPrivateKey`, `apiSecret`) | `process.env` | Validated `config` object | `watcher.ts`, `llm.ts`, `github-auth.ts`, `notifier.ts`, `verifier.ts`, `server/app.ts`, `db/schema.ts`, `cli/index.ts` |
| `src/db/schema.ts` | Opens SQLite DB (`data/state.db`) in WAL mode with foreign keys and creates 6 tables | `getDb()`, `closeDb()` | `config.dataDir` | `Database.Database` instance | `watcher.ts`, `runner.ts`, `notifier.ts`, `server/app.ts`, `cli/index.ts`, `tracker.ts` |
| `src/cli/index.ts` | CLI entry point built with `commander` | Commands: `watch`, `scan`, `run`, `report`, `demo`, `serve`, `status` | CLI args & flags | Console output & exit code | `bin` (`patchpilot`) & `npm` scripts |
| `src/server/app.ts` | Fastify HTTP server, static file host for `public/`, Bearer auth, and `node-cron` spec poller | `buildApp()`, `startServer()`, `isAuthorized()` | HTTP requests, `API_SECRET`, `POLL_INTERVAL_MINUTES` | JSON API responses, static files, queued runs | `cli/index.ts` (`serve`), `server.test.ts` |

### Pipeline Stage Files (`src/pipeline/`)

| File | Job | Main Functions / Exports | Inputs | Outputs | Used By |
|---|---|---|---|---|---|
| `src/pipeline/watcher.ts` | Fetches live Stripe OpenAPI spec (or reads fixtures), caches gzipped specs in `data/specs/`, diffs specs, saves snapshots & changes to SQLite | `watchForChanges()`, `diffSpecs()`, `describeSchemaType()` | `useFixtures` boolean or two spec objects | `SpecDiffResult`, `BreakingChange[]` | `runner.ts`, `report.ts`, `cli/index.ts`, `server/app.ts`, `watcher.test.ts` |
| `src/pipeline/version.ts` | Detects Stripe SDK language/version and pinned `apiVersion` in code; validates `--stripe-version`; filters out changes older than pinned version | `detectStripeVersion()`, `isValidStripeApiVersion()`, `filterChangesForRepo()` | `repoPath`, `BreakingChange[]`, optional `providedVersion` | `StripeVersionInfo`, `VersionFilterResult` | `runner.ts`, `report.ts`, `cli/index.ts`, `server/app.ts`, `version.test.ts` |
| `src/pipeline/test-files.ts` | Identifies test files and test helper paths across JS/TS, Python, Go, Ruby, Java | `isTestFile()` | Relative file path | `boolean` | `matcher.ts`, `fixer.ts`, `verifier.ts`, `report.ts` |
| `src/pipeline/redact.ts` | Replaces secrets (Stripe keys, webhook secrets, GitHub tokens, AWS keys, Google keys, Bearer tokens, PEM keys, assigned secrets) with `[REDACTED:<LABEL>]` | `redactSecrets()` | Source code string | Redacted string | `matcher.ts`, `fixer.ts`, `redact.test.ts` |
| `src/pipeline/llm.ts` | OpenAI-compatible HTTP client for Qwen chat completions | `createQwenClient()`, `LlmClient` | Prompt string, `config.qwenApiKey`, `config.qwenBaseUrl`, `config.qwenModel` | Model response text | `matcher.ts`, `fixer.ts` |
| `src/pipeline/matcher.ts` | Scans non-test source files for affected code; resolves Stripe SDK calls to endpoints (`scanChangesInFiles`); runs `staticGrep` + Qwen refinement (`matchAffectedCode`) | `matchAffectedCode()`, `scanChangesInFiles()`, `resolveStripeSdkCall()`, `buildSearchTerms()`, `getFieldSearchTerms()`, `collectCodeFiles()`, `staticGrep()`, `parseMatcherJsonResponse()` | `repoPath`, `BreakingChange[]`, `MatchOptions` | `AffectedLocation[]` or `ScannedMatches` | `runner.ts`, `report.ts`, `cli/index.ts`, `consent.test.ts`, `matcher.test.ts` |
| `src/pipeline/fixer.ts` | Prompts Qwen (up to 3 attempts) to generate minimal patches for auto-fixable source files and optional co-located test files | `generateFixes()` | `repoPath`, `BreakingChange[]`, `AffectedLocation[]`, `FixOptions` | `FilePatch[]` | `runner.ts`, `consent.test.ts` |
| `src/pipeline/verifier.ts` | Runs two-phase verification in isolated Docker containers (lockfile install with `--ignore-scripts`, then tests with `--network=none` + V8 coverage) | `verifyPatches()`, `buildDockerRunArgs()`, `detectContainerPlan()`, `getChangedLineNumbers()`, `collectExecutedLines()`, `buildChangedLineStatuses()`, `findUnexecutedChangedLines()` | `repoPath`, `FilePatch[]`, `VerifyOptions` | `VerificationResult` | `runner.ts`, `verifier.test.ts`, `verifier.integration.test.ts` |
| `src/pipeline/github-auth.ts` | Signs RS256 JWTs for the GitHub App and exchanges them for repo-scoped installation tokens (`contents: write`, `pull_requests: write`, `metadata: read`) | `createAppJwt()`, `verifyGitHubAppInstallation()`, `getInstallationToken()`, `LEAST_PRIVILEGE_PERMISSIONS` | `owner`, `repo`, `config.githubAppId`, `config.githubAppPrivateKey` | Installation ID or scoped GitHub token | `runner.ts`, `notifier.ts`, `server/app.ts`, `github-auth.test.ts` |
| `src/pipeline/notifier.ts` | Creates branch, commits patches, opens normal or `NOT VERIFIED` draft PR on GitHub, records PR in SQLite, optionally posts to Slack | `openPullRequest()`, `buildPrBody()` | `NotifyOptions` (repo, changes, patches, verification, version context, `runId`) | GitHub PR URL | `runner.ts`, `notifier.test.ts`, `version.test.ts` |
| `src/pipeline/tracker.ts` | Tracks `(repo_id, change_id)` work in SQLite so failed runs retry up to 3 times without skipping other repos | `enqueueSnapshotChangesForAllRepos()`, `getPendingRepoWork()`, `markRepoChangesProcessing()`, `markRepoChangesResult()`, `processPendingRepoWork()` | `db`, `snapshotId`, `WorkExecutor` | Pending `RepoWorkItem[]`, summary counts | `server/app.ts`, `tracker.test.ts` |
| `src/pipeline/runner.ts` | Orchestrates `watch → version → match → fix → verify → notify`, shallow-clones from GitHub if `--repo` is omitted, logs run state in SQLite | `runPipeline()`, `RunOptions` | `RunOptions` | `PipelineResult` | `cli/index.ts`, `server/app.ts` |
| `src/pipeline/report.ts` | Read-only impact report: loads two specs, diffs them, filters by Stripe version, scans code (`scanChangesInFiles` or `matchAffectedCode` if `allowAi`), groups results | `runReport()`, `loadStripeSpec()`, `UNINSPECTED_SPEC_AREAS` | `ReportOptions` (`repoPath`, `from`, `to`, `allowAi`, `stripeVersion`) | `ReportResult` | `cli/index.ts`, `report.test.ts` |

### Website Files (`public/`), Demo Repo (`demo-repo/`), Fixtures (`fixtures/`), and Tests (`src/__tests__/`)

| Group / File | Job | Notes |
|---|---|---|
| `public/index.html`, `public/styles.css`, `public/app.js` | Static web UI served at `/` by Fastify (`@fastify/static`) | `app.js` fetches `/api/status` to update status text and broken PR count |
| `demo-repo/package.json`, `demo-repo/package-lock.json` | Sample Node.js app manifest (`stripe: ^17.0.0`, `npm test` runs `node --test tests/*.test.js` with `STRIPE_SECRET_KEY=sk_test_demo`) | Used by `demo` command and Docker integration tests |
| `demo-repo/src/customers.js`, `payments.js`, `webhooks.js` | Sample Stripe code with historical deprecated patterns (`account_balance`, `default_source`, `source`, `invoice.date`) | Target source files for `demo` and `report` |
| `demo-repo/tests/customers.test.js`, `payments.test.js`, `webhooks.test.js` | Unit tests for `demo-repo/src/*` using mocked Stripe client objects | Executed inside Docker during `demo` and `verifier.integration.test.ts` |
| `fixtures/stripe-spec-old.json`, `fixtures/stripe-spec-new.json` | Excerpted OpenAPI 3.0 specs (`2022-11-15` → `2024-04-10`) for offline testing | Used by `--fixtures` in `watch`, `scan`, `run`, `demo`, and tests |
| `src/__tests__/*.test.ts` (14 files) | Node built-in test runner suites (`config`, `consent`, `db`, `github-auth`, `matcher`, `notifier`, `redact`, `report`, `server`, `tracker`, `verifier`, `verifier.integration`, `version`, `watcher`) | Run via `npm test` (`NODE_ENV=test node --test dist/**/*.test.js`) |

---

## How the Files Connect

```
  CLI (src/cli/index.ts)                 HTTP Server (src/server/app.ts)
   │  watch, scan, run, report,           │  GET /api/{status,changes,runs,repos}
   │  demo, serve, status                 │  POST /api/{repos,trigger} (Bearer API_SECRET)
   │                                      │  node-cron ──► tracker.ts
   ├───────────────┬──────────────────────┘
   │               ▼
   │         runner.ts (runPipeline) ──► github-auth.ts (clone if no --repo)
   │           │
   │           ├──► 1. watcher.ts (watchForChanges / diffSpecs) ──► SQLite (data/state.db)
   │           ├──► 1.5 version.ts (detectStripeVersion / filterChangesForRepo)
   │           ├──► 2. matcher.ts (matchAffectedCode) ──► redact.ts + llm.ts (Qwen)
   │           ├──► 3. fixer.ts (generateFixes) ────────► redact.ts + llm.ts (Qwen)
   │           ├──► 4. verifier.ts (verifyPatches) ─────► Docker (install + --network=none tests + V8 cov)
   │           └──► 5. notifier.ts (openPullRequest) ───► github-auth.ts + GitHub API + Slack
   │
   └── report (read-only) ──► report.ts (runReport)
                                ├──► watcher.ts (diffSpecs)
                                ├──► version.ts (detectStripeVersion / filterChangesForRepo)
                                └──► matcher.ts (scanChangesInFiles, or matchAffectedCode if --allow-ai)
```

---

## How Web Pages, CSS, JavaScript, API Routes, and Database Connect

1. **Static files (`public/`)**: When `patchpilot serve` runs (`src/cli/index.ts:313-317`), `startServer` in `src/server/app.ts:210-214` registers `@fastify/static` serving `public/` at `/`.
   - `public/index.html` loads `public/styles.css` and `public/app.js`.
   - `public/app.js` calls `fetch('/api/status')` to display run stats in the UI if the server is running.
2. **Read-only API routes (no auth required)** in `src/server/app.ts:44-89`:
   - `GET /api/status` queries `pipeline_runs` and `pull_requests` in SQLite (`data/state.db`).
   - `GET /api/changes` returns up to 50 rows from `breaking_changes`.
   - `GET /api/runs` returns up to 20 rows from `pipeline_runs`.
   - `GET /api/repos` returns all rows from `repos`.
3. **Authenticated API routes (Bearer `API_SECRET` required)** in `src/server/app.ts:91-206`:
   - `POST /api/repos`: validates `owner` and `name`, calls `verifyInstallationFn` (`github-auth.ts`) to confirm the GitHub App is installed (`403` if not), and upserts into `repos` with `ai_consent` (`0` or `1`).
   - `POST /api/trigger`: rejects `repoPath` (`400`), validates optional `stripeVersion` (`400`), checks GitHub App installation (`403`), checks `repos.ai_consent === 1` (`403`), inserts a `queued` row into `pipeline_runs`, and calls `runPipeline(...)` asynchronously.
4. **SQLite tables (`src/db/schema.ts:21-92`)**:
   - `spec_snapshots`: SHA-256 hash and `spec_version` of seen OpenAPI specs.
   - `breaking_changes`: individual changes linked to `snapshot_id`.
   - `pipeline_runs`: status, repo URL, counts (`changes_detected`, `files_matched`, `patches_generated`, `tests_passed`, `pr_opened`), timestamps, `error_message`.
   - `pull_requests`: opened PR number, URL, branch name, title, linked to `run_id`.
   - `repos`: registered GitHub repos and per-repo `ai_consent`.
   - `repo_change_status`: `(repo_id, change_id)` tracking (`pending`, `processing`, `completed`, `failed`, `attempts`, `last_error`) used by `src/pipeline/tracker.ts`.

---

## What Each Command Does (Step by Step)

1. **`patchpilot report [repo-path] --from <spec> --to <spec> [--repo <path>] [--allow-ai] [--stripe-version <ver>]`** (`src/cli/index.ts:163-253`, `src/pipeline/report.ts:81-199`)
   - Validates `--stripe-version` if given (`version.ts:154-164`).
   - Loads both specs from local JSON files or `https://raw.githubusercontent.com/stripe/openapi/<tag>/openapi/spec3.json`.
   - Diffs the specs with `diffSpecs` (`watcher.ts:171-257`).
   - Detects Stripe SDK / pinned `apiVersion` in the target repo (`detectStripeVersion`) and filters changes (`filterChangesForRepo`).
   - Collects non-test source files (`collectCodeFiles` + `!isTestFile`).
   - Without `--allow-ai`: runs deterministic `scanChangesInFiles` (`matcher.ts:171-311`) to find confirmed endpoint+field matches and indirect `possibleMatches`.
   - With `--allow-ai`: runs `matchAffectedCode` (static grep + secret redaction + Qwen refinement).
   - Prints grouped results (`Found in your code`, `Possible matches`, `No match found`, `Could not be searched`, and `Not inspected by spec diff`). Never modifies files, never runs Docker, never opens PRs.

2. **`patchpilot watch [--fixtures]`** (`src/cli/index.ts:14-32`)
   - Calls `watchForChanges(opts.fixtures)`.
   - Fetches `STRIPE_SPEC_URL` (or loads `fixtures/stripe-spec-old.json` & `new.json`), diffs against the last saved spec snapshot in `data/specs/` + `data/state.db`, saves new breaking changes to SQLite, and prints them.

3. **`patchpilot scan <repo-path> [--fixtures] [--allow-ai]`** (`src/cli/index.ts:34-73`)
   - Calls `watchForChanges(opts.fixtures)`.
   - Calls `matchAffectedCode(absPath, changes, { allowAi })`. Fails if `--allow-ai` is omitted.

4. **`patchpilot run --owner <owner> --name <name> [--repo <path>] [--branch main] [--fixtures] [--skip-pr] [--allow-ai] [--stripe-version <ver>]`** (`src/cli/index.ts:75-161`, `src/pipeline/runner.ts:33-331`)
   - If `--repo` is omitted, gets a scoped GitHub App installation token and shallow-clones the repo into a temp directory.
   - Runs Stage 1 (`watchForChanges`), Stage 1.5 (`detectStripeVersion` + `filterChangesForRepo`), Stage 2 (`matchAffectedCode`, requires `--allow-ai`), Stage 3 (`generateFixes` on auto-fixable changes only), Stage 4 (`verifyPatches` in Docker), and Stage 5 (`openPullRequest` unless `--skip-pr`).
   - Prints summary counts, test status, changed-line coverage, and PR URL.

5. **`patchpilot demo [--skip-pr] [--allow-ai]`** (`src/cli/index.ts:255-311`)
   - Runs `runPipeline` on `./demo-repo` with `useFixtures: true` and `skipPr: true` (by default).

6. **`patchpilot serve [--port 3000]`** (`src/cli/index.ts:313-318`, `src/server/app.ts:208-244`)
   - Requires `API_SECRET`, `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY` at startup.
   - Starts Fastify on `0.0.0.0:<port>` and schedules `node-cron` every `POLL_INTERVAL_MINUTES` to watch live Stripe specs and process all registered repos via `tracker.ts`.

7. **`patchpilot status`** (`src/cli/index.ts:320-345`)
   - Queries `pipeline_runs` and `pull_requests` in SQLite and prints total runs, total PRs, and latest run info.

---

## Every Number, Status, and Label You Can See

| Output Label / Status | Where Calculated (File & Line) | How It Is Calculated | What It Does NOT Prove |
|---|---|---|---|
| `Spec versions: X → Y` | `src/pipeline/report.ts:94-95` | Reads `info.version` from old and new OpenAPI JSON (falls back to `--from` / `--to` arg). | Does not prove your Stripe account uses those versions. |
| `Searched: N source file(s) for M applicable change(s)` | `src/pipeline/report.ts:112-116`, `src/pipeline/matcher.ts:313-331` | `N` = non-test files with supported extensions (`.ts,.js,.tsx,.jsx,.mjs,.cjs,.py,.rb,.go,.java`) under 100KB, excluding `.env`/keys/ignored dirs. `M` = changes left after `filterChangesForRepo`. | Does not search files >100KB, non-listed extensions, or uninspected spec areas. |
| `Stripe API ver: unknown (changes not skipped)` | `src/pipeline/version.ts:199-214`, `src/cli/index.ts:151,197` | Shown when `detectStripeVersion` finds no unambiguous `apiVersion`/`api_version`/`APIVersion` literal and no `--stripe-version` was passed. | Does not mean your account has no pinned version on Stripe's dashboard. |
| `Stripe API ver: CONFLICT` | `src/pipeline/version.ts:193-201`, `src/cli/index.ts:149,195` | Shown when code pins one version and user passes a different `--stripe-version`; skips 0 changes. | Does not resolve which version is active in production. |
| `[needs manual review]` | `src/pipeline/watcher.ts:44,264-268,325-341` | `true` for all changes except `field-renamed` entries in `VERIFIED_DIRECT_RENAMES` (`POST:/v1/customers:account_balance->balance`, `Customer:account_balance->balance`, `Invoice:date->created`). | Does not list every migration step; human must read Stripe's docs. |
| `Found in your code` | `src/pipeline/report.ts:127-163`, `src/pipeline/matcher.ts:171-311` | Without `--allow-ai`: request changes require exact `stripe.<res>.<act>(...)` endpoint match + field name on that call; `SCHEMA` changes match field name outside SDK calls. With `--allow-ai`: Qwen-filtered `AffectedLocation[]`. | Static/AI match does not guarantee runtime reachability or business-logic impact. |
| `Possible matches (indirect references, call unresolved)` | `src/pipeline/matcher.ts:276-303`, `src/cli/index.ts:217-224` | Field name appeared on a line where no `stripe.*.*(...)` call was active (e.g. a function parameter), deduplicated once per line. | Does not prove the variable actually flows to the affected Stripe endpoint. |
| `No match found: K change(s)` | `src/pipeline/report.ts:149-162` | Applicable changes with searchable terms that had 0 matches in `Found in your code`. | **Never means the repo is safe** — dynamic property access, wrappers, or uninspected spec areas may still be affected. |
| `Could not be searched` | `src/pipeline/report.ts:138-140,152-154,166-168` | Changes with no searchable identifier > 2 chars, or repos with 0 non-test source files. | Means those changes were not checked at all. |
| `Original tests: passed / failed` | `src/pipeline/verifier.ts:59-81`, `src/cli/index.ts:128-130` | Phase 1 runs untouched original tests in Docker (`--network=none`) against patched source code. | Passing original tests may only test mocks (as in `demo-repo`), not live Stripe APIs. |
| `AI-updated tests: not needed / passed / failed / none` | `src/pipeline/verifier.ts:106-143`, `src/cli/index.ts:131-137` | Phase 2 runs only if Phase 1 fails and `testPatches` exist. | Passing AI-updated tests does **not** prove the fix preserves original intent (opens `DRAFT PR: NOT VERIFIED`). |
| `Verification case: verified / unverified-draft / failed` | `src/pipeline/verifier.ts:48-143` | `verified` = Phase 1 passed (+ changed lines executed for Node); `unverified-draft` = Phase 1 failed, Phase 2 passed; `failed` = Phase 2 failed or no tests/Docker. | `verified` still depends on the quality of your test suite. |
| Changed-line labels (`executed by original tests (passed/failed)`, `executed only by AI-updated tests (passed/failed)`, `not run`, `not checked`) | `src/pipeline/verifier.ts:547-609` | Computed from Node `NODE_V8_COVERAGE` byte-offset ranges mapped to changed non-comment lines. Removed lines and non-Node runs without coverage are always `not checked`. | **Running a line in tests does not prove it is correct.** |

---

## One Example Followed End-to-End (`account_balance` → `balance`)

1. **Stripe change detected (`src/pipeline/watcher.ts`)**:
   - In `fixtures/stripe-spec-old.json` (`2022-11-15`), `POST /v1/customers` has `account_balance`. In `fixtures/stripe-spec-new.json` (`2024-04-10`), it has `balance`.
   - `diffSpecs` (`watcher.ts:319-339`) detects a rename and checks `VERIFIED_DIRECT_RENAMES` (`watcher.ts:264-268`), which includes `POST:/v1/customers:account_balance->balance`, so `needsManualReview` is `false`.
2. **In `report` (`patchpilot report --repo ./demo-repo --from fixtures/stripe-spec-old.json --to fixtures/stripe-spec-new.json`)**:
   - `detectStripeVersion` sees `stripe: ^17.0.0` in `demo-repo/package.json` and `pinnedApiVersion: null`, so `versionUnknown: true` and no changes are skipped.
   - `scanChangesInFiles` resolves `client.customers.create(...)` / `account_balance` and reports `src/customers.js:12` under `Found in your code` with `[not checked]`.
3. **In `run` / `demo` (`patchpilot demo --allow-ai`)**:
   - `matchAffectedCode` finds `src/customers.js` and `src/webhooks.js` (`invoice.date`).
   - `generateFixes` asks Qwen to patch `src/customers.js` (`account_balance` → `balance`) and its co-located test `tests/customers.test.js`.
   - `verifyPatches` Phase 1 runs untouched `demo-repo/tests/` in Docker (`node:22-alpine`, `--network=none`). Because `tests/customers.test.js` asserts `capturedParams.account_balance === 5000`, Phase 1 **fails**.
   - Phase 2 applies `testPatches` (`tests/customers.test.js`) and runs Docker tests again. Phase 2 **passes**, returning `status: 'unverified-draft'`.
   - `openPullRequest` (when `--skip-pr` is false) opens a **draft PR** titled `[NOT VERIFIED] 🔧 PatchPilot: Fix Stripe API breaking changes` with the original failure output, separated AI-edited test diffs, and `[executed only by AI-updated tests (passed)]` line coverage.

---

## What Is Broken, Unused, or Untested

- **Unused dependencies in `package.json`**: `@google/generative-ai` (`package.json:22`) and `openapi-diff` (`package.json:29`) are installed in `package.json` but never imported in `src/`. PatchPilot uses `fetch` to call Qwen (`llm.ts`) and its own `diffSpecs` (`watcher.ts`).
- **Two different matchers between `report` and `run`**: `report` without `--allow-ai` uses `scanChangesInFiles` (exact SDK endpoint + field matching + `possibleMatches`), whereas `run`, `scan`, and `report --allow-ai` call `matchAffectedCode` (`staticGrep` + Qwen LLM), which does not produce `possibleMatches`.
- **Non-Node Docker verification plans are untested**: `detectContainerPlan` (`verifier.ts:399-463`) has branches for `pnpm`, `yarn`, `go`, `cargo`, and `pytest`, but only `npm` (`package-lock.json`) is tested in `verifier.integration.test.ts`. Non-Node languages also do not produce `NODE_V8_COVERAGE`, so changed-line coverage shows `not checked`.
- **Untested live external calls in `npm test`**:
  - `src/cli/index.ts` CLI argument parsing has no automated test suite.
  - Live Qwen HTTP calls (`llm.ts`), live GitHub PR creation (`notifier.ts`), live Slack webhooks (`notifier.ts`), and the `node-cron` scheduler (`server/app.ts`) are not exercised by `npm test` (unit tests use mocks).
- **`demo-repo` tests use mocks**: `demo-repo/tests/*.test.js` pass mocked `stripe` objects, so passing tests only prove mock expectations match, not that live Stripe API calls succeed.
- **`public/` landing page was outdated**: Before Part 2, `public/index.html` and `public/app.js` claimed Gemini 2.5 Flash, AST node mapping, YC Fall 2026, and hardcoded simulated demo outputs.
