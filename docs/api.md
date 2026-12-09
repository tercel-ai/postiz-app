# Backend API Index

Top-level index of all HTTP endpoints exposed by `apps/backend`, grouped by
controller. Each controller links to **(a)** its detailed API reference (📖) when
one exists, and **(b)** its source file.

The `@Controller('...')` prefix is the base path for every route below it (NestJS
has **no** global prefix in this app), so the paths shown are full paths.

Generated from the `@Controller` / `@Get` / `@Post` / `@Put` / `@Patch` /
`@Delete` decorators.

## Detailed Module Docs

Modules with a dedicated, parameter-level API reference:

| Module | Detailed doc | Covers |
| --- | --- | --- |
| Engage | [engage/api.md](./engage/api.md) | Full `/engage/*` reference (config, keywords, opportunities, replies, dashboard) |
| Posts | [posts-api.md](./posts-api.md) | Full `/posts/*` reference (create/list/metrics/tags/extension) |
| Posts — publish body | [post-publish-api.md](./post-publish-api.md) | Deep `POST /posts` body: per-provider `settings`, media, threads |
| Posts — list | [posts-list-module.md](./posts-list-module.md) | `GET /posts/list` filter/sort/pagination semantics |
| AIsee multi-node sending | [aisee-app-multi-node-integration.md](../../aisee-app/docs/aisee-app-multi-node-integration.md) | Protocol negotiation, account/node projections, project defaults, Post/Reply contracts, concrete aisee-app changes and backend dependencies |
| Dashboard | [dashboard-api.md](./dashboard-api.md) | Full `/dashboard/*` reference |
| Dashboard — concepts | [dashboard-module.md](./dashboard-module.md) | Metric definitions, scope, accuracy caveats |
| Analytics / Account profile | [account-profile-module.md](./account-profile-module.md) | `/analytics/*` account & per-post performance |
| Operation Plan | [operation-plan-api.md](./operation-plan-api.md) | `/operation-plans/*` + `/projects/:id/operation-plans` |
| Settings | [settings-module.md](./settings-module.md) | `/settings/*` key-value store |
| Admin | [admin-api.md](./admin-api.md) | `/admin/settings` + `/admin/ai-pricing` |
| Admin — AI pricing | [ai-pricing-module.md](./ai-pricing-module.md) | AI cost/pricing model behind `/admin/ai-pricing` |
| Billing / credits | [aisee-integration.md](../../aisee-dev-workspace/architecture/aisee-integration.md) | Credit billing model behind `/billing` + `/stripe` |
| Billing — what calls cost | [credits-api-billing.md](./credits-api-billing.md) | Per-endpoint credit cost, statement, running out, what is not charged |
| Copilot / agents | [agents-module-technical-guide.md](./agents-module-technical-guide.md) | Agent graph behind `/copilot` |
| DataTicks (internal) | [data-ticks-module.md](./data-ticks-module.md) | Analytics aggregation feeding the dashboards |

📝 = controller without a dedicated API reference yet (source-linked only).

## Table of Contents

