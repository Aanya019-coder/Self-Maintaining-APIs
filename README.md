# ⚡ PatchPilot

**Self-Maintaining APIs** — Detects API breaking changes and auto-generates verified PRs to fix your code.

> Built for [YC Fall 2026 RFS: Self-Maintaining APIs](https://www.ycombinator.com/rfs)

## What It Does

When Stripe (or any API vendor) ships a breaking change, PatchPilot:

1. **Watches** the vendor's OpenAPI spec for diffs
2. **Matches** your codebase for affected usages
3. **Fixes** the code with a tightly scoped LLM prompt
4. **Verifies** the fix against your existing test suite
5. **Opens a PR** with a plain-English explanation

Zero broken PRs, ever. If tests fail, the PR is never opened.

## Quick Start

### Prerequisites

- Node.js 22+
- A Gemini API key ([get one](https://makersuite.google.com/app/apikey))
- A GitHub PAT with `repo` and `read:org` scopes

### Setup

```bash
git clone https://github.com/patchpilot/patchpilot.git
cd patchpilot
npm install
cp .env.example .env
# Fill in your API keys in .env
npm run build
```

### Run the Demo

```bash
# Run the full pipeline against the included demo repo
# with historical Stripe breaking changes
node --env-file=.env dist/cli/index.js demo
```

### CLI Commands

| Command | Description |
|---------|-------------|
| `patchpilot watch` | Check for Stripe spec changes (one-shot) |
| `patchpilot watch --fixtures` | Diff the included historical spec fixtures |
| `patchpilot scan <path>` | Scan a repo for affected Stripe API usages |
| `patchpilot run --repo <path> --owner <gh-owner> --name <gh-repo>` | Full pipeline → PR |
| `patchpilot demo` | Demo run with historical breaking changes |
| `patchpilot serve` | Start web server + landing page |

### Web Server

```bash
node --env-file=.env dist/cli/index.js serve --port 3000
# Open http://localhost:3000
```

## Architecture

```
src/
├── cli/index.ts          # CLI entry point (commander)
├── config.ts             # Validated env loading (fail-fast)
├── types.ts              # Shared pipeline types
├── db/schema.ts          # SQLite schema + init
├── pipeline/
│   ├── watcher.ts        # OpenAPI spec diff + change classification
│   ├── matcher.ts        # Repo scanner (static grep + LLM refinement)
│   ├── fixer.ts          # LLM code fix generation (3-attempt retry)
│   ├── verifier.ts       # Sandboxed test runner gate
│   ├── notifier.ts       # GitHub PR creation + Slack webhook
│   └── runner.ts         # Pipeline orchestrator
├── server/app.ts         # Fastify API server
public/                   # Landing page (HTML/CSS/JS)
demo-repo/                # Sample Stripe integration for demo
fixtures/                 # Historical OpenAPI spec excerpts
```

## Security

- **Secrets**: Loaded from env vars only. Process exits on missing required vars.
- **Repo access**: Shallow clone to temp dir, deleted after each run.
- **No auto-merge**: The merge API is not called anywhere in the codebase.
- **Sandboxed tests**: `execFile` (not `exec`), hard timeout, isolated temp dir.
- **LLM boundaries**: Only affected files sent. `.env` and secret files stripped.
- **API protection**: `POST /api/trigger` requires Bearer token.

## Required GitHub Token Scopes

| Scope | Why |
|-------|-----|
| `repo` | Push branches, open PRs |
| `read:org` | Verify repo membership |

No admin, delete, or merge scopes needed.

## License

MIT
