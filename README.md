# Forge

A TypeScript personal fleet command center and AI usage tracker — combining machine monitoring, live agent workload activity, a distributed job queue, storage monitoring, subscription quotas, and multi-harness token tracking for Claude Code, Codex, Pi, [Grok Build](https://github.com/xai-org/grok-build), Muse, Cursor, and Google Antigravity.

Effect 4 powers the CLI, collection engine, HTTP/RPC transport, and SQLite persistence. The SvelteKit 3 dashboard and CLI share typed Effect RPC contracts. [Alchemy](https://alchemy.run) deploys the dashboard either as a self-hosted Bun service or to Cloudflare. Vite+ manages the development toolchain, linting, and formatting. Bun runs the server, tests, and standalone macOS/Linux/Windows CLI builds.

## Upstream Attribution

Forge is forked from Ben Davis's open-source [`davis7dotsh/token-tracker`](https://github.com/davis7dotsh/token-tracker) project and preserves its complete git history, multi-harness collection & accounting engine, Effect 4 RPC contracts, pricing engine, and third-party notices in [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md).

## Setup

Use [Vite+](https://viteplus.dev/guide/) with Bun 1.4.2 (selected by `packageManager`):

```sh
bun install --frozen-lockfile
bun run dev
```

Open http://localhost:5173. For the production dashboard:

```sh
bun run build
HOST=127.0.0.1 PORT=8787 bun run start
```

### Dashboard Views

- **`/` (Machines)** — Personal fleet overview: live machine status, resource telemetry, and active agent workloads.
- **`/activity` (Activity)** — Live stream of active and queued workloads across the fleet with filters, logs, and trace links.
- **`/queue` (Forge Queue)** — Distributed job queue and compute load balancer across machines and worker concurrency slots.
- **`/storage` (Storage)** — Mounted volume utilization and warning/critical capacity alerts across fleet machines.
- **`/tokens` (Tokens)** — Full multi-harness token usage workbench: headline totals against the previous period, trend charts coloured by model, device, project, provider, or harness, breakdowns, and session explorer. Bookmarked `/usage` links permanently redirect (`308`) to `/tokens` with all query parameters preserved.
- **`/settings` (Settings)** — General preferences, Model Pricing rules & LiteLLM catalog, connected Devices, Data sources & Cursor import, and About diagnostics.

The interface is dark-first by default, with persistent System, Light, and Dark theme overrides synced across the top navigation bar and Settings (`forge-theme` in `localStorage`, with automatic read fallback to legacy `token-tracker-theme`).

## Environment Variables (`FORGE_*` with `TOKEN_TRACKER_*` Fallback)

All Forge environment variables accept a `FORGE_*` name first and fall back to the legacy `TOKEN_TRACKER_*` name for seamless drop-in compatibility with existing configurations:

| Variable                        | Legacy Fallback                         | Purpose                                                                                                                                       |
| ------------------------------- | --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `FORGE_DATA_DIR`                | `TOKEN_TRACKER_DATA_DIR`                | Server SQLite (`usage.sqlite`), pairing secret, and `pricing-state.json` directory (default: `${XDG_DATA_HOME:-~/.local/share}/forge`)        |
| `FORGE_CONFIG_DIR`              | `TOKEN_TRACKER_CONFIG_DIR`              | CLI device identity, connection credentials, and checkpoints (default: `${XDG_CONFIG_HOME:-~/.config}/forge` or `%APPDATA%\forge` on Windows) |
| `FORGE_PAIRING_SECRET`          | `TOKEN_TRACKER_PAIRING_SECRET`          | Hub pairing & pricing-admin secret (at least 16 characters)                                                                                   |
| `FORGE_DASHBOARD_PASSCODE`      | `TOKEN_TRACKER_DASHBOARD_PASSCODE`      | Dashboard passcode (16–1024 characters; required on Cloudflare)                                                                               |
| `FORGE_DOWNLOAD_DIR`            | `TOKEN_TRACKER_DOWNLOAD_DIR`            | Directory served by `/downloads/[file]` (allows `forge-*` and legacy `token-tracker-*` artifacts)                                             |
| `FORGE_T3_DATA_DIR`             | `TOKEN_TRACKER_T3_DATA_DIR`             | Override T3 Code userdata directory (default: `~/.t3/userdata`)                                                                               |
| `FORGE_T3_URL`                  | `TOKEN_TRACKER_T3_URL`                  | Override T3 Code web base URL (default: `https://app.t3.codes`)                                                                               |
| `FORGE_TRACES_URL`              | `TOKEN_TRACKER_TRACES_URL`              | Optional ClickHouse HTTP(S) endpoint for self-hosted trace ingestion                                                                          |
| `FORGE_TRACES_USER`             | `TOKEN_TRACKER_TRACES_USER`             | ClickHouse read-only user (default: `agent_reader`)                                                                                           |
| `FORGE_TRACES_PASSWORD_FILE`    | `TOKEN_TRACKER_TRACES_PASSWORD_FILE`    | File containing ClickHouse read-only password                                                                                                 |
| `FORGE_TRACES_SINCE`            | `TOKEN_TRACKER_TRACES_SINCE`            | ISO cutover instant for trace mode                                                                                                            |
| `FORGE_TRACES_INTERVAL_MINUTES` | `TOKEN_TRACKER_TRACES_INTERVAL_MINUTES` | Trace pull interval in minutes (0.5–1440, default: `5`)                                                                                       |
| `FORGE_TRACES_PROJECTS`         | `TOKEN_TRACKER_TRACES_PROJECTS`         | Optional JSON file mapping `{ machine, path, repository }`                                                                                    |

## CLI & Standalone Binaries

The CLI is exposed as `forge` (with a `token-tracker` alias in `package.json`):

```sh
bun run cli --help
bun run cli check --range 7d
bun run cli check --days 14 --project .
bun run cli check --range all --harness codex,pi --json
```

Pair a machine and enable scheduled background sync:

```sh
export FORGE_PAIRING_SECRET='the-secret-from-your-dashboard-machine'
bun run cli connect https://forge.example.ts.net:10007
unset FORGE_PAIRING_SECRET

bun run cli sync                 # One push
bun run cli sync --watch         # Repeated foreground pushes
bun run cli status --json        # Connection/checkpoint status
bun run cli disconnect           # Remove credentials and scheduled job
```

Build standalone native CLI binaries (`dist/forge` or cross-compiled `dist/forge-<platform>-<arch>`):

```sh
bun run build:cli
./dist/forge --help
./dist/forge check --range 30d

bun run build:cli bun-linux-x64
bun run build:cli bun-linux-arm64
bun run build:cli bun-darwin-x64
bun run build:cli bun-darwin-arm64
bun run build:cli bun-windows-x64
bun run build:cli bun-windows-arm64
```

## Deploy

Alchemy manages both self-hosted and Cloudflare targets from this repository:

- **Self-hosted Bun service (`alchemy.local.ts`, stack `ForgeLocal`)**: `bun run deploy:local` builds the dashboard, installs it in `${XDG_DATA_HOME:-~/.local/share}/forge-dashboard`, and runs it as `forge-dashboard.service` (systemd on Linux) or `com.lamarcreates.forge-dashboard` (LaunchAgent on macOS).
- **Cloudflare Workers + Durable Object (`alchemy.run.ts`, stack `Forge`)**: `bun run deploy:cloud` deploys the SvelteKit Dashboard Worker bound to the SQLite Durable Object Hub Worker with `FORGE_DASHBOARD_PASSCODE` and `FORGE_PAIRING_SECRET`.

To migrate an existing hub's history into another hub:

```sh
FORGE_PAIRING_SECRET='the-new-hub-secret' bun scripts/migrate-hub.ts ~/.local/share/forge https://your-dashboard.workers.dev
```

## Sources and Calculations

| Harness     | Default log locations                                                                                                                 | Override              |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------- | --------------------- |
| Claude Code | `~/.claude/projects/**/*.jsonl`; also XDG Claude projects when present                                                                | `CLAUDE_CONFIG_DIR`   |
| Codex       | `~/.codex/sessions/**/*.jsonl`, `~/.codex/archived_sessions/**/*.jsonl`                                                               | `CODEX_HOME`          |
| Pi          | `~/.pi/agent/sessions/**/*.jsonl`                                                                                                     | `PI_CODING_AGENT_DIR` |
| Grok Build  | `~/.grok/sessions/**/usage.json`; legacy `updates.jsonl` fallback                                                                     | `GROK_HOME`           |
| Muse        | Session JSONL logs under `~/.local/share/muse/sessions` (or `$XDG_DATA_HOME`)                                                         | `MUSE_HOME`           |
| Antigravity | `~/.gemini/antigravity/conversations/*.db`, `~/.gemini/antigravity-cli/conversations/*.db`, T3 ACP profile databases                  | `ANTIGRAVITY_HOME`    |
| Cursor      | Local personal billing CSV import (`forge cursor import`) or Cloud Agents API snapshot (`forge cursor connect` / `forge cursor sync`) | `FORGE_CONFIG_DIR`    |

## Verification and Structure

```sh
bun run format:check  # Oxfmt check (including Svelte components)
bun run lint          # Oxlint with type-aware rules and TypeScript checks
bun run check         # svelte-kit sync + vp check + svelte-check --tsgo
bun run test          # bun test tests
bun run build         # Production SvelteKit build
bun run build:cli     # Standalone native Forge CLI binary
```

- `src/lib/server/usage`: multi-harness collection, accounting, pricing engine, repository identity, and aggregation.
- `src/lib/shared`: validated domain schemas and Effect RPC contracts.
- `src/lib/server/rpc`: SQLite persistence (`usage.sqlite`), pairing, downloads, and HTTP/RPC handlers.
- `src/lib/client`: scoped RPC client, URL/cache helpers, and shared chart/format logic.
- `src/lib/ui`: Effect UI components, queries, commands, shared atoms, and Forge shell chrome.
- `src/cli`: Effect commands, configuration, incremental sync, and OS scheduler integration.
- `src/routes`: SvelteKit 3 routes (`/`, `/activity`, `/queue`, `/storage`, `/tokens`, `/usage`, `/settings/*`, `/login`, `/logout`, `/rpc`, `/api/health`, `/downloads/[file]`).
- `src/lib/server/host`: `#hub` request handler for Bun (`bun.ts`) and Cloudflare (`cloudflare.ts`).
- `src/cloud`: Cloudflare Hub Worker and SQLite Durable Object.
- `src/deploy`: Alchemy resource installing the self-hosted dashboard service.
