# Engage Module — Documentation Index

The Engage module is the social engagement system (discover → reply → track) for
X and Reddit. This is the entry point to all Engage docs.

## Documents

| Doc | Audience | What's in it |
|-----|----------|--------------|
| [`prd.md`](../../../aisee-dev-workspace/prd/engage-prd.md) | Product | Requirements, goals, scope of the Engage module. |
| [`tech-design.md`](../../../aisee-dev-workspace/architecture/engage-tech-design.md) | **Dev** | Architecture, the 5 Prisma models, Temporal workflows, scan/reply/metrics design. The authoritative engineering reference. |
| [`api.md`](./api.md) | Dev / Integrators | All `/engage/*` REST endpoints with request/response shapes. |
| [`../operation-plan-api.md`](../operation-plan-api.md) | Dev / Integrators | `POST /projects/{projectId}/operation-plans` and `GET /operation-plans/{id}` request/response contracts. |
| [`config-response-reference.md`](./config-response-reference.md) | Dev / Frontend | Field-by-field reference for `GET /engage/config` — plan limits, usage, reply credits, scan timing. |
| [`reply-metrics-reference.md`](./reply-metrics-reference.md) | **Dev / Frontend** | Field-by-field reference for the `post.metrics` object on `/engage/sent` — the platform key matrix (X / Reddit / HN / Dev.to / fallback), how each key is derived, `visibility` semantics, and why an all-zero object usually means "never synced". |
| [`startup-checklist.md`](./startup-checklist.md) | **Ops** | Cold-start & upgrade deployment, env vars, Prisma schema push, Temporal workflow registration, smoke test. |
| [`scripts.md`](./scripts.md) | **Ops / Dev** | Runbook for the 10 maintenance scripts, grouped by scenario (scanning, metrics repair, data-ticks). |
| [`sync-metrics-script.md`](./sync-metrics-script.md) | Ops | Detailed output walkthrough for `engage-sync-metrics.ts`. |
| [`reddit-loid-waf-bypass.md`](./reddit-loid-waf-bypass.md) | Dev | How Reddit public-JSON reads clear the anti-bot WAF (the `loid` cookie). |
| [`reddit-egress-rollout.md`](./reddit-egress-rollout.md) | Ops/Dev | Cross-repo rollout for the Reddit egress hardening (breaker, parked posts, extension fallback) + what the 2026-09 outage actually was. |
| [`reddit-metrics-sync-todo.md`](./reddit-metrics-sync-todo.md) | Dev | Open TODOs on Reddit metrics syncing. |
| [`opportunity-content-rendering.md`](./opportunity-content-rendering.md) | **Dev / Frontend** | What `postContent` / `mediaUrls` hold, and the rules every client MUST follow to render them — never `innerHTML`, how to linkify URLs / `@mentions` / `#hashtags` per platform, attachment layout. Includes the open frontend gaps. |
| [`extension-reply-outcome-protocol.md`](./extension-reply-outcome-protocol.md) | **Dev / Frontend** | How an in-browser reply reports what happened across `aisee-app` / `aisee-browser-extension` / `postiz-app`: sequence diagrams for publish-trigger, reply success, retryable failure, unconfirmed send and re-entry; the `state` x `lastError` semantics; the attempt-flag verdict table (which failures may be retried and which would double-post); and the `aisee-app` code still to adopt. |
| [`x-tab-only-migration.md`](./x-tab-only-migration.md) | **Dev / Ops** | Migration plan: every remaining server-side X API read, what the extension's browser-tab path already covers, and the order to retire them. Includes the switches that turn the server-side X scan off. |
| [`author-followers-null.md`](./author-followers-null.md) | Dev | Why `authorFollowers` was null on every X row — three independent causes, two fixed, one open. |
| [`reference-post-generation.md`](./reference-post-generation.md) | **Dev** | Backend implemented, frontend not built: generate + save an original `Post` (account-less DRAFT) from a user-picked Engage opportunity as reference. `Post.referenceOpportunityId` + `settings.referenceOpportunity` attribution, single `POST /opportunities/:id/generate-post` call, output-side anti-plagiarism gate, dedicated billing subtype. |
| [`write-path-limits.md`](./write-path-limits.md) | **Dev / Ops** | What bounds how much a subscriber can write: the per-org ingest ceiling (`engage_ingest_quota`) and its formula, a coverage matrix over every write path (ingest / reply / draft / post), the entitlement invariants, and the open gaps (free unlimited post drafts, unmetered reference-post generation, per-replica throttling). |
| [`../project-scoped-post-engage-design.md`](../../../aisee-dev-workspace/architecture/project-scoped-post-engage-design.md) | **Dev** | Postiz implementation requirements for project isolation, shared-scan fan-out, reply arbitration, quotas, APIs, UI, and migration. |
| [`../aisee-live-geo-growth-plan.md`](../../../aisee-dev-workspace/prd/aisee-live-geo-growth-plan.md) | Dev / Integrators | Postiz integration contract for API-configured Aisee operation plans and variable-duration calendar materialization. |