- [User / App API (`src/api/routes`)](#user--app-api-srcapiroutes)
- [Admin API (`src/admin-api/routes`)](#admin-api-srcadmin-apiroutes)
- [Public API v1 (`src/public-api/routes`)](#public-api-v1-srcpublic-apiroutes)

---

## User / App API (`src/api/routes`)

### [root.controller.ts](../apps/backend/src/api/routes/root.controller.ts) — `/`
| Method | Path |
| --- | --- |
| GET | `/` |

### [auth.controller.ts](../apps/backend/src/api/routes/auth.controller.ts) — `/auth`
📝 No dedicated API reference yet.
| Method | Path |
| --- | --- |
| GET | `/auth/can-register` |
| POST | `/auth/register` |
| POST | `/auth/login` |
| POST | `/auth/token-refresh` |
| POST | `/auth/forgot` |
| POST | `/auth/forgot-return` |
| GET | `/auth/oauth/:provider` |
| POST | `/auth/activate` |
| POST | `/auth/resend-activation` |
| POST | `/auth/oauth/:provider/exists` |

### [users.controller.ts](../apps/backend/src/api/routes/users.controller.ts) — `/user`
📝 No dedicated API reference yet.
| Method | Path |
| --- | --- |
| GET | `/user/self` |
| GET | `/user/personal` |
| GET | `/user/impersonate` |
| POST | `/user/impersonate` |
| POST | `/user/personal` |
| GET | `/user/email-notifications` |
| POST | `/user/email-notifications` |
| GET | `/user/subscription` |
| GET | `/user/subscription/tiers` |
| POST | `/user/join-org` |
| GET | `/user/organizations` |
| POST | `/user/change-org` |
| POST | `/user/logout` |
| POST | `/user/t` |

### [integrations.controller.ts](../apps/backend/src/api/routes/integrations.controller.ts) — `/integrations`
📖 Schedule / time-slots + per-project channel bindings → **[integration-schedule-rules.md](./integration-schedule-rules.md)**
| Method | Path |
| --- | --- |
| GET | `/integrations/` |
| GET | `/integrations/:identifier/internal-plugs` |
| GET | `/integrations/customers` |
| PUT | `/integrations/:id/group` |
| PUT | `/integrations/:id/customer-name` |
| GET | `/integrations/list` |
| POST | `/integrations/:id/settings` |
| POST | `/integrations/:id/nickname` |
| GET | `/integrations/profile/:id` |
| GET | `/integrations/:id` |
| GET | `/integrations/social/:integration` |
| POST | `/integrations/:id/time` |
| POST | `/integrations/integration-project` |
| DELETE | `/integrations/integration-project` |
| GET | `/integrations/integration-project/list` |
| POST | `/integrations/mentions` |
| POST | `/integrations/user-by-username` |
| POST | `/integrations/function` |
| POST | `/integrations/social/:integration/connect` |
| POST | `/integrations/disable` |
| POST | `/integrations/provider/:id/connect` |
| POST | `/integrations/enable` |
| DELETE | `/integrations/` |
| GET | `/integrations/plug/list` |
| GET | `/integrations/:id/plugs` |
| POST | `/integrations/:id/plugs` |
| PUT | `/integrations/plugs/:id/activate` |
| GET | `/integrations/telegram/updates` |

`POST /integrations/user-by-username` looks up a public X profile for an
authenticated organization. Send a `username` with an optional `@` prefix.
The optional `provider` defaults to `x`. The endpoint accepts the legacy `id`
field for older clients and ignores it. The response keeps the public profile
fields and the X payload in `raw`.

The backend calls X with `X_BEARER_TOKEN`, or obtains an app-only token using
`X_API_KEY` and `X_API_SECRET` if the bearer is unset. Each backend process
reuses the issued token and shares one exchange across concurrent lookups.
The lookup works without an X integration and runs independently of the Engage
`X_API_ENABLED` switch.
The backend allows 30 requests per organization and 120 across all organizations
per 15 minutes. The counters use the existing throttler storage and are shared
across backend replicas when they use the same Redis. Local limit responses
include `Retry-After` in seconds.

HTTP `404` indicates an invalid handle or missing account, `429` indicates
local or X rate limiting, `503` with `x_lookup_not_configured` indicates missing app
credentials, and `502` indicates another upstream failure. A registered
provider without public lookup support returns `501`. An unknown provider
returns `400`.

### [posts.controller.ts](../apps/backend/src/api/routes/posts.controller.ts) — `/posts`
📖 **[posts-api.md](./posts-api.md)** · publish body → [post-publish-api.md](./post-publish-api.md) · list → [posts-list-module.md](./posts-list-module.md)
| Method | Path |
| --- | --- |
| POST | `/posts/metrics/due` |
| POST | `/posts/metrics/ingest` |
| POST | `/posts/metrics/backfill` |
| GET | `/posts/:id/statistics` |
| POST | `/posts/should-shortlink` |
| POST | `/posts/:id/comments` |
| GET | `/posts/tags` |
| POST | `/posts/tags` |
| PUT | `/posts/tags/:id` |
| GET | `/posts/` |
| GET | `/posts/find-slot` |
| GET | `/posts/find-slot/:id` |
| GET | `/posts/release-list` |
| GET | `/posts/list` |
| GET | `/posts/list/locate` |
| GET | `/posts/old` |
| GET | `/posts/group/:group` |
| GET | `/posts/:id` |
| POST | `/posts/` |
| POST | `/posts/generator/draft` |
| POST | `/posts/generator` |
| DELETE | `/posts/:group` |
| POST | `/posts/:id/retry` |
| PUT | `/posts/:id/date` |
| POST | `/posts/separate-posts` |
| POST | `/posts/schedule` |
| GET | `/posts/publish-methods` |
| PATCH | `/posts/:id/extension-published` |
| PATCH | `/posts/:id/extension-publish-failed` |
| POST | `/posts/publish-due` |
| POST | `/posts/sync-metrics` |

### Account defaults and controlled sending

📖 **[AIsee app multi-node integration](../../aisee-app/docs/aisee-app-multi-node-integration.md)** — current frontend scope, request/response examples, source references, file-level changes and API gaps. Organization defaults remain independently optional; their frontend settings UI is outside the current scope.

| Method | Path | Controller |
| --- | --- | --- |
| GET | `/projects/:projectId/sending-context` | [sending-context.controller.ts](../apps/backend/src/api/routes/sending-context.controller.ts); shared Project/Post/Reply account picker, defaults and reported plugin terminals |
| GET | `/extension/send-protocol` | [send-executions.controller.ts](../apps/backend/src/api/routes/send-executions.controller.ts) |
| GET | `/sending-accounts` | [sending-accounts.controller.ts](../apps/backend/src/api/routes/sending-accounts.controller.ts) |
| POST | `/sending-accounts/save` | Same |
| GET | `/projects/:projectId/sending-accounts` | Same |
| POST | `/projects/:projectId/sending-accounts/save` | Same |
| GET, POST | `/user/send-preferences` | [send-preferences.controller.ts](../apps/backend/src/api/routes/send-preferences.controller.ts) |
| POST | `/sending/intents` | [send-executions.controller.ts](../apps/backend/src/api/routes/send-executions.controller.ts) |
| POST | `/sending/intents/reply` | Same |
| GET | `/extension/nodes` | [extension-nodes.controller.ts](../apps/backend/src/api/routes/extension-nodes.controller.ts) |
| POST | `/extension/nodes/register` | Same; extension-owned registration |
| POST | `/extension/nodes/save` | Same; versioned rename/revocation |
| POST | `/extension/send-attempts/claim` | [send-executions.controller.ts](../apps/backend/src/api/routes/send-executions.controller.ts); extension-owned |
| GET | `/extension/send-attempts/:id` | Same; node/lease authentication |
| POST | `/extension/send-attempts/:id/renew` | Same; extension-owned |
| POST | `/extension/send-attempts/:id/segments/:index/preflight` | Same; extension-owned |
| POST | `/extension/send-attempts/:id/segments/:index/start` | Same; extension-owned |
| POST | `/extension/send-attempts/:id/segments/:index/outcome` | Same; extension-owned |
| POST | `/extension/send-attempts/:id/segments/:index/stop-confirmation` | Same; extension-owned |
| GET | `/sending/executions/:id` | Same; super-admin reconciliation view |
| POST | `/sending/executions/:id/segments/:index/reconcile` | Same; super-admin reconciliation mutation |

Frontend initialization uses `GET /projects/:projectId/sending-context` to read mode, accounts, project permissions, node sessions, and defaults in one request. The shared account list contains only persisted integrations with non-null `integrationId` values, action-specific permissions, and strictly matched reported terminal availability across the supported platforms. Unresolved or mismatched sessions do not create account choices, even when their handles match an integration. Null IDs in `defaults` still represent unbound selections.

`contentLimits` is available in every mode. Each platform entry provides a counting `unit` and `tiers` with separate `post` and `reply` values. X uses `weighted` units. The Reply editor uses 260 across all tiers, leaving room under the standard 280 hard limit for LLM drift. For browser publishing, the original Post budget, including Rewrite into a new post, is 280 for `free` and 25,000 for `basic`, `premium`, and `premiumPlus`. The X OAuth route uses `contentLimits.x.oauthPostLimits`, with 280 for unverified accounts and 4,000 for verified accounts. Check `GET /posts/publish-methods` for the routes available to the organization. The other platforms use `characters` and a single `default` tier sourced from the existing Post provider and Engage draft policies. `replyInputMaxLength` reports the Engage save/send/edit request limit of 4,000 Unicode characters. [X Premium](https://help.x.com/en/using-x/x-premium)

Each X account returns the stored `Verified` boolean as top-level `verified`. Top-level `verified_type` preserves the last value recorded from X. For example, `"blue"` identifies a blue check, and `"none"` is a value reported by X. An older record or an account with no recorded type returns `verified_type: null`. The type is recorded during OAuth connection and the existing X API send refresh. Other platforms return `null` for both fields. AUTONOMOUS returns the character-limit catalog and continues to get current-browser account details through the extension bridge.

Controlled account lists (`/integrations/list`, project integrations and reply accounts) use the same strict terminal identity matching and session projection as `sending-context`. A session must match the integration ID, platform, stable actor ID and identity namespace. Expired verification is displayed as `STALE`; `LOGGED_OUT`, `UNSUPPORTED` and `UNKNOWN` remain distinct. An online node does not renew identity verification. The protocol advertises `sessionBoundPlatforms` for all seven controlled platforms. A capable extension renews previously verified actor availability on idle polls using unchanged, scoped login-cookie bindings (`SESSION_BOUND_ACTOR`), independently of due-work discovery. These observations preserve the original live probe/time and session revision, cannot establish or recover an account, and cannot satisfy send preflight. Changed or missing credentials invalidate continuity. Existing installations need one explicit platform refresh to establish bindings after upgrade; no schema migration is required. Identity-probe requests for due controlled work ignore sessions whose actor does not match the linked integration, even if their verification expiry is still in the future.

Project and Organization default-account saves require only `accounts` and a stable `requestId`; each choice is `{ integrationId }` (nullable to clear). Distinct saves use last-write-wins; GET/response revisions remain read-only metadata. Legacy expectedRevision hints are accepted but ignored on these endpoints. Replaying an older receipt never overwrites a newer save. Send-task content/route versions, policy versions and execution protections remain unchanged.

Ordinary web clients use business creation/enqueue APIs and do not obtain node credentials, execution leases or submission permits. Controlled `GET /posts/:id`, `GET /posts/group/:group`, and `GET /engage/sent/:id/status` now include a credential-free `sending` summary with intent/execution/segment states, revisions and server-derived `allowedActions`. These reads enforce organization membership and project access; inactive projects remain readable with mutations disabled. There is no ordinary-user `/sending/intents/:id` endpoint. Saved Reply enqueue accepts an optional versioned account choice and stable request ID; see the integration guide for replay and immutability rules.

### [autopost.controller.ts](../apps/backend/src/api/routes/autopost.controller.ts) — `/autopost`
📝 No dedicated API reference yet.
| Method | Path |
| --- | --- |
| GET | `/autopost/` |
| POST | `/autopost/` |
| PUT | `/autopost/:id` |
| DELETE | `/autopost/:id` |
| POST | `/autopost/:id/active` |
| POST | `/autopost/send` |

### [media.controller.ts](../apps/backend/src/api/routes/media.controller.ts) — `/media`
📝 No dedicated API reference yet.
| Method | Path |
| --- | --- |
| DELETE | `/media/:id` |
| POST | `/media/generate-video` |
| POST | `/media/generate-image` |
| POST | `/media/generate-image-with-prompt` |
| POST | `/media/upload-server` |
| POST | `/media/save-media` |
| POST | `/media/information` |
| POST | `/media/upload-simple` |
| POST | `/media/:endpoint` |
| GET | `/media/` |
| GET | `/media/video-options` |
| POST | `/media/video/function` |
| GET | `/media/generate-video/:type/allowed` |

### [analytics.controller.ts](../apps/backend/src/api/routes/analytics.controller.ts) — `/analytics`
📖 **[account-profile-module.md](./account-profile-module.md)**
| Method | Path |
| --- | --- |
| GET | `/analytics/:integration` |
| GET | `/analytics/post/:postId` |

### [dashboard.controller.ts](../apps/backend/src/api/routes/dashboard.controller.ts) — `/dashboard`
📖 **[dashboard-api.md](./dashboard-api.md)** · concepts → [dashboard-module.md](./dashboard-module.md)
| Method | Path |
| --- | --- |
| GET | `/dashboard/summary` |
| GET | `/dashboard/posts-trend` |
| GET | `/dashboard/traffics` |
| GET | `/dashboard/impressions` |
| GET | `/dashboard/post-engagement` |

### [engage.controller.ts](../apps/backend/src/api/routes/engage.controller.ts) — `/engage`
📖 **[engage/api.md](./engage/api.md)**
| Method | Path |
| --- | --- |
| POST | `/engage/scan-tasks/ingest` |
| POST | `/engage/scan-tasks/release` |
| POST | `/engage/scan-posts/ingest` |
| GET | `/engage/config` |
| POST | `/engage/config` |
| POST | `/engage/config/reset` |
| POST | `/engage/setup` |
| POST | `/engage/keywords` |
| POST | `/engage/keywords/bulk` |
| PATCH | `/engage/keywords/:id` |
| DELETE | `/engage/keywords/:id` |
| GET | `/engage/keywords/:id/posts` |
| GET | `/engage/monitored-channels` |
| POST | `/engage/monitored-channels` |
| PATCH | `/engage/monitored-channels/:id` |
| DELETE | `/engage/monitored-channels/:id` |
| POST | `/engage/monitored-channels/search` |
| GET | `/engage/tracked-accounts` |
| POST | `/engage/tracked-accounts` |
| PATCH | `/engage/tracked-accounts/:id` |
| DELETE | `/engage/tracked-accounts/:id` |
| GET | `/engage/reply-accounts` |
| POST | `/engage/reply-accounts/:integrationId` |
| POST | `/engage/scan` |
| POST | `/engage/refresh-on-visit` |
| POST | `/engage/sent/metrics/refresh` |
| GET | `/engage/opportunities/score-stats` |
| GET | `/engage/opportunities/counts/summary` |
| GET | `/engage/opportunities/count` |
| GET | `/engage/opportunities/locate` |
| GET | `/engage/opportunities` |
| GET | `/engage/opportunities/:id` |
| PATCH | `/engage/opportunities/:id/dismiss` |
| PATCH | `/engage/opportunities/:id/bookmark` |
| POST | `/engage/opportunities/:id/draft` |
| POST | `/engage/opportunities/:id/save-draft` |
| POST | `/engage/opportunities/:id/send-now` |
| POST | `/engage/opportunities/:id/schedule` |
| POST | `/engage/opportunities/:id/batch-schedule` |
| POST | `/engage/opportunities/:id/batch-send` |
| POST | `/engage/opportunities/:id/manual-reply` |
| GET | `/engage/sent/locate` |
| GET | `/engage/sent` |
| GET | `/engage/sent/stats` |
| GET | `/engage/sent/counts/summary` |
| GET | `/engage/sent/count` |
| GET | `/engage/sent/:id/status` |
| GET | `/engage/sent/:id` |
| PATCH | `/engage/sent/:id` |
| PATCH | `/engage/sent/:id/reply-url` |
| PATCH | `/engage/sent/:id/publish-reply` |
| PATCH | `/engage/sent/:id/metrics` |
| GET | `/engage/dashboard/summary` |
| GET | `/engage/dashboard/replies-trend` |
| GET | `/engage/dashboard/traffics` |
| GET | `/engage/dashboard/impressions` |
| GET | `/engage/dashboard/top-sources` |
| POST | `/engage/admin/resync-metrics` |
| POST | `/engage/admin/sync-metrics` |

### [operation-plan.controller.ts](../apps/backend/src/api/routes/operation-plan.controller.ts) — (no prefix)
📖 **[operation-plan-api.md](./operation-plan-api.md)**
| Method | Path |
| --- | --- |
| GET | `/operation-plans/:id` |
| GET | `/projects/:projectId/operation-plans/active` |
| POST | `/projects/:projectId/operation-plans` |

### [automation.controller.ts](../apps/backend/src/api/routes/automation.controller.ts) — `/projects/:projectId/automation`
📖 **[automation-api.md](./automation-api.md)**
| Method | Path |
| --- | --- |
| GET | `/projects/:projectId/automation` |
| POST | `/projects/:projectId/automation/enabled` |
| POST | `/projects/:projectId/automation/publishing` |
| POST | `/projects/:projectId/automation/replies` |

### [billing.controller.ts](../apps/backend/src/api/routes/billing.controller.ts) — `/billing`
📖 credit model → [aisee-integration.md](../../aisee-dev-workspace/architecture/aisee-integration.md) · 📝 endpoint-level reference TODO
| Method | Path |
| --- | --- |
| GET | `/billing/check/:id` |
| GET | `/billing/check-discount` |
| POST | `/billing/apply-discount` |
| POST | `/billing/finish-trial` |
| GET | `/billing/is-trial-finished` |
| POST | `/billing/embedded` |
| POST | `/billing/subscribe` |
| GET | `/billing/portal` |
| GET | `/billing/` |
| POST | `/billing/cancel` |
| POST | `/billing/prorate` |
| POST | `/billing/lifetime` |
| POST | `/billing/add-subscription` |
| GET | `/billing/crypto` |

### [stripe.controller.ts](../apps/backend/src/api/routes/stripe.controller.ts) — `/stripe`
📝 Stripe webhook receiver. See [aisee-integration.md](../../aisee-dev-workspace/architecture/aisee-integration.md).
| Method | Path |
| --- | --- |
| POST | `/stripe/` |

### [copilot.controller.ts](../apps/backend/src/api/routes/copilot.controller.ts) — `/copilot`
📖 agent internals → [agents-module-technical-guide.md](./agents-module-technical-guide.md) · 📝 endpoint-level reference TODO
| Method | Path | Notes |
| --- | --- | --- |
| POST | `/copilot/chat` | ⚠️ off by default — 404 unless `COPILOT_CHAT_ENABLED=true` |
| POST | `/copilot/agent` | |
| GET | `/copilot/credits` | |
| GET | `/copilot/:thread/list` | |
| GET | `/copilot/list` | |

### [settings.controller.ts](../apps/backend/src/api/routes/settings.controller.ts) — `/settings`
📖 **[settings-module.md](./settings-module.md)**
| Method | Path |
| --- | --- |
| GET | `/settings/team` |
| POST | `/settings/team` |
| DELETE | `/settings/team/:id` |
| GET | `/settings/shortlink` |
| POST | `/settings/shortlink` |
| GET | `/settings/metrics-window` |
| POST | `/settings/metrics-window` |

### [signature.controller.ts](../apps/backend/src/api/routes/signature.controller.ts) — `/signatures`
📝 No dedicated API reference yet.
| Method | Path |
| --- | --- |
| GET | `/signatures/` |
| GET | `/signatures/default` |
| POST | `/signatures/` |
| DELETE | `/signatures/:id` |
| PUT | `/signatures/:id` |

### [sets.controller.ts](../apps/backend/src/api/routes/sets.controller.ts) — `/sets`
📝 No dedicated API reference yet.
| Method | Path |
| --- | --- |
| GET | `/sets/` |
| POST | `/sets/` |
| PUT | `/sets/` |
| DELETE | `/sets/:id` |

### [webhooks.controller.ts](../apps/backend/src/api/routes/webhooks.controller.ts) — `/webhooks`
📝 No dedicated API reference yet.
| Method | Path |
| --- | --- |
| GET | `/webhooks/` |
| POST | `/webhooks/` |
| PUT | `/webhooks/` |
| DELETE | `/webhooks/:id` |
| POST | `/webhooks/send` |

### [notifications.controller.ts](../apps/backend/src/api/routes/notifications.controller.ts) — `/notifications`
📝 No dedicated API reference yet.
| Method | Path |
| --- | --- |
| GET | `/notifications/` |
| GET | `/notifications/list` |

### [third-party.controller.ts](../apps/backend/src/api/routes/third-party.controller.ts) — `/third-party`
📝 No dedicated API reference yet.
| Method | Path |
| --- | --- |
| GET | `/third-party/list` |
| GET | `/third-party/` |
| DELETE | `/third-party/:id` |
| POST | `/third-party/:id/submit` |
| POST | `/third-party/function/:id/:functionName` |
| POST | `/third-party/:identifier` |

### [public.controller.ts](../apps/backend/src/api/routes/public.controller.ts) — `/public`
📝 No dedicated API reference yet.
| Method | Path |
| --- | --- |
| GET | `/public/extension/latest` |
| POST | `/public/agent` |
| GET | `/public/agencies-list` |
| GET | `/public/agencies-list-slug` |
| GET | `/public/agencies-information/:agency` |
| GET | `/public/agencies-list-count` |
| GET | `/public/posts/:id` |
| GET | `/public/posts/:id/comments` |
| POST | `/public/t` |
| POST | `/public/crypto/:path` |
| GET | `/public/stream` |

### [internal.controller.ts](../apps/backend/src/api/routes/internal.controller.ts) — `internal`
📝 No dedicated API reference yet.
| Method | Path |
| --- | --- |
| POST | `internal/users` |

### [monitor.controller.ts](../apps/backend/src/api/routes/monitor.controller.ts) — `/monitor`
📝 No dedicated API reference yet.
| Method | Path |
| --- | --- |
| GET | `/monitor/queue/:name` |

---

## Admin API (`src/admin-api/routes`)

> `/admin/settings` and `/admin/ai-pricing` are documented in
> [admin-api.md](./admin-api.md) and [ai-pricing-module.md](./ai-pricing-module.md).
> The remaining admin controllers below are source-linked only (📝).

### [admin-api-cost.controller.ts](../apps/backend/src/admin-api/routes/admin-api-cost.controller.ts) — `/admin/api-cost`
📝 No dedicated API reference yet.
| Method | Path |
| --- | --- |
| GET | `/admin/api-cost/` |
| GET | `/admin/api-cost/business` |
| GET | `/admin/api-cost/engage-scores` |

### [admin-billing.controller.ts](../apps/backend/src/admin-api/routes/admin-billing.controller.ts) — `/admin/billing`
📖 [admin-api.md § Billing](./admin-api.md#billing)
| Method | Path |
| --- | --- |
| GET | `/admin/billing/records` |
| GET | `/admin/billing/records/:id` |
| GET | `/admin/billing/stats` |
| GET | `/admin/billing/meta` |
| GET | `/admin/billing/summary` |
| PATCH | `/admin/billing/associate/:taskId` |
| POST | `/admin/billing/retry/:id` |
| POST | `/admin/billing/retry-all-failed` |

### [admin-dashboard.controller.ts](../apps/backend/src/admin-api/routes/admin-dashboard.controller.ts) — `/admin/dashboard`
📝 No dedicated API reference yet.
| Method | Path |
| --- | --- |
| GET | `/admin/dashboard/` |
| POST | `/admin/dashboard/data-ticks/backfill` |
| GET | `/admin/dashboard/user/summary` |
| POST | `/admin/dashboard/account-metrics/:integrationId` |

### [admin-diagnostics.controller.ts](../apps/backend/src/admin-api/routes/admin-diagnostics.controller.ts) — `/admin/diagnostics`
📝 No dedicated API reference yet.
| Method | Path |
| --- | --- |
| GET | `/admin/diagnostics/recurring-posts` |
| GET | `/admin/diagnostics/stuck-posts` |
| GET | `/admin/diagnostics/integrations` |
| GET | `/admin/diagnostics/error-posts` |
| GET | `/admin/diagnostics/engage-scan-cursors` |
| POST | `/admin/diagnostics/engage-scan-cursors/release` |
| GET | `/admin/diagnostics/engage-failed-scans` |
| GET | `/admin/diagnostics/engage-keyword-subscribers` |
| GET | `/admin/diagnostics/engage-dead-reply-accounts` |
| GET | `/admin/diagnostics/engage-reply-errors` |
| GET | `/admin/diagnostics/overview` |

### [admin-errors.controller.ts](../apps/backend/src/admin-api/routes/admin-errors.controller.ts) — `/admin/errors`
📝 No dedicated API reference yet.
| Method | Path |
| --- | --- |
| GET | `/admin/errors/` |
| GET | `/admin/errors/:id` |

### [admin-extension.controller.ts](../apps/backend/src/admin-api/routes/admin-extension.controller.ts) — `/admin/extension`
📝 No dedicated API reference yet.
| Method | Path |
| --- | --- |
| GET | `/admin/extension/` |
| POST | `/admin/extension/upload/chrome` |
| POST | `/admin/extension/upload/firefox` |

Uploads use a multipart `file` field: Chrome accepts `.zip`, and Firefox accepts
`.xpi`. Firefox downloads retain the `.xpi` filename and use
`application/x-xpinstall`; signed package bytes are preserved. Both platforms
read `manifest.json` from the archive root and return the existing version and
download URL metadata.

### [admin-integrations.controller.ts](../apps/backend/src/admin-api/routes/admin-integrations.controller.ts) — `/admin/integrations`
📝 No dedicated API reference yet.
| Method | Path |
| --- | --- |
| GET | `/admin/integrations/` |
| GET | `/admin/integrations/:id` |

### [admin-media.controller.ts](../apps/backend/src/admin-api/routes/admin-media.controller.ts) — `/admin/media`
📝 No dedicated API reference yet.
| Method | Path |
| --- | --- |
| GET | `/admin/media/` |

### [admin-organizations.controller.ts](../apps/backend/src/admin-api/routes/admin-organizations.controller.ts) — `/admin/organizations`
📝 No dedicated API reference yet.
| Method | Path |
| --- | --- |
| GET | `/admin/organizations/` |
| GET | `/admin/organizations/:id` |

### [admin-posts.controller.ts](../apps/backend/src/admin-api/routes/admin-posts.controller.ts) — `/admin/posts`
📝 No dedicated API reference yet.
| Method | Path |
| --- | --- |
| GET | `/admin/posts/` |
| GET | `/admin/posts/:id` |

### [admin-settings.controller.ts](../apps/backend/src/admin-api/routes/admin-settings.controller.ts) — `/admin`
📖 **[admin-api.md](./admin-api.md)** · AI pricing → [ai-pricing-module.md](./ai-pricing-module.md)
| Method | Path |
| --- | --- |
| GET | `/admin/social-providers` |
| GET | `/admin/settings` |
| GET | `/admin/settings/engage-initial-scan-budget` |
| GET | `/admin/settings/:key` |
| POST | `/admin/settings` |
| PUT | `/admin/settings/:key` |
| DELETE | `/admin/settings/:key` |
| GET | `/admin/ai-pricing` |
| POST | `/admin/ai-pricing` |
| PUT | `/admin/ai-pricing` |

---

## Public API v1 (`src/public-api/routes`)

### [public.integrations.controller.ts](../apps/backend/src/public-api/routes/v1/public.integrations.controller.ts) — `/public/v1`
📝 No dedicated API reference yet.
| Method | Path |
| --- | --- |
| POST | `/public/v1/upload` |
| POST | `/public/v1/upload-from-url` |
| GET | `/public/v1/find-slot/:id` |
| GET | `/public/v1/posts` |
| POST | `/public/v1/posts` |
| DELETE | `/public/v1/posts/:id` |
| GET | `/public/v1/is-connected` |
| GET | `/public/v1/integrations` |
| POST | `/public/v1/generate-video` |
| POST | `/public/v1/video/function` |


Legacy handle-based account upgrades preserve the existing integration ID, project assignments, defaults and history. A fresh browser actor may suggest `VERIFY_LEGACY` recovery only when exactly one active legacy account has both its old key and profile matching that actor's handle. This suggestion never verifies or merges by itself: an organization administrator must confirm the existing account, and the extension must obtain another fresh live identity. Different historical platform IDs, ambiguous candidates and accounts already referenced by coordinated identity state are refused. Controlled-mode automatic recovery still requires an exact stable platform-ID match. Switching modes does not delete accounts or grant project assignments.


Deleting an integration with `DELETE /integrations` clears its project and organization Post and Reply defaults in the same transaction as the soft deletion. A browser sync can rediscover the same verified account and its terminals under the original integration ID. Restoration also clears defaults left by older deletions. Users choose and save their defaults through the existing account settings endpoints. Other saved defaults and queued account snapshots retain their existing values. Deploy the backend change to enable this behavior. The API shape and database schema stay the same.

Sending-account saves store configuration preferences rather than granting execution permission. They accept an existing integration even when its identity is still legacy/unverified, the channel is disabled/incomplete, or reply execution is opted out. Organization ownership, account existence/non-deletion, platform matching and active project assignment remain required; the save does not create project permissions, verify an actor, enable replies or change account status. Default reads continue returning the current execution blockCode, and actual account resolution/enqueue/execution keeps strict readiness and identity validation. Automation's execution-binding mutation remains strict. This lets users save the intended account before signing into/verifying that account in the extension, including offline configuration.
