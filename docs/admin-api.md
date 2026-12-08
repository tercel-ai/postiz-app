# Admin API

## Overview

Superadmin-only REST API for managing application settings and AI pricing configuration. All endpoints require `isSuperAdmin = true` on the authenticated user.

## Authentication

All endpoints are behind `AuthMiddleware` (JWT cookie-based or Bearer token). Additionally, each handler checks `user.isSuperAdmin` and returns HTTP 403 if not a superadmin.

### Setting a user as superadmin

```sql
UPDATE "User" SET "isSuperAdmin" = true WHERE email = 'admin@example.com';
```

## Endpoints

### Social providers

#### GET /admin/social-providers

Static registry of the supported social providers (used by the operation-plan
platform picker and the scheduling UI's send-path choice). Returns one entry per
provider:

```jsonc
[
  {
    "identifier": "x",
    "name": "X",
    "extensionPublishable": true,   // the browser extension can publish it in-browser
    "hasWriteApi": true             // has a usable backend write API (false for hackernews/medium/quora)
  }
]
```

The scheduling UI derives selectable send methods from these two static flags
intersected with the org's own integrations list (a bound account enables the
`api` path). The backend still enforces the full rules at commit time
(`resolvePublishMethod`); see
[posts-api.md → Publish method & the send queue](./posts-api.md#publish-method--the-send-queue).

### Settings CRUD

#### GET /admin/settings

List settings with pagination and search. All query params are optional.

| Query Param | Type | Default | Description |
|-------------|------|---------|-------------|
| `page` | number | 1 | Page number (min 1) |
| `pageSize` | number | 20 | Items per page (min 1, max 100) |
| `keyword` | string | - | Search in key and description (case-insensitive) |
| `type` | string | - | Filter by type (string, number, boolean, object, array) |

Response:
```json
{
  "items": [...],
  "total": 42,
  "page": 1,
  "pageSize": 20,
  "totalPages": 3
}
```

#### GET /admin/settings/:key

Get a single setting value.

Response: `{ "key": "my_key", "value": ... }`

Returns 404 if key doesn't exist.

**Exception — `providers.user_allowed_platforms`:** this key has its own resolved
contract and never 404s. It returns the effective catalog and its source:

```json
{ "key": "providers.user_allowed_platforms", "source": "default", "value": ["x", "reddit", "linkedin"] }
```

- `source: "default"` — never saved; `value` is every registered provider.
- `source: "global"` — explicitly saved; `value` is the stored catalog
  (`[]` means every provider is closed).
- `source: "legacy"` — only returned by older backends (the pre-split
  `operation_plan.allowed_platforms` fallback); clients should tolerate it for
  one release during a rolling deploy.

On `PUT`, `value` must be an array of registered provider identifiers. Anything
else (non-array, non-string entries, unknown identifiers) returns
`400 INVALID_USER_PROVIDER_ALLOWLIST`. Duplicate identifiers are deduplicated
before storage. This key is independent of `operation_plan.allowed_platforms`.

#### POST /admin/settings

Create a new setting. Returns 409 if key already exists.

Body:
```json
{
  "key": "my_key",
  "value": { "any": "json value" },
  "type": "object",
  "description": "Optional description"
}
```

- `key` — required, must not already exist
- `value` — required
- `type`, `description` — optional

**Note:** Reserved keys (e.g., `ai_model_pricing`) cannot be created through this endpoint. Returns 400 for reserved keys.

#### PUT /admin/settings/:key

Update an existing setting. Returns 404 if key doesn't exist.

Body:
```json
{
  "value": { "any": "json value" },
  "type": "object",
  "description": "Optional description"
}
```

- `value` — required
- `type`, `description` — optional

**Note:** Reserved keys (e.g., `ai_model_pricing`) cannot be modified through this endpoint. Returns 400 for reserved keys.

#### DELETE /admin/settings/:key

Delete a setting. Returns 404 if key doesn't exist. Returns 400 for reserved keys.

---

### AI Pricing

#### GET /admin/ai-pricing

Get current AI model pricing configuration.

Response:
```json
{
  "text": {
    "servicer": "openrouter",
    "provider": "openai",
    "model": "gpt-5.1",
    "billing_mode": "per_token",
    "price": 15
  },
  "image": {
    "servicer": "openrouter",
    "provider": "google",
    "model": "gemini-3.1-flash-image-preview",
    "billing_mode": "per_token",
    "price": 4.5
  }
}
```

#### POST /admin/ai-pricing

Create AI model pricing config. Returns 409 if config already exists.

Body: same as PUT (see below).

#### PUT /admin/ai-pricing

Update AI model pricing. Returns 404 if config doesn't exist. Both `text` and `image` entries are required.

Body (validated with `class-validator`):
```json
{
  "text": {
    "servicer": "openrouter",
    "provider": "openai",
    "model": "gpt-5.1",
    "billing_mode": "per_token",
    "price": 15
  },
  "image": {
    "servicer": "openrouter",
    "provider": "google",
    "model": "gemini-3.1-flash-image-preview",
    "billing_mode": "per_token",
    "price": 4.5
  }
}
```

Validation rules:
- `servicer`, `provider`, `model` — required strings
- `billing_mode` — must be `per_token` or `per_image`
- `price` — required number, minimum 0

Both POST and PUT clear the in-memory pricing cache.

---

### Diagnostics

Health check endpoints for monitoring data anomalies.

#### GET /admin/diagnostics/overview

Aggregated health check across all diagnostic categories. Returns a single `healthy` boolean and per-category summaries.

Response:
```json
{
  "checkedAt": "2026-03-17T12:00:00.000Z",
  "healthy": false,
  "recurringPosts": { "recurringPostsCount": 5, "prematureCount": 1, "duplicateCount": 0, "missedCount": 0, "healthy": false },
  "stuckPosts": { "count": 0, "healthy": true },
  "integrations": { "total": 2, "refreshNeeded": 2, "inBetweenSteps": 0, "disabled": 0, "blocking": 1, "blockedQueuePosts": 7, "healthy": false },
  "errorPosts": { "count": 3, "healthy": false },
  "engageScans": { "stuckCursors": 1, "failedKeywordScans": 2, "stuckKeywordScans": 0, "healthy": false },
  "engageReplies": { "deadReplyAccounts": 1, "autoReplyAffected": 1, "replyErrors": 0, "healthy": false }
}
```

#### GET /admin/diagnostics/recurring-posts

Checks recurring post anomalies:

| Check | Description | Detection |
|-------|-------------|-----------|
| `prematureClones` | Clone published before its `publishDate` | `publishDate - createdAt > 1 hour` |
| `duplicateClones` | Multiple PUBLISHED clones on the same day | Same `sourcePostId` + same day |
| `missedCycles` | Expected publish date with no clone | Past 7 days, based on `intervalInDays` |

#### GET /admin/diagnostics/stuck-posts

Finds non-recurring QUEUE posts whose `publishDate` passed more than 2 hours ago. These should have been picked up by `missingPostWorkflow`. Excludes recurring posts (they stay QUEUE by design).

#### GET /admin/diagnostics/integrations

Lists unhealthy integrations (`refreshNeeded`, `inBetweenSteps`, or `disabled`) and counts how many QUEUE posts each one actually holds up.

**The send path is part of the answer.** Seven providers (x, reddit, linkedin,
hackernews, medium, quora, devto) publish through the browser extension, which
uses the user's own session and never touches the OAuth token — `posts.repository`'s
`extensionRouteBranches()` gates them on `disabled`/`deletedAt` alone. So an
expired token on one of those blocks **nothing**:

| Flag | `sendPath: "api"` | `sendPath: "extension"` |
| --- | --- | --- |
| `refreshNeeded` | blocks | does not block |
| `inBetweenSteps` | blocks | does not block |
| `disabled` | blocks | blocks |

Each row therefore carries:

| Field | Meaning |
| --- | --- |
| `sendPath` | `"extension"` or `"api"`, resolved by `isExtensionPublishProvider` — so it follows this deployment's `DEFAULT_PUBLISH_METHOD`, not a hardcoded list |
| `blocking` | whether this row's state stops something publishing |
| `queuePosts` | every QUEUE post on the integration, stuck or not |
| `blockedQueuePosts` | only the ones genuinely held up (`0` when `blocking` is false) |

`summary.healthy` is `blocking === 0`, **not** `total === 0`. A non-blocking row
is still returned and still counted in `total`: an expired token on an extension
platform means that integration has no API fallback left and its analytics reads
will fail, which is worth seeing — it is just not an outage. Reporting it as one
is what sent operators to reconnect an OAuth app that had no part in how those
posts go out.

#### GET /admin/diagnostics/error-posts

Lists posts with ERROR state from the last 7 days, including error details. Covers both non-recurring errors and recurring clone errors.

#### GET /admin/diagnostics/engage-scan-cursors

`EngageScanCursor` rows sitting in `SCANNING` past their lease, split by whether
anything will claim them again.

> **A row here does not block anything.** `EngageScanLeaseService.claim()`
> reclaims a cursor whose `lastScanStartedAt` is older than `SCAN_LEASE_TTL_MS`
> (5 minutes) in the same compare-and-swap it uses to claim an idle one. The
> old text — "a stuck cursor blocks all future scans for that unit" — described
> the pre-lease, Temporal-only world. A row can now only sit here because
> **nobody is asking for that unit**.

| Bucket | Meaning | Alarm |
| --- | --- | --- |
| *(not listed)* | within the lease — someone is scanning it right now | — |
| `stuckCursors` | past the lease **and** the enumerator still produces this unit: something that should be scanning is not | **yes** — `summary.healthy` is false |
| `orphanedCursors` | past the lease and nothing will ever claim it again | no — cleanup |

Each orphan carries a `reason`:

| `reason` | Cause |
| --- | --- |
| `null-project` | the unit belongs to the legacy null-project config that `253cce37` excluded from all scan operations; every one of those cursors froze on the day it shipped |
| `platform-disabled` | the platform is not in the resolved scan allowlist (`providers.user_allowed_platforms` ∩ scannable, else `ENGAGE_SUPPORTED_PLATFORMS`), so the unit is never enumerated |
| `unit-removed` | the keyword / channel / tracked account was deleted or disabled |

Each orphan also carries `sweepable`, and `summary.sweepableCount` counts them.
It is **not** the same as being orphaned: a `platform-disabled` row still has a
live keyword behind it, so the sweep leaves it alone and re-enabling the platform
brings the unit straight back. Those rows are dormant, not dead — reporting them
as cleanup would promise a tidy-up that never arrives. The diagnostic and the
sweep decide liveness with the SAME predicate (`isLiveScanUnit`), so one can
never report a row as cleanable that the other refuses to delete.

Orphans are swept automatically: the hourly engage housekeeping job
(`engage-orphaned-scan-cursor-cleanup`) deletes cursors that are both older than
`engage_scan_cursor_orphan_ttl_days` (default **30**) and
absent from the live enumeration set. A unit the enumerator still produces keeps
its cursor however old the row looks, and setting the window to `0` disables the
sweep entirely — the safe reading of a misconfigured deletion window is "delete
nothing". Deleting is close to free: `claim()` upserts the row back the moment
anything asks for that unit again.
`sinceClaimHours` replaces `stuckHours`: it measures how long since the unit was
last claimed, which is what the number always was.

Response includes `stuckCursors[]` with `platform`, `scanType`, `scanKey`, `lastScanStartedAt`, `lastScannedAt`, and `stuckHours`.

#### GET /admin/diagnostics/engage-failed-scans

Finds `EngageKeywordInitialScan` rows with `status=FAILED`, or `status=RUNNING` with `startedAt` more than 1 hour ago. Failed initial scans mean the org's keyword never received a historical backfill, so users see no opportunities for that keyword without manual intervention.

Response includes `failedScans[]` with `organizationId`, `keyword`, `platform`, `status`, `attempts`, and `error`. Summary includes separate `failedCount` and `stuckCount`.

#### GET /admin/diagnostics/engage-dead-reply-accounts

Finds `EngageXReplyAccount` rows with `engageEnabled=true` but whose linked `Integration` has `refreshNeeded=true` or `disabled=true`. These accounts silently fail to send replies or run auto-replies.

Response includes `deadReplyAccounts[]` with integration details. Summary includes `autoReplyAffected` (accounts where `autoReplyEnabled=true`).

#### GET /admin/diagnostics/engage-reply-errors

Finds `EngageSentReply` rows from the last 7 days whose linked `Post` is in `ERROR` state. These are replies the user believes were sent (opportunity shows `REPLIED`) but that failed at the publish layer.

Response includes `replyErrors[]` with `organizationId`, `opportunityId`, `postId`, `platform`, `externalPostUrl`, and `postError`.

---

### Engage

#### GET /admin/engage/sent

Paginated, cross-org list of Engage replies. Mirrors `GET /admin/posts`: optional
org/user scoping plus Engage-specific filters. Each row carries the reply `post`
(state, metrics, reply author) and the `opportunity` it answered.

**Query Parameters:**
- `page` (number, default `1`), `pageSize` (number, default `20`, max `100`).
- `organizationId` (string) / `userId` (string): scoping — resolved by
  `resolveOrganizationId`; an unresolvable value returns an empty page rather than an error.
- `platform` (string): platform of the opportunity replied to (`x`, `reddit`, …).
  Unknown values match nothing rather than 400-ing.
- `externalPostUrl` (string): **find every reply posted to one source post.**
  Case-insensitive substring match on the opportunity's `externalPostUrl`, and the
  input is canonicalised first — so a URL pasted straight from the X app
  (`twitter.com/…?s=20`) finds the row stored as `x.com/…`. A bare status id works
  too. Combines with `platform`; a blank/whitespace value is ignored rather than
  matching everything.
- `state` (enum): reply `Post.state` — `DRAFT`, `QUEUE`, `PUBLISHED`, `ERROR`.
- `repliesDisabled` (`true` | `false`, also `1` / `0`): whether the answered
  opportunity carries a `repliesDisabledAt` stamp. **Tri-state** — `true` = only
  posts the platform was reported as closed to replies, `false` = only open
  ones, omitted = both. Pairs with `state=ERROR` to split failed replies into
  "the box is shut" and "something else went wrong". A value that is neither
  boolean shape is a `400`, not a silent `false`.
- `sortOrder` (`asc` | `desc`, default `desc`): by `createdAt`.

**Response:** `{ results, total, page, pageSize, totalPages }`.

To repair an opportunity found this way (a body still holding `t.co` shortlinks),
see `scripts/refresh-engage-opportunity-content.ts` in
[engage/scripts.md](engage/scripts.md).

Each row's `opportunity` also carries `repliesDisabledAt` — non-null means the
platform was reported as accepting no replies on that post, which is why this
reply (and every other org's) stopped being retried. Undo it with the endpoint
below.

#### PATCH /admin/engage/opportunities/replies-disabled

Clear `EngageOpportunity.repliesDisabledAt` and reopen the replies that verdict
closed. **The only reactivation path for the column** — it is stamped by
`POST /engage/opportunities/:id/replies-disabled` on a browser extension
detector's report, globally for every tenant, so the correction is SuperAdmin-only
by design.

**Body:** `{ "ids": ["<opportunityId>", …] }` — 1–200 ids.

**Response `200`:** `{ "restored": 1, "repliesReopened": 2 }`

- `restored` counts rows that were actually stamped; re-running a batch reports
  `0` rather than claiming work it did not do.
- `repliesReopened` counts replies moved `ERROR` → `QUEUE`. Only replies closed
  by *this* verdict are touched (matched on the error text the same write
  stamped) and only if they never went out — a reply with a `releaseURL`, a
  soft-deleted one, or one that failed for its own reason stays closed.
- Reopening is not optional garnish: `pickAutoReplyCandidates` skips an
  opportunity the org already has a reply row for, so clearing the stamp alone
  would leave the reporting org unable to draft against it ever again.

### Dashboard

Overview and data management for application-wide statistics.

#### GET /admin/dashboard

Get a global overview of the application's health and activity.

**Response Fields:**
- `total_organizations` (number): Total count of organizations in the system.
- `total_posts` (number): Total count of non-deleted, root posts.
- `total_integrations` (number): Total count of non-deleted social media integrations.
- `posts_today` (number): Number of posts created today.
- `errors_last_7d` (number): Number of posts that failed (ERROR state) in the last 7 days.
- `error_rate_7d` (number): Percentage of failed posts over total posts created in the last 7 days (e.g., `1.5` for 1.5%).
- `posts_by_state` (array): Breakdown of posts by their current state.
  - `state` (string): `DRAFT`, `QUEUE`, `PUBLISHED`, or `ERROR`.
  - `count` (number): Number of posts in this state.
- `integrations_by_platform` (array): Breakdown of active integrations by social platform.
  - `platform` (string): The provider identifier (e.g., `twitter`, `linkedin`).
  - `count` (number): Number of connected accounts for this platform.

**Response Example:**
```json
{
  "total_organizations": 150,
  "total_posts": 1250,
  "posts_by_state": [
    { "state": "PUBLISHED", "count": 1000 },
    { "state": "QUEUE", "count": 200 },
    { "state": "DRAFT", "count": 40 },
    { "state": "ERROR", "count": 10 }
  ],
  "total_integrations": 300,
  "integrations_by_platform": [
    { "platform": "linkedin", "count": 150 },
    { "platform": "twitter", "count": 150 }
  ],
  "posts_today": 25,
  "error_rate_7d": 0.8,
  "errors_last_7d": 2
}
```

#### POST /admin/dashboard/data-ticks/backfill

Manually trigger a backfill of daily statistics (DataTicks) for a specific date or date range. This is useful for correcting missing or corrupted historical analytics data.

| Query Param | Type | Required | Description |
|-------------|------|----------|-------------|
| `startDate` | string | Yes | Start date in `YYYY-MM-DD` format. |
| `endDate` | string | No | End date in `YYYY-MM-DD` format. Defaults to `startDate`. |

**Response:**
```json
{
  "backfilled": 10,
  "results": [...]
}
```

---

### Billing

Credit consumption. Every AI charge writes a `BillingRecord`; these endpoints are
how operations reads that ledger. All require `@SuperAdmin()`.

#### The business scene

`BillingRecord.businessType` is too coarse to answer "what did this feature cost
us": `ai_copywriting` alone covers the editor copilot, the agent chat, calendar
post generation and Engage reference posts, which have nothing in common
operationally. A **scene** is the product action that burned the credits —
declared as `businessType` + optional `subType` + optional `data` markers
(`surface`, `source`) in
[`billing-scene.ts`](../libraries/nestjs-libraries/src/database/prisma/ai-pricing/billing-scene.ts)
and compiled to SQL by
[`billing-records.query.ts`](../apps/backend/src/admin-api/billing-records.query.ts).

`GET /admin/billing/meta` is the authoritative list. Today:

| Scene | What it is |
|---|---|
| `copilot_editor` | Editor popup + CopilotTextarea autosuggestions (`/copilot/chat`). Accrued per window, so one row covers many keystroke pauses |
| `agent_chat` | One deliberate `/copilot/agent` turn |
| `post_generation` | Calendar agent generating a post |
| `engage_reference_post` | Post generated from an Engage opportunity used as reference |
| `image_generation_calendar` / `image_generation_chat` | Image generation, split by where it was invoked |
| `video_generation` | Not charged yet — expected to be empty |
| `engage_reply` | Engage reply draft, priced by length; counts against the monthly cap. The row also records the tokens every LLM call of the generation burned (retries included) and `data.generationModels`, so price can be compared with cost. A released (failed/aborted) generation keeps its tokens too — spend with no revenue |
| `post_overage_engage` / `post_overage_post` | A send beyond the plan limit, split the same way the ledger's `channel` is |
| `post_analytics` | One analytics-sync run for one integration |
| `operation_plan` | A project's operation plan (main generation plus every shrink call, one transaction) |
| `other` | Rows no definition claims — a billing call site with no scene, or a row predating the `subType` column. Filterable, so it cannot hide |

#### GET /admin/billing/records

The ledger. All filters optional and ANDed; `scene`, `status`, `businessType` and
`subType` each take a comma-separated set (max 30).

| Parameter | Notes |
|---|---|
| `scene` | Scene ids from `/meta`, incl. `other`. An unknown id matches nothing |
| `status` | `success` `pending` `failed` `unbilled` `accruing` `reserved` `released` `skipped` `internal` |
| `businessType`, `subType` | The raw columns, when the coarse split is what you want |
| `organizationId` \| `userId` | `userId` resolves to every org it owns |
| `source`, `surface`, `platform`, `projectId` | `data` JSON markers |
| `model` | Substring of the per-model `costItems` breakdown |
| `relatedId` | Exact business entity: post / media / opportunity / plan / integration |
| `taskId` | Partial idempotency key — a taskId embeds the entity it was built from |
| `transactionId` | Exact Aisee transaction id |
| `search` | Keyword over description / taskId / relatedId / transactionId / id. `%` and `_` are literals |
| `dateFrom`, `dateTo` | ISO 8601. A malformed value is **rejected** (400), never ignored |
| `minAmount`, `maxAmount` | Plain decimal credits. Malformed is rejected (400) |
| `sortBy` | `createdAt` (default) or `amount`. `amount` sorts **numerically** — the column is a decimal string |
| `sortOrder` | `asc` \| `desc` (default) |
| `page`, `pageSize` | `pageSize` max 200, default 50 |

Response: `{ records, totals, pagination }`. Each record carries its resolved
`scene` and a `tokens` summary:

```json
"tokens": { "total": 1400, "prompt": 1100, "completion": 300, "cached": 50 }
```

`total` is the sum of `quantity` over the record's **per_token** cost items —
per_image items are excluded because their `quantity` is an image count, not
tokens. `prompt` / `completion` / `cached` are **null** unless every per_token
item carries a split: a record written before the split was persisted, or an
accrual window spanning that change, reports its total and nothing else rather
than a split that does not account for it. **`totals` is the credit sum and count over the whole filtered set, not
the page** — that is the number to read after narrowing to one business.

The date and amount bounds are validated and rejected rather than ignored on
purpose: silently dropping one would answer with the entire ledger *and its
credit total* while the operator believes they are looking at a scoped window.
The scene and status sets are the opposite — open-ended by design, so an unknown
member narrows to nothing instead of failing the page.

#### GET /admin/billing/stats

The same filtered set, aggregated per scene: `count`, `totalAmount`, `avgAmount`
(**credits one charge of that business costs**), `minAmount`, `maxAmount`,
`lastAt`, a `byStatus` split, and `tokens`:

```json
"tokens": { "total": 41200, "prompt": 33000, "completion": 8200, "cached": 0,
            "avgPerCharge": 1373, "chargesWithSplit": 28,
            "chargesWithTokenData": 30 }
```

`chargesWithSplit` says how many of `count` carry a prompt/completion split — less
than `count` means the split describes only part of the bucket and the rest
predates it. `prompt` / `completion` / `cached` are null when none do.

`chargesWithTokenData` says how many of `count` contributed a token figure at all.
Less than `count` means some rows' tokens could not be read — their `costItems` does
not parse and their columns are not backfilled — so `total` is an under-count by
those rows. It is **not** a backfill-progress signal: while the fallback works,
backfilled and un-backfilled rows both contribute and it equals `count`.

Token usage is read from the denormalised `BillingRecord.totalTokens` /
`promptTokens` / `completionTokens` / `cachedPromptTokens` columns, which are summed
directly; rows written before those columns existed have them NULL, and for exactly
those rows the aggregate falls back to summing the `costItems` JSON until
`backfill-billing-record-token-columns.sql` has run. Both paths apply the same
all-or-nothing split rule as the write path: a row whose per_token items do not
*all* carry a prompt/completion split contributes nothing to `prompt` / `completion`,
because a partial sum would read as precise while failing to account for `total`.
`avgPerCharge` divides by `chargesWithTokenData`, not `count`.

`tokens` is **null**, and the response's `tokensAvailable` is false, only when the
token aggregate could not be read at all. The costItems fallback is a separate
statement because casting that TEXT column to jsonb is what PostgreSQL 15 has no
predicate to guard (16's `IS JSON` would); if it fails, the backfilled rows still
report and the rest stay visibly uncovered in `chargesWithTokenData`. Once every row
is backfilled the fallback is no longer issued and no JSON is parsed at query
time. Scenes with no matching row are omitted; `/meta`
is the list of every scene that can exist. The unclassified bucket is reported per
businessType (`id: "other:<businessType>"`), because blending two businesses there
would destroy the only diagnostic signal it carries.

#### GET /admin/billing/meta

The filter vocabulary, served from the registries so a client cannot drift from
what the backend actually writes: `scenes` (id, label, description, businessType,
subType), `statuses` (id, label, description, `actionRequired` — true only for
`pending`, `failed`, `unbilled`), `businessTypes`, `subTypes`, `dataFilterKeys`,
`sortFields`.

#### GET /admin/billing/summary

Counts by status and by (businessType, status). `healthy` is true when nothing is
`failed` or `pending`. Note the `byBusinessType` rows are per **(businessType,
status)** pair, not per business type.

#### GET /admin/billing/records/:id

One record with parsed `costItems`, its resolved `scene`, and the same `tokens`
object `/records` returns — `{ total, prompt, completion, cached }`, with the split
null unless every per_token item carries one. The four denormalised token columns
are deliberately NOT returned: `tokens` is the single contract, and publishing both
would give callers two sources for one number.

#### PATCH /admin/billing/associate/:taskId

Back-fill `relatedId` and/or `data` on a record whose business entity was created
after the charge (merge semantics).

#### POST /admin/billing/retry/:id · POST /admin/billing/retry-all-failed

Re-send a failed or still-accumulating deduction to Aisee. Refuses a record that
already succeeded, was skipped, or was billed internally.

---

## Key Files

- `apps/backend/src/admin-api/routes/admin-dashboard.controller.ts`
- `apps/backend/src/admin-api/routes/admin-settings.controller.ts`
- `apps/backend/src/admin-api/routes/admin-diagnostics.controller.ts`
- `apps/backend/src/admin-api/routes/admin-engage.controller.ts`
- `apps/backend/src/admin-api/routes/admin-billing.controller.ts`
- `apps/backend/src/admin-api/billing-records.query.ts`
- `libraries/nestjs-libraries/src/database/prisma/ai-pricing/billing-scene.ts`
- `libraries/nestjs-libraries/src/dtos/admin/admin-engage-query.dto.ts`
- `libraries/nestjs-libraries/src/dtos/admin/admin-billing-records-query.dto.ts`
- `libraries/nestjs-libraries/src/engage/engage.repository.ts` (diagnostic query methods: `findStuckScanCursors`, `findFailedKeywordScans`, `findDeadReplyAccounts`, `findEngageReplyErrors`)
- `libraries/nestjs-libraries/src/dtos/admin/ai-pricing.dto.ts`
- `libraries/nestjs-libraries/src/dtos/admin/settings-body.dto.ts`
- `libraries/nestjs-libraries/src/dtos/admin/settings-query.dto.ts`