## Where do I start?

- **Deploying / launching Engage** → [`startup-checklist.md`](./startup-checklist.md)
- **Understanding the design** → [`tech-design.md`](../../../aisee-dev-workspace/architecture/engage-tech-design.md)
- **Calling the API** → [`api.md`](./api.md)
- **Operating it day-to-day** (sync metrics, trigger scans, repair data) → [`scripts.md`](./scripts.md)
- **Turning the server-side X scan off / moving X reads to the extension** → [`x-tab-only-migration.md`](./x-tab-only-migration.md)
- **Showing whether a reply actually went out** (spinner, Retry, "last attempt failed") → [`extension-reply-outcome-protocol.md`](./extension-reply-outcome-protocol.md)
- **Rendering an opportunity body on any surface** (links, mentions, images) → [`opportunity-content-rendering.md`](./opportunity-content-rendering.md)
- **Rendering a sent reply's metrics** (which keys exist per platform, what a missing key means) → [`reply-metrics-reference.md`](./reply-metrics-reference.md)
- **Adding a write endpoint, or tuning what a subscriber may push** → [`write-path-limits.md`](./write-path-limits.md)

## Common operational tasks (→ [`scripts.md`](./scripts.md))

| I need to… | Script |
|------------|--------|
| Force a scan / check ticker state | `engage-scan.ts` |
| Fix an empty "sent" list (metrics + integration) | `engage-sync-metrics.ts` ⭐ |
| Figure out why one X reply has no metrics | `engage-diagnose-x-reply.ts` (read-only) |
| Probe metrics for one specific reply (X or Reddit) | `engage-fetch-raw.ts` |
| Backfill `Post.integrationId` on X replies | `backfill-engage-x-integration.ts` |
| Drop un-repliable opportunities | `cleanup-engage-opportunities.ts` |
| Manually seed one tweet into the pool | `ingest-engage-post.ts` |
| Rebuild `EngageDataTicks` from `Post` | `backfill-engage-data-ticks.ts` |

## Key architectural facts to know before operating

- The engage dashboard reads the **`Post`** table directly; `EngageDataTicks` is
  **write-only** and fully reconstructable from `Post`.
- X impressions/bookmarks are **owner-only** — a reply's metrics need an X integration
  whose handle matches the reply author; otherwise only public metrics are visible.
- The per-type scan workflows were consolidated into **one** cursor-driven ticker
  (`engage-scan-ticker`, signal `triggerScanNow`).
- Newly added or re-enabled keywords use **`EngageKeywordInitialScan`** catch-up
  rows before joining the shared global cursor, so users do not wait for the 24h
  keyword cadence or miss recent posts already behind `reddit/keyword/__global__`.
- Reddit public-JSON metric reads require a `loid` cookie to clear the WAF.
- A reply's `post.metrics` key set is **platform-shaped**: only `trafficScore` and `visibility`
  are present on every platform, and a key from another platform's branch is absent from the JSON
  rather than `0`. `visibility: 'unknown'` means "never checked" and must not render as healthy.
