# voidlight

Fleet status on Cloudflare Workers: how my sites and pipelines are actually doing. Delivery metrics in DORA terms, supply-chain hygiene, voidflow adoption, uptime and domain expiry, served as one JSON document and a few shields.io badges, with push alerts over ntfy when something changes.

Failures are shown, not filtered. A red build that went green in 12 minutes is better evidence than a wall of green.

```
GET  /status.json         the latest snapshot (shape: src/schema.ts)
GET  /badge/<metric>      shields.io endpoint JSON
POST /ingest/spend        signed agent-spend summary (disabled unless configured)
POST /ingest/heartbeat    signed "alive" from a configured system (disabled unless configured)
```

Badges: `deploy-frequency`, `lead-time`, `change-failure-rate`, `time-to-restore`, `sha-pinned`, `voidflow`, `uptime`.

```md
![change failure rate](https://img.shields.io/endpoint?url=https://status.taraxvoid.com/badge/change-failure-rate)
```

Consumers: the [taraxvoid.com](https://taraxvoid.com/status) status page, the profile README and the voidflow README.

## Metrics

All delivery and supply-chain metrics cover a rolling window (`WINDOW_DAYS`, default 30). Durations are seconds in the JSON. `null` means "no data", never zero.

Each repository names one workflow (`workflow`, default `ci.yml`) as its pipeline: the one that validates and deploys. Only completed runs with a `success`, `failure`, `timed_out` or `startup_failure` conclusion count. `cancelled`, `skipped`, `neutral` and `action_required` say nothing about whether a change was good, so they count neither way.

| Metric | DORA | Definition |
| --- | --- | --- |
| Deploys, deploys/week | Deployment frequency | Green pipeline runs for pushes to the default branch. For a site that is a production deploy; for a library such as voidflow it is a change landing on `main` through the full pipeline. |
| Lead time (p50, p90) | Lead time for changes | Pull request opened → its deploy run finished green. Direct pushes have no PR and are left out. DORA's definition starts at the commit; PR-opened is the closest point the API gives reliably, and it is the slower of the two. |
| Change failure rate | Change failure rate | Failed default-branch pipeline runs ÷ all counted default-branch runs. This is the pipeline's view: a change that broke the build or the deploy. Production incidents with no red run are not captured yet (no incident source in Phase 1). |
| Time to restore (p50, p90) | Failed deployment recovery time | First failing default-branch run finished → next passing run finished. A streak still red at collection time is reported as `currentlyRed`, not as a duration, so it can't flatter the median. |
| CI duration (p50, p90) | | Wall-clock time of every counted pipeline run on any branch, start to finish. |
| Renovate merged, time open | | Renovate PRs merged in the window, and how long each was open. |
| SHA-pinned refs | | Third-party `uses:` refs in `.github/workflows` and `.github/actions` pinned to a full 40-character commit SHA. Local actions and `docker://` images are not counted. |
| zizmor, gitleaks findings | | Open code-scanning alerts from each tool. `null` until the pipeline uploads SARIF for that tool (today both run as blocking gates, so a green `main` means zero). |
| voidflow adoption | | Per consumer: every voidflow version referenced in workflows (`uses: taraxvoid/voidflow/...@<sha> # vX.Y.Z`, or a tag) and the `@taraxvoid/voidflow` pin in `package.json`, against voidflow's latest release. A consumer is current when every reference equals it. A range (`^0.12.3`) is reported by its floor with `packagePinned: false`. The badge names the version (`v0.13.1 - 6/8 current`). |
| Uptime (24h, 30d) | | Share of 5-minute probes answered below HTTP 400. Redirects are recorded, never followed. |
| Domain expiry | | Registration expiry from RDAP (via rdap.org), re-checked when over 20 hours old; a failed lookup keeps the last known date. TLS certificates are not tracked separately: every site's certificate is auto-renewed by its host, and an expired one fails the uptime probe. |

The definitions are pinned by unit tests in `test/`.

## Agent spend

`spend` in `/status.json` shows how coding-agent spend is contained, without dollar amounts:

| Field | Meaning |
| --- | --- |
| `tiers[].dayUsed`, `monthUsed` | Spend as a share of each agent tier's OpenRouter key limit (daily) and guardrail limit (monthly) |
| `allowlistsInSync` | Every guardrail's model allowlist matches the agent configs (rookery `spend.py plan` reports no changes) |
| `creditLow` | Prepaid credit is under the warning threshold; the balance itself is never sent |
| `cards` | Vendor virtual cards: how many are merchant-locked and capped, whether card caps cover the guardrail total, declines in 30 days; `null` until card data is published |
| `stale` | The summary is over 48 hours old |

voidlight never holds the OpenRouter management key or card credentials. rookery's `spend.py publish` computes the summary where those live and POSTs it here, signed with HMAC-SHA256 over `timestamp.body` (`X-Voidlight-Timestamp`, ms since epoch, and `X-Voidlight-Signature: sha256=<hex>`). Requests more than 5 minutes off are refused, so captured requests can't be replayed. The body is re-validated against an exact schema (`src/spend.ts`): an extra field, an amount, a key name or card detail is rejected with 422, not stored. Enable with `bunx wrangler secret put SPEND_INGEST_SECRET`; without it the endpoint is a 404.

## Alerts (ntfy)

Push notifications go to an [ntfy](https://ntfy.sh) topic, only on a change of state:

| Alert | When | Priority |
| --- | --- | --- |
| `<site> is down` / `is back up` | 2 failed probes in a row (10 minutes); recovery on the next good probe | urgent / default |
| `<repo>: default branch is red` / `back to green` | The hourly collection sees the pipeline go red or recover | high / default |
| `<domain> expires in N days` | Crossing 30, 14, 7 and 1 days left, once each per registration period | default, high at 7, urgent at 1 |
| `<system> stopped checking in` / `is checking in again` | A configured heartbeat source is silent for its window (default 15 minutes); recovery on the next beat | urgent / default |
| `voidlight data is stale` / `is fresh again` | The 5-minute cron finds the hourly snapshot over 3 hours old (two missed collections plus slack); recovery when a collection succeeds | high / default |

`/status.json` carries `stale: true` while that lasts, and every badge keeps its message but turns grey, so a README or portfolio badge stops implying the numbers are current within the 5-minute badge cache.

State lives in KV (`alerts:uptime`, `alerts:delivery`, `alerts:heartbeat`), one key per cron so they never overwrite each other. Private repositories and domains are alerted as "A private repo" / "A private domain", never by name: the ntfy server sees every message. Enable with `bunx wrangler secret put NTFY_URL` (e.g. `https://ntfy.sh/<unguessable-topic>`; anyone who knows a public ntfy.sh topic can read it) and, for a reserved topic, `NTFY_TOKEN`. Without `NTFY_URL` nothing is sent, but state still advances, so turning it on later doesn't replay old changes. An alert ntfy doesn't accept (an error status, a timeout, ntfy unreachable) is kept in that cron's held-queue key (up to the 20 newest) and sent first on the cron's next tick, so a "back up" never arrives without its "down". Slack is a best-effort second sink and is not retried.

## Routing: severity and attention windows

Every alert has a severity, and what happens to it depends on whether you are inside an attention window:

| Severity | Examples | Inside a window | Outside a window |
| --- | --- | --- | --- |
| `page` | a site is down, a heartbeat source stopped checking in | sent at once | sent at once |
| `notify` | default branch red, every recovery (back up, back to green, checking in again) | sent at once | held, sent when the window opens (several become one message) |
| `digest` | domain expiry warnings (30 and 14 days) | held, sent as one digest at most every 20 hours | held |

Severity comes from an alert's priority (urgent = page, high = notify, default = digest) unless the alert sets it. Every recovery is `notify`, so you hear that a problem is over without waiting for a digest.

- **No window configured, no change:** every alert is sent at once, as before, and nothing is held. Set `ATTENTION_WINDOW` (var or secret) to turn holding on: one window or an array of up to four, each `{"timezone":"America/Chicago","start":"08:00","end":"22:00","days":[1,2,3,4,5]}`. `days` is optional (0 = Sunday); `start` is inclusive, `end` exclusive, and a window can't cross midnight (use two windows).
- **A bad or removed window never loses an alert.** A malformed `ATTENTION_WINDOW` is logged and ignored, so alerts are delivered rather than silently held, and anything already held is released at once (as one message if several).
- **Held alerts live in KV, one queue per cron** (`alerts:held:uptime`, `alerts:held:delivery`; at most 50 each, digest items shed first), like every other alert-state key here, so the two crons never overwrite each other. A queue is flushed on the next tick of the cron that filled it: within five minutes for uptime and heartbeat alerts, and at the next hourly collection (minute 7) for GitHub and domain alerts.
- **Slack is an optional second sink** beside ntfy: `bunx wrangler secret put SLACK_WEBHOOK_URL` with an incoming-webhook URL. It must be `https://hooks.slack.com/services/...`; anything else is ignored. Slack gets exactly what ntfy gets, with the same rule that private repos, domains and services are never named.

## Heartbeats

For systems with nothing public to probe, such as the flock runner cluster: the system pushes a signed heartbeat every 5 minutes and voidlight alerts when the pushes stop. This is a dead-man's switch, so it works even when the system is down entirely and cannot report anything itself.

- Sources are config only: `HEARTBEATS` in `wrangler.jsonc` (named in `/status.json` and alerts) and the `PRIVATE_HEARTBEATS` secret (JSON array of `{"name":"flock","staleAfterMinutes":15}`; counted, never named). A beat from an unknown source is rejected with 422.
- Signed like the spend ingest (HMAC-SHA256 over `timestamp.body`, five-minute skew), but with its own secret, `HEARTBEAT_INGEST_SECRET`, so a cluster that can post heartbeats can't post spend. Unset, the endpoint is a 404.
- The body is exactly `{"version":1,"source":"<name>"}`. voidlight records its own receive time; the sender's clock only has to be within five minutes.
- A source never seen is unknown (`up: null`), not down, so enabling it before the sender exists doesn't page. After the first beat, silence pages. `staleAfterMinutes` must be 10 to 1440: the alert is evaluated on the 5-minute probe cron.
- `/status.json` gains `heartbeats` (`named[]` with `lastSeen` and `up`, plus `privateCount` and `privateDown`) only when sources are configured.

Sender: [`scripts/heartbeat.sh <url> <source>`](scripts/heartbeat.sh) with `HEARTBEAT_INGEST_SECRET` in the environment. It needs only `curl` and `openssl`, so it runs from a Kubernetes CronJob (every 5 minutes), cron or CI.

## Privacy and security

- **Private repositories are aggregate only.** They are listed in the `PRIVATE_REPOS` secret, not in `wrangler.jsonc`. They add to the totals and to `privateCount`; their names, branches, commit messages and SHAs never reach the output, warnings included. Only `PUBLIC_REPOS` are named.
- **Read-only credential.** `GITHUB_TOKEN` is a fine-grained PAT or GitHub App token with read-only Actions, Metadata, Contents, Pull requests and Code scanning alerts. No write scopes.
- **Private domains are aggregate only**, like private repositories: `PRIVATE_DOMAINS` names never reach `/status.json` or an alert.
- **No SSRF surface.** Uptime targets, domains and repositories come only from config (https only, names validated). No request parameter reaches GitHub or a probe; the public endpoints only read KV.
- **Cached, read-only endpoints.** `GET`/`HEAD` only, `Cache-Control: max-age=300`. The one write path, `/ingest/spend`, needs the shared secret and only accepts the fixed, amount-free schema above.

## How it runs

- Cron `7 * * * *`: collect from GitHub, write the snapshot to KV (`status:latest`) and today's rollup to D1 (`daily`).
- Cron `*/5 * * * *`: probe every target, store the result in D1 (`uptime_checks`, kept 35 days), and store the uptime section in KV (`status:uptime`), merged into `/status.json` and the badges when served. Only the hourly cron writes `status:latest`, so a long collection can't be overwritten by an uptime tick.
- Domains: on the hourly cron, at most once per 20 hours, one RDAP lookup per domain.
- Lead time needs one API call per deployed commit; results are cached in D1 (`pr_opened`), at most 60 new lookups per hour.

## Setup

```fish
bun install
bun test                    # metric definitions
bun run dev                 # wrangler dev --test-scheduled
curl "localhost:8787/__scheduled?cron=7+*+*+*+*"
```

Without `GITHUB_TOKEN` the collector runs unauthenticated (public repositories only, 60 requests/hour), which is enough for local work.

Production, once:

1. `bunx wrangler login`, then `bun run deploy`. KV and D1 are provisioned on that first deploy.
2. `bun run db:migrate:prod`.
3. `bunx wrangler secret put GITHUB_TOKEN`, optionally `ATTENTION_WINDOW` and `SLACK_WEBHOOK_URL` (see [Routing](#routing-severity-and-attention-windows)), `HEARTBEAT_INGEST_SECRET` and `PRIVATE_HEARTBEATS` (see [Heartbeats](#heartbeats)), `NTFY_URL` and `NTFY_TOKEN` (see [Alerts](#alerts-ntfy)), `PRIVATE_DOMAINS` (JSON array of domain names), `SPEND_INGEST_SECRET` (same value as rookery's `voidlight-ingest` keychain entry), and `bunx wrangler secret put PRIVATE_REPOS` with JSON like `[{"repo":"owner/name","workflow":"ci.yml"}]`.
4. Observability: create the `grafana-traces` and `grafana-logs` destinations in Cloudflare (Observability → Destinations) before the first deploy; `wrangler.jsonc` exports traces and logs there over OTLP. Set `persist: false` once data shows in Grafana.
5. GitHub: secret `CLOUDFLARE_API_TOKEN`, variable `CLOUDFLARE_ACCOUNT_ID`, environment `prod`. After that, CI deploys `main` and applies migrations first.

## Later (not Phase 1)

- Production incident source (uptime-correlated) for a change failure rate that sees past the pipeline.
- SARIF upload of zizmor and gitleaks results in voidflow, so findings are counted rather than gated.
- Alerting and per-site monthly reports. (Logs and traces already go to Grafana Cloud over OTLP; Sentry can join as another destination.)
