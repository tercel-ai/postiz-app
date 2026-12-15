# Operation Plan API Reference

## Overview

Operation plans turn a completed Aisee analysis task into a project-scoped publishing and Engage execution plan. The plan is owned by the current Postiz organization and the route project (`aisee-core.products.id`).

Base paths are mounted on the existing authenticated backend API. All requests require the normal Postiz session cookie.

> **Sending a plan's posts.** Materialization creates posts in `DRAFT` — they are
> not sent yet. Committing them to the send queue (DRAFT → QUEUE) resolves each
> post's send path (extension vs API) once; see
> [Publish method & the send queue](./posts-api.md#publish-method--the-send-queue).
>
> **Materialization also self-commits.** Right after creating (or re-creating, on
> a retry) a plan's DRAFT posts, generation calls the same commit method the
> "activate this plan" action below uses, scoped to just this plan. It is a no-op
> when Automation is not active for the project, so a project that has never
> turned Automation on is unaffected — but a project where Automation is
> **already** on has no OFF→ON edge left for the action below to catch, and
> without this call its freshly generated posts would sit in `DRAFT` forever. See
> [Plan (re)generation also commits](./automation-api.md#plan-regeneration-also-commits).
>
> The "activate this plan" action is
> [`POST /projects/:projectId/automation/publishing`](./automation-api.md#post-projectsprojectidautomationpublishing)
> with `commit: true`. The client does **not** name the plan — the route resolves
> the project's active plan server-side, which is both simpler (a plan's post ids
> are re-materialized when the plan is re-run, so a client-held id list goes
> stale) and safer (a plan id supplied by the client cannot belong to another
> project). [`POST /posts/schedule`](./posts-api.md#post-postsschedule) remains
> the entry point for hand-picked post ids only.
>
> This applies to POSTS only. A plan's Engage reply targets
> (`engagePolicies[].targetRepliesPerDay` / `keywordTargets`) are **not** activated
> by this call — today they are enforced as a send-time ceiling on replies a user
> initiates, not as a driver that sends them. See
> [Engage reply pacing](./engage/api.md).

## Create Operation Plan

```http
POST /projects/{projectId}/operation-plans
Content-Type: application/json
```

Creates an operation plan for a completed Aisee task. Within the organization, a request reuses an existing plan when the task, project, UTC start and end instants, and platform set all match. Reuse skips generation and a new charge. The same task can have other plans for different windows or platform sets.

**Generation is asynchronous.** On the real (non-`dryRun`) path the endpoint persists a stub row and returns it **immediately** with `status: "GENERATING"` and empty content (`contentItems`, `engagePolicies`, `data` not yet filled). LLM generation and billing then run in a background job that advances the row `GENERATING → BILLING_PENDING → READY` (or a terminal failure). Clients take the returned `id` and **poll [`GET /operation-plans/{id}`](#get-operation-plan-overview)** until `status` reaches a terminal state — do not treat the POST response as the finished plan. (`dryRun` is the exception: it runs generation inline and returns the finished preview in one call.)

### Path Params

| Parameter | Type | Required | Description |
|---|---|---|---|
| `projectId` | string | Yes | Opaque Aisee product id. Must match the source task's `product_id`. |

### Query Params

| Parameter | Type | Default | Description |
|---|---|---|---|
| `dryRun` | `"true"` \| `"1"` | off | **Preview mode.** Runs input validation, task resolution, and LLM generation + plan validation, then returns the generated plan **without** billing, persistence, or Post materialization. Use it to eyeball generation quality (and estimated token usage) before committing credits + DB rows. The LLM call still runs (real token cost to the platform), but **no user credit is deducted and nothing is written**. Any other value = the real flow. |

> **Dry-run response.** Same shape as the normal response plus `"dryRun": true`, `"status": "PREVIEW"`, `"id": null` (not persisted), and `"estimatedUsage"` — the **summed** token usage across the whole generation: the main structured-output call **plus every content-shrink call** (see [Billing & token accounting](#billing--token-accounting)). If a persisted plan matches every input used for idempotency, dry-run returns that existing plan read-only (with `dryRun: true`) — it never regenerates, reconciles billing, or re-materializes.

### Request Body

| Field | Type | Required | Description |
|---|---|---|---|
| `taskId` | string | Yes | Client analysis id retained for request compatibility. The server resolves the latest project analysis tree and verifies its project, owner, completion and usable result. The returned task id can differ from a cached client id. |
| `startAt` | string | Yes | UTC ISO 8601 instant. Must be in the future. |
| `endAt` | string | Yes | UTC ISO 8601 instant after `startAt`. For a 1–4 week picker window the following midnight is exclusive. See [automatic renewal](#automatic-renewal). |
| `platforms` | string[] | Yes | Non-empty list of requested platforms. Each must pass the `operation_plan.allowed_platforms` admin allowlist (empty allowlist = no restriction). A connected OAuth integration is **not** required — publishing is by-platform via the plugin, so a platform without an integration still yields DRAFT posts with a null `integrationId`. |
| `keywords` | string[] | No | Curated Engage keyword set for the plan's reply policies. When non-empty, these are used verbatim as the candidate keywords. When omitted or empty, the generator falls back — in priority order — to the AI-analyzed `result.code_web_analyzer.keywords` (semantic, analysis-derived), then to `product_snapshot.keywords` (short SEO/brand tags). Each keyword the generator actually targets is created as an `EngageKeyword` on the persist path (see the `keywordTargets` note below). |
| `executionRoutes` | object | No | Initial mapping of supported platform and `POST`/`REPLY` action to `{ integrationId: string | null }`. See [Update Operation Plan Execution Routes](#update-operation-plan-execution-routes). |


```json
{
  "taskId": "c3a923d7-fce1-4a02-bac2-98e25fb626b7",
  "startAt": "2026-07-20T00:00:00Z",
  "endAt": "2026-08-16T00:00:00Z",
  "platforms": ["x", "linkedin", "instagram"],
  "keywords": ["GEO", "AEO", "AI search visibility"]
}
```

### Response

`201 Created`

**Immediate response (new task).** The background job has not run yet, so content is empty and `status` is `GENERATING`:

```json
{
  "id": "operation-plan-uuid",
  "projectId": "aisee-product-id",
  "taskId": "c3a923d7-fce1-4a02-bac2-98e25fb626b7",
  "sourceTaskVersion": "v1",
  "campaignId": "campaign-uuid",
  "durationDays": 28,
  "platforms": ["x", "linkedin", "instagram"],
  "generatorVersion": "operation-plan-v1",
  "status": "GENERATING",
  "startsAt": "2026-07-20T00:00:00.000Z",
  "endsAt": "2026-08-16T00:00:00.000Z",
  "data": {},
  "contentItems": [],
  "engagePolicies": [],
  "errorCode": null,
  "errorMessage": null,
  "warnings": []
}
```

**Completed shape.** Once the background job reaches `READY`, the same fields are populated. You get this exact (flat) shape by **re-POSTing the same task, project, window and platform set** — the request is idempotent and returns the existing plan in whatever status it currently holds, so a matching repeat POST for an already-finished plan returns the full plan below directly. (To *poll* for readiness use `GET /operation-plans/{id}`, which returns a different `{ plan, posts, engageStats }` envelope — see [Get Operation Plan Overview](#get-operation-plan-overview) — not this flat record.)

```json
{
  "id": "operation-plan-uuid",
  "projectId": "aisee-product-id",
  "taskId": "c3a923d7-fce1-4a02-bac2-98e25fb626b7",
  "sourceTaskVersion": "v1",
  "campaignId": "campaign-uuid",
  "durationDays": 28,
  "platforms": ["x", "linkedin", "instagram"],
  "generatorVersion": "operation-plan-v1",
  "status": "READY",
  "startsAt": "2026-07-20T00:00:00.000Z",
  "endsAt": "2026-08-16T00:00:00.000Z",
  "data": {
    "title": "30-day GEO visibility push",
    "description": "Close the weakest AI-presence gaps (Claude, Perplexity) with owned corpus + third-party citations.",
    "baselineScore": 48.03,
    "targetScore": 72
  },
  "contentItems": [
    {
      "contentId": "D01",
      "utcDate": "2026-07-20T00:00:00.000Z",
      "themeKey": "positioning",
      "themeTitle": "AI search positioning",
      "platforms": [
        {
          "id": "11111111-1111-4111-8111-111111111111",
          "platform": "x",
          "content": "Publish-ready anchor post",
          "media": [],
          "thread": [
            {
              "id": "22222222-2222-4222-8222-222222222222",
              "content": "Follow-up reply that continues the point",
              "media": null
            }
          ],
          "subreddit": null
        },
        {
          "id": "33333333-3333-4333-8333-333333333333",
          "platform": "linkedin",
          "content": "A single self-contained post — no thread here",
          "media": [],
          "thread": null,
          "subreddit": null
        },
        {
          "id": "44444444-4444-4444-8444-444444444444",
          "platform": "reddit",
          "content": "A longer self-post that reads well on Reddit",
          "media": [],
          "thread": null,
          "subreddit": "webdev"
        }
      ]
    }
  ],
  "engagePolicies": [
    {
      "platform": "x",
      "themeTitle": "Helpful answers for GEO questions",
      "targetRepliesPerDay": 5,
      "dailyTargets": [
        { "date": "2026-07-25", "target": 3 },
        { "date": "2026-07-26", "target": 3 }
      ],
      "keywordTargets": {
        "kw_uuid_geo": 3,
        "kw_uuid_ai_search": 2
      },
      "enabled": true
    }
  ],
  "billingTransactionId": "aisee-transaction-id",
  "creditAmount": "0.250000",
  "errorCode": null,
  "errorMessage": null,
  "warnings": []
}
```

> **`data` (plan goal).** A JSON summary stored on the plan (separate from `planPayload`): `title` and `description` (LLM-generated campaign framing) plus `baselineScore` and `targetScore` (0-100). `baselineScore` is the source analysis's aggregate `total_score` (from `result.result.total_score`); `targetScore` is the LLM's realistic post-campaign estimate, clamped to `[baselineScore, 100]`. Present in the `dryRun` preview too.

> **`creditAmount`.** The total credits charged for the generation — the sum over **every** LLM call it made (main generation + each content-shrink call), each priced by its own model. See [Billing & token accounting](#billing--token-accounting). `null`/unset until the row reaches `READY`.

> **`targetRepliesPerDay` vs `dailyTargets`.** `targetRepliesPerDay` is the **default** daily reply target; `dailyTargets` overrides it for specific UTC dates (`YYYY-MM-DD`, inside the plan range, no repeats) — that is how a plan paces weekdays and weekends differently. A date not listed keeps the default; a `target` of `0` means "send nothing that day". The send-time pacing gate resolves the day's target this way, and `GET /operation-plans/:id` surfaces the resolved value per day as `engageStats[date][].targetRepliesPerDay`. `dailyTargets` may be an empty list when every day shares the default. Targets are **dated, never week-numbered** — the week is derivable from the date plus `startsAt`. An override the generator emits for a date **outside** the plan range, a repeated date, or a non-integer/negative target has no day to apply to, so it is **dropped** during generation (logged, that day simply keeps `targetRepliesPerDay`) — it does not fail the plan. What you receive is therefore always in-range and unique.

> **`keywordTargets` keys.** The generator produces `keywordTargets` keyed by **keyword TEXT**. On the real (persisting) path the backend maps each text to its `EngageKeyword.id` — creating the keyword under the project's Engage config if it doesn't exist yet — and stores the plan with **`EngageKeyword.id` keys** (as shown above), which is what pacing and the overview endpoint read. In a **`dryRun` preview the keys stay keyword text** and no `EngageKeyword` rows are created. Two keyword texts that normalize to the same keyword (e.g. `"AI"` / `"ai"`) collapse to one id, summing their targets.

> **Engage activation.** Plan-created keywords are `EngageKeyword.enabled = true` by default, and committing a plan also **enables the project's `EngageConfig`** (a freshly created project config is otherwise disabled). Both are required by the run gate — `EngageConfig.enabled = true` AND `EngageKeyword.enabled = true` — so the plan's keywords start scanning and replying immediately rather than sitting dormant until manually toggled on. Only the operation-plan path does this auto-activation; the general Engage config-family APIs still create configs disabled (opt-in). `dryRun` neither creates keywords nor enables anything.

`contentItems[].platforms[].id` is a required UUID reserved for the materialized `Post.id`. After the plan is marked `READY`, the server creates DRAFT `Post` rows with that id, `Post.title = contentItems[].themeTitle`, `Post.settings.themeKey = contentItems[].themeKey`, and `Post.operationPlanId = plan.id`. Repeating the same request reuses the existing plan and skips already-created posts by `Post.id`; it does not create duplicates. A platform entry with a `thread` materializes into **multiple chained `Post` rows** (one per part) — see the `thread` note below.

> **Reading the materialized posts.** `GET /posts` and `GET /posts/list` filter on that column two ways: `?operationPlanId=<id>` for one plan's posts, and `?hasOperationPlan=true|false` to split plan-generated posts from everything created outside a plan. See [posts-list-module.md](./posts-list-module.md#operation-plan-filters).

> **`thread` (native multi-part posts).** Each `contentItems[].platforms[]` entry carries a `thread` field: an **ordered list of follow-up posts** that publish as a native reply-chain beneath the entry's `content` (on X a tweet thread; on Reddit the self-post followed by top-level comments). `content` is always the anchor/first post; `thread` holds posts 2..N in reading order. **`null` or `[]` means a single post** — the model decides per platform whether a thread earns its place and how long it runs.
>
> - **The model decides, not the client.** There is no request-side thread control; the generator chooses whether/how many based on the theme (multi-step how-tos, data stories, and detailed arguments thread well; announcements and single hooks stay one post). It leans toward threading on X and single posts elsewhere.
> - **Max length.** At most `operation_plan.max_thread_parts` follow-up parts (admin Setting, **default 3** → 4 posts total including the anchor). Anything longer is truncated server-side, keeping the leading parts. **`0` disables threads entirely** — the generator is told to omit them and any it produces anyway are dropped. Editable in aisee-manage → 运营计划.
> - **Platform capability.** Only platforms whose Postiz provider supports follow-up posting (the `comment` capability — the same flag the publisher's `isCommentable` checks) can be threaded. A `thread` generated for an unsupported platform is dropped (set to `null`) before persistence, so a non-threadable platform always shows `thread: null`.
> - **Each part is a full post.** Every thread part has its own required UUID `id` (globally unique across the plan, stable across re-materialization) and its own `content` + nullable `media`, and each **independently** obeys the platform character budget — the same hard gate as the anchor.
> - **Materialization = a `parentPostId` chain.** On `READY`, the anchor becomes a `Post` with `parentPostId: null` and each part becomes a child `Post` whose `parentPostId` points at the **previous** part (a chain, not a star — this is exactly what the publisher walks). All parts share the anchor's `Post.group`; order is carried by the chain itself, not by `publishDate`. The `GET /operation-plans/{id}` overview returns these child posts too, each with its `parentPostId`, so a client can nest them.

**X paragraph formatting.** The main generation, missing-platform backfill, and model-based shortening prompts ask for one blank line (`\n\n`) between distinct points in each X body. The same rule applies to standalone posts, thread anchors, and each follow-up. A body with one point can stay in one paragraph. The existing weighted character limit applies to each body, including its line breaks.

> **`subreddit` (Reddit targeting).** Unlike X, a Reddit post cannot publish from content alone — the submit API hard-requires a target **subreddit**, a **title**, and a post **type**. So every `reddit` platform entry is assigned a validated subreddit **before materialization**, and a Reddit post that resolves to no valid target is **dropped** (a content item left with no platforms is dropped entirely) rather than persisted as an unpublishable draft. On non-Reddit platforms `subreddit` is always `null`.
>
> - **Tier 1 — reuse the project's monitored channels.** If the project's `EngageConfig` has enabled channel-scope `EngageTrackedAccount` rows (`platform = "reddit"`), those subreddits are used directly (round-robin, largest `audienceSize` first), skipping the LLM's proposal. Curated channels are trusted: kept even when the public probe can't be reached, dropped only on a definitive *link-only* or *no-longer-exists* verdict.
> - **Tier 2 — validate the LLM's proposal.** With no monitored channels, the generator proposes a `subreddit` (bare name, no `r/`), which is validated against Reddit's **public** API (OAuth-free, via the same loid/proxy WAF-bypass the Engage scanner uses): `about.json` must show the subreddit **exists**, is **public**, and **accepts text (self) posts**, and `new.json` must show a post within the **last 48 hours** (activity check). All checks pass → the post is kept; any check fails → the post is dropped.
> - **Write-back.** A Tier-2 subreddit that validates and isn't already monitored is persisted into the project's `EngageConfig` as a channel-scope `EngageTrackedAccount` (the API still speaks `channelId`; it is stored as the canonical lowercase `username`). The next plan then takes the cheaper Tier-1 path, and Engage scanning picks the community up too. Write-back is best-effort — a duplicate or failure never fails generation.
> - **Idempotency & failure.** Resolution runs once during generation and is stored in `planPayload`, so every materialize path (main, idempotent retry, sweeper recovery) reads the same result. If resolution errors out, Reddit posts fall through unresolved and are dropped at materialize — the paid generation still completes for the other platforms.
> - **Residual publish-failure risk (accepted).** Public validation reduces but cannot eliminate Reddit submit failures, because the OAuth-free path cannot see everything the actual submit enforces:
>   - **Flair-forced subreddits.** `is_flair_required` needs the OAuth `post_requirements` endpoint, so it is always emitted **`false`**. A subreddit that silently forces post flair will still reject the submit.
>   - **Account-level gates.** "Others posted in the last 48h" proves the community is *alive*, not that *this account* may post there — karma/age thresholds and approved-user-only (restricted) subreddits still 403 at submit despite showing recent posts.
>   - **Text-only.** Reddit posts are materialized as `type: "self"` (text); any generated `media` is ignored for Reddit.
>   These are only fully solved by an OAuth-authenticated pre-check or by attempting the actual submit.

### Billing & token accounting

`creditAmount` reflects the **full LLM cost of the generation** — not just the main structured-output call. A single generation can fire several LLM calls:

1. **One main generation call** — produces the whole plan (content items, engage policies, goal).
2. **N shrink calls** — one per piece of content that exceeds its platform character budget (an over-limit anchor **or any over-limit thread part**). Each is a separate LLM call that rewrites the text down to the budget before the plan is accepted, so a plan with several long posts bills several shrink calls on top of the main one.

**Every one of these is billed.** Each usage record is priced by **its own model** — the main generation and the shrink calls may run on different models (shrink defaults to a cheap/fast model) — and all are charged as a **single transaction** with a per-call `cost_items` breakdown. `creditAmount` on the `READY` row is the sum of that breakdown; the dry-run `estimatedUsage` is the summed token count of the same set of calls.

Caveats:

- **Provider-internal retries** of a *failed* attempt are not billed — the provider returns no usage for a failed call, so there is nothing to charge (only the successful attempt's tokens count).
- **Recovery re-drives are not double-charged.** If the generation sweeper (`resumeStuckGenerations`) or billing reconciliation re-runs a stuck row, billing is **idempotent on the plan id** (`taskId: operation_plan:{id}`) — the re-run's LLM tokens are intentionally not billed again, so a slow/recovered plan is never charged twice.

### Status Values

The real (non-`dryRun`) path is a background state machine. The POST returns synchronously in `GENERATING`; every later transition happens off-request and is observed by polling `GET /operation-plans/{id}`.

```
GENERATING ──▶ BILLING_PENDING ──▶ READY        (happy path)
    │                  │
    │                  └──────────▶ BILLING_FAILED   (credit deduction rejected)
    └─────────────────────────────▶ FAILED           (generation failed)
```

| Status | Terminal? | Meaning | What to do |
|---|---|---|---|
| `GENERATING` | no | Stub persisted; LLM generation is running (or a crashed worker's row is awaiting the sweeper). Content fields are empty. This is what a fresh POST returns. | Keep polling. |
| `BILLING_PENDING` | no | Generation finished and the plan is persisted; credit confirmation is in flight (or awaiting reconciliation after a lost response). Content is populated; `billingTransactionId`/`creditAmount` are not yet set. | Keep polling. |
| `READY` | **yes** | Plan generated **and** billing confirmed (or skipped). `contentItems`/`engagePolicies`/`data` populated; DRAFT `Post` rows materialized. | Render the plan. |
| `BILLING_FAILED` | **yes** | Generation succeeded but credit deduction was rejected (e.g. insufficient credit at confirm time). `errorCode: CREDIT_DEDUCTION_FAILED`, `errorMessage` carries the rejection reason — an orchestrator message verbatim, or, when the billing service answered with a non-2xx, a collapsed `Credit deduction failed (billing service returned HTTP <status>)` (the raw upstream body stays in the server log). | Stop polling; surface a billing error. |
| `FAILED` | **yes** | Generation itself failed (LLM/validation error). `errorCode: GENERATION_FAILED`, `errorMessage` carries the specific reason. Aisee is notified directly so `product.result.operation_plan_status` is flipped to `failed`. | Stop polling; surface a generation error. |

> **Why it failed (`errorCode` + `errorMessage`).** Because generation is asynchronous, a background failure has no HTTP response to land in — the reason is persisted on the row and returned by **both** plan-returning shapes (the flat POST record and the top level of `GET /operation-plans/{id}`, next to `status`).
>
> - `errorCode` — stable machine value to branch on: `GENERATION_FAILED` or `CREDIT_DEDUCTION_FAILED`.
> - `errorMessage` — the specific, human-readable reason to show the user, e.g. `"Generated plan produced no content for requested platform(s): reddit — every requested platform must receive at least one post"` or an insufficient-credit message. It is the validation/provider message only (never a stack trace) and is truncated at 500 characters.
>
> Both are `null` on every non-failed status, and are **cleared** when a row later reaches `READY` — which in practice means a `BILLING_PENDING` row that reconciliation later confirms. `FAILED` and `BILLING_FAILED` end normal progress polling. See [Automatic renewal](#automatic-renewal) for bounded generation retries and explicit billing recovery. Render `errorMessage` when present and fall back to a generic message keyed off `errorCode` when it is `null` (rows that failed before this field existed).

> **Durability.** A `GENERATING` row whose worker crashed mid-run is re-driven by the generation sweeper (`resumeStuckGenerations`, every ~interval, rows untouched > `OPERATION_PLAN_GENERATION_STALE_MS`); a `BILLING_PENDING` row whose confirmation was lost is retried by `reconcileBillingPending`. A third crash window sits between them and `READY`: the status write and materialization (create → align → auto-commit) are separate awaits with no transaction spanning them, so a crash anywhere in that sequence can leave a row `READY` with zero `Post`s, or with `Post`s that never got past `DRAFT`. `resumeIncompleteMaterializations` re-drives both cases (rows untouched between `OPERATION_PLAN_MATERIALIZATION_STALE_MS` and `OPERATION_PLAN_MATERIALIZATION_MAX_AGE_MS`, skipping any plan whose `contentItems` were legitimately pruned to empty). The upper bound matters here in a way it does not for the other two sweepers: a plan that fully committed never touches `updatedAt` again, and a project with Automation off is *expected* to hold `DRAFT` posts indefinitely — without a ceiling those would eventually crowd out the oldest-first, limited-take query and starve a genuinely-recent stuck plan. Past the ceiling, recovery falls back to the existing manual paths (toggling Automation, an explicit `commit`, or a same-params `create()` retry) rather than being polled forever. All three sweepers are idempotent on the plan id, so a slow row is never double-billed or double-materialized. In practice a stuck row still converges to a terminal state without a new POST.

### Errors

These are **synchronous** rejections raised during request validation (task resolution, allowlist, duration, credit pre-check) — the request fails and **no plan row is created**. Once the endpoint has returned a `GENERATING` stub, later failures are **not** HTTP errors: they surface as a terminal `status` (`FAILED` / `BILLING_FAILED`) on the polled plan (see [Status Values](#status-values)).

| Status | Code | Meaning |
|---|---|---|
| `400` | `DURATION_EXCEEDS_MAX` | Requested range exceeds the configured maximum duration. |
| `400` | `PLATFORM_NOT_ALLOWED` | One or more requested platforms are excluded by the `operation_plan.allowed_platforms` admin allowlist. |
| `400` | n/a | `taskId`, `startAt`, `endAt`, or `platforms` failed validation. |
| `402` | `INSUFFICIENT_CREDIT` | The organization cannot be charged for generation. |
| `404` | `TASK_NOT_FOUND` | Task is missing, belongs to a different Aisee user, or belongs to a different project. |
| `409` | `TASK_NOT_READY` | Task is not completed or has no usable result. |
| `503` | `AISEE_UNAVAILABLE` | Aisee task lookup is unavailable. |
| `503` | `OPERATION_PLAN_UNAVAILABLE` | Required generation or billing dependencies are not configured. |

## Get Active Plan Id

```http
GET /projects/{projectId}/operation-plans/active
```

The one entry point a client needs before calling anything else plan-scoped:
resolves the project's current active plan ("active" = `status: READY` and
`startsAt <= now <= endsAt` — the SAME definition `GET /operation-plans/{id}`'s
overview, the engage reply pacing gate, and the auto-reply driver all already
use, so a client never ends up with a different notion of "active" than the
backend's). Exists so a client resolves the id itself instead of inventing its
own source (a locally-cached id from an unrelated flow, say) that can silently
diverge from what the backend would actually schedule/reply against.

### Path Params

| Parameter | Type | Required | Description |
|---|---|---|---|
| `projectId` | string | Yes | `aisee-core.products.id`. |

### Response

`200 OK`

```jsonc
{ "id": "operation-plan-uuid" }
```

`{ "id": null }` when the project has no active plan — a normal state (not yet
generated, or between plans), never a `404`. Follow up with
[`GET /operation-plans/:id`](#get-operation-plan-overview) for the full detail
(posts, engage stats), or
[`POST /projects/:projectId/automation/publishing`](./automation-api.md#post-projectsprojectidautomationpublishing)
`{ commit: true }` to activate it.

> The Automation page does not call this endpoint directly — it reads
> [`GET /projects/:projectId/automation`](./automation-api.md#get-projectsprojectidautomation),
> which returns the active plan's send-queue rollup and the project's
> publishing/reply settings in one project-scoped call. Note it does NOT return
> the plan's id: the client never names a plan anywhere, since the commit route
> resolves the project's active one server-side.

---

## Update Operation Plan Execution Routes

```http
POST /projects/{projectId}/operation-plans/{id}/execution-routes
Content-Type: application/json
```

Updates the plan's saved sending routes and explicitly selected drafts. The caller needs access to the active project and account-bound sending must be enabled.

| Field | Type | Description |
|---|---|---|
| `executionRoutes` | object | Map each supported platform and `POST` or `REPLY` action to `{ integrationId: string | null }`. |
| `expectedRevision` | integer | Current plan execution revision used for optimistic concurrency. |
| `drafts` | array | Up to 500 distinct drafts with `id` and `expectedRouteRevision`. Drafts must still be editable. |
| `requestId` | string, optional | Idempotency key for the route update. Reusing the same key with the same payload reuses the recorded result. |

The response contains `executionRevision`, `executionRoutes`, and `updatedDraftIds`. A stale plan or draft revision is a conflict. The endpoint returns `503 PROJECT_ACCOUNT_BINDINGS_DISABLED` when the capability is disabled.

## Get Operation Plan Overview

```http
GET /operation-plans/{id}
```

Returns the persisted plan summary, every `Post` generated under the plan, the Engage reply pacing grid for the plan's date range, the plan's Engage reply targets (`engagePolicies`), and the flat list of keywords those policies reference (`engageKeywords`). The lookup is organization-scoped.

### Path Params

| Parameter | Type | Required | Description |
|---|---|---|---|
| `id` | string | Yes | `OperationPlan.id`. |

### Response

`200 OK`

```json
{
  "status": "READY",
  "errorCode": null,
  "errorMessage": null,
  "plan": {
    "id": "operation-plan-uuid",
    "projectId": "aisee-product-id",
    "taskId": "c3a923d7-fce1-4a02-bac2-98e25fb626b7",
    "campaignId": "campaign-uuid",
    "platforms": ["x", "linkedin"],
    "status": "READY",
    "startsAt": "2026-07-20T00:00:00.000Z",
    "endsAt": "2026-08-16T00:00:00.000Z",
    "data": {
      "title": "30-day GEO visibility push",
      "description": "Close the weakest AI-presence gaps (Claude, Perplexity) with owned corpus + third-party citations.",
      "baselineScore": 48.03,
      "targetScore": 72
    }
  },
  "posts": [],
  "engageStats": {
    "2026-07-20": [
      {
        "platform": "x",
        "themeTitle": "Helpful answers for GEO questions",
        "targetRepliesPerDay": 5,
        "keywords": [
          {
            "keywordId": "kw_uuid_geo",
            "keyword": "GEO",
            "actualReplies": 1,
            "targetReplies": 3
          },
          {
            "keywordId": "kw_uuid_ai_search",
            "keyword": "AI search",
            "actualReplies": 0,
            "targetReplies": 2
          }
        ]
      }
    ]
  },
  "engagePolicies": [
    {
      "platform": "x",
      "themeTitle": "Helpful answers for GEO questions",
      "targetRepliesPerDay": 5,
      "dailyTargets": [
        { "date": "2026-07-25", "target": 3 },
        { "date": "2026-07-26", "target": 3 }
      ],
      "keywordTargets": {
        "GEO": 3,
        "AI search": 2
      },
      "enabled": true
    }
  ],
  "engageKeywords": ["GEO", "AI search"]
}
```

`plan.data` is the plan-level goal summary (see the `data` note under Create). It is `null` for legacy plans created before this field existed.

> **While the plan is still generating.** This endpoint always returns `200` — it does not 404 or block on an in-flight plan. Until the top-level `status` (also retained as `plan.status` for backward compatibility) reaches `READY`, the plan is a stub: `data` is `{}`, `posts` is `[]`, and `engageStats` is `{}` (content, DRAFT posts, and pacing are only filled in once the plan is `READY`). **`status === "READY"` is the only reliable readiness signal — never infer readiness from whether `posts`/`data` are empty**, or you will treat a `GENERATING` plan as an empty one.

> **When the plan failed.** A terminal failure looks like a permanently empty plan, so read the top-level `errorCode` / `errorMessage` (sibling of `status`, both `null` unless the plan is `FAILED`/`BILLING_FAILED`) and render the reason instead of an empty state — see [Why it failed](#status-values). Example:
>
> ```json
> {
>   "status": "FAILED",
>   "errorCode": "GENERATION_FAILED",
>   "errorMessage": "Generated plan produced no content for requested platform(s): reddit — every requested platform must receive at least one post",
>   "plan": { "id": "operation-plan-uuid", "status": "FAILED", "data": null },
>   "posts": [],
>   "engageStats": {},
>   "engagePolicies": [],
>   "engageKeywords": []
> }
> ```

`engageStats` is keyed by UTC date; **each day is an array with one entry per platform** (a plan can span x/linkedin/instagram, each with its own Engage policy). Each entry carries that platform's `themeTitle`, the **resolved** `targetRepliesPerDay` for that day (the policy's `dailyTargets` override when one exists, else the default), and a `keywords` array — every keyword item has the persisted `EngageKeyword.id`, display text, actual replies sent on that platform that UTC day, and the configured target. `actualReplies` counts replies whose linked `Post.publishDate` falls on that UTC date **and** whose opportunity is on that platform. A keyword configured under two platforms appears once per platform (not summed).

`engagePolicies` is the plan's Engage reply **targets** (the configuration behind `engageStats`), one entry per platform policy. Unlike the persisted `planPayload` — where `keywordTargets` is keyed by `EngageKeyword.id` — the overview **re-keys `keywordTargets` by keyword TEXT** so consumers never see raw ids; a keyword id that no longer resolves (the `EngageKeyword` was deleted since the plan was generated) is dropped from `keywordTargets` rather than leaked as a bare uuid. Every policy is returned including disabled ones, each carrying its own `enabled` flag, `targetRepliesPerDay` default, and `dailyTargets` overrides (see the pacing note under [Create](#create-operation-plan)). This array is `[]` when the plan has no `engagePolicies` yet (e.g. still `GENERATING`).

`engageKeywords` is the flat, de-duplicated list of the keyword **texts** referenced across all `engagePolicies` — a convenience for rendering the plan's keyword set without walking every policy's `keywordTargets`. It is `[]` when there are no resolvable keywords.

### Errors

| Status | Meaning |
|---|---|
| `404` | The plan does not exist for the current organization. |

## Admin Settings

Seeded on backend boot (`OperationPlanService.onApplicationBootstrap`, insert-if-absent — an operator's value is never clobbered), so they appear in the admin Settings UI with a description and default. Editable in **aisee-manage → 配置管理 → 运营计划** (`/post/operation-plan-config`).

| Key | Type | Default | Effect |
|---|---|---|---|
| `operation_plan.max_duration_days` | number | `30` | Max plan length in whole days; a longer range → `400 DURATION_EXCEEDS_MAX`. |
| `operation_plan.allowed_platforms` | json (string[]) | `[]` | Allowlist of platforms **this generator** may use. **Empty = no extra restriction.** Violations → `400 PLATFORM_NOT_ALLOWED`. Scoped to plan generation only: the user integration catalog, Engage scan platform list and per-platform draft caps read the separate global catalog `providers.user_allowed_platforms` (see [Global platform catalog](./organization-sending-modes.md#global-platform-catalog)). |
| `operation_plan.platform_cadence` | json | per-platform defaults | Advisory publishing rhythm fed to the generator as **input** (`platformPlaybook`). Weekly post counts are **not** enforced by a numeric validator. A requested platform with no non-empty entry falls back to its built-in default, else a generic rhythm. See [Platform generation rules](#platform-generation-rules). |
| `operation_plan.max_thread_parts` | number | `3` | Max follow-up posts in a generated thread (anchor separate → full chain is 1 + this). Over-long threads are truncated. **`0` disables threads.** Only platforms whose provider supports follow-up posting (`comment` capability, e.g. x/reddit) are ever threaded. |
| `operation_plan.publish_time_jitter_minutes` | number | `30` | Random `±N` minutes applied to each generated post's `publishDate` at materialization, so a plan does not fire every post at the same clock time day after day (the model gives zero time-of-day guidance on its own). `0` disables jitter. Clamped to the same UTC calendar day it was generated for. A thread's segments share **one** jittered time (rolled once per content item, not once per segment). |

> **Constraining WHAT time of day a platform publishes at** (not just de-clustering) is a separate, `extension_publish.*`-namespaced setting resolved at plan **activation** rather than generation — see [per-platform publish time window](automation-api.md#per-platform-publish-time-window). A **project** may narrow the admin window further through the Automation API.

> **Clients read these from `GET /engage/config`.** Its response carries an `operationPlan: { maxDurationDays, allowedPlatforms }` block so a plan-creation UI can bound its date range and platform picker without an extra request. There, `allowedPlatforms` is the **raw allowlist, returned verbatim** — it is **not** intersected with connected integrations, so an allowlisted-but-unconnected platform is still offered (it is still plannable; POST accepts it). This keeps the picker in lockstep with the create endpoint's single platform gate. `platform_cadence` is **not** exposed — it is generator-only steering.

> **Empty allowlist.** When `operation_plan.allowed_platforms` is unset/empty the create endpoint is **unrestricted** (any platform is accepted), but `GET /engage/config` returns `allowedPlatforms: []` — a picker cannot enumerate "anything". So an empty array there means "the admin hasn't scoped platforms; configure the allowlist to drive the picker", **not** "no platform available". A client that wants to plan a platform while the allowlist is empty can still POST it directly. A new plan's picker does not offer historical platforms disallowed by the current setting; read-only plan details and task filters still show those historical platforms.

> **Allowlist picker options (`GET /admin/social-providers`).** The aisee-manage allowlist / cadence pickers are populated from `GET /admin/social-providers` (SuperAdmin), which returns `[{ identifier, name }]` for **every** registered social provider — the same registry the publisher uses — so the picker never drifts from what the backend actually implements. It replaced a hardcoded subset. Listing a provider there does not by itself make it publishable, and it is **not** checked against connected Integrations either: `operation_plan.allowed_platforms` is applied to the requested platform list as-is, and a platform without an integration still yields DRAFT posts with a null `integrationId` (see the `platforms` field note on create).

> **Per-platform character limits.** The generator's hard content ceiling for each platform is read from that platform's own provider `maxLength()` — the exact limit the publisher enforces — so it covers **every** provider (and variants like `linkedin-page`, `mastodon-custom`) from a single source of truth, with a `3000`-char default only for an unrecognized platform. The **soft budget** the model is told to write to is that hard limit capped at 3000 chars (X is hand-tuned to 240 under its weighted 280), so a platform with a huge ceiling (facebook 63206, blog providers 100000) still yields concise, marketing-appropriate posts rather than novels. Content over the hard ceiling is shrunk to fit before the plan is accepted (see [Billing & token accounting](#billing--token-accounting) for how those shrink calls are billed).

### Platform generation rules

For `toutiao`, the generator is instructed to write the micro-post body (`contentItems[].platforms[].content`) in Simplified Chinese, including during platform backfill and model-based shortening. Brand names and technical terms can keep their conventional spelling. The instruction applies only to Toutiao bodies in newly generated plans.

`operation_plan.platform_cadence` controls the editorial publishing guidance supplied to the LLM as `platformPlaybook`. The generator derives counts from the actual UTC dates and treats weeks as ISO calendar weeks (Monday–Sunday, including partial first/last weeks). The weekday preference applies when a platform playbook leaves the weekday and weekend rhythm unspecified. The default for `toutiao` targets one micro-post on every date in the plan range, including weekends. The model determines weekly counts and partial-week volume, and plan validation accepts otherwise valid plans that vary from the guidance. Send-time pacing continues to use its existing rules.

If the primary generation leaves `toutiao` without posts, backfill uses the same UTC date list and effective `platformPlaybook.toutiao` guidance, including any admin override. Backfill supplies one item for each other platform that the primary generation omitted.

The built-in defaults in `OperationPlanService` are:

| Platform identifier | Publishing cadence | Citation weight |
|---|---|---|
| `x` | 1 post per weekday. When threads are enabled, 1 weekday post per ISO week is a thread and counts as that day's post. Post on weekends only when there is worthwhile material. | medium |
| `linkedin` | 3–4 posts per week | medium |
| `instagram` | 3–5 posts per week | low |
| `reddit` | 2–3 self-posts per week across relevant subreddits | high |
| `medium` | 1–2 articles per week | medium |
| `devto` | 1–2 articles per week | medium |
| `hackernews` | 1–2 submissions per week | medium |
| `quora` | 2–3 answers per week | medium |
| `toutiao` | 1 micro-post per calendar day, including Saturdays and Sundays | unspecified |
| Any other requested identifier without configured guidance | 2–3 posts per week | unspecified |

These are application defaults, not platform-mandated limits. `citationWeight` is the team's qualitative priority supplied to the model; it is not a numeric multiplier, measured citation probability, or guaranteed score improvement. The prompt allows extra volume to favor higher-citation channels and weaknesses in the analysis, while requiring coverage of every requested platform.

**Counting generated content.** Count the entries in `contentItems[].platforms[]` matching each platform, grouped by the item's UTC date/week. Do not use `contentItems.length` as a per-platform count: one item can contain X, LinkedIn, and Medium variants and counts once for each. Each platform entry is one publishing item, even when it has a thread; materialization creates a separate `Post` row for the anchor and each follow-up. For example, four full weeks of the default LinkedIn rhythm suggest 12–16 publishing items, and Instagram suggests 12–20; these are planning expectations, not acceptance criteria. A full week under the X default has a target of five weekday publishing items, one of them a thread when threads are enabled. Weekend items depend on the available material.

**Configuration fields and fallback.** The setting value is an object keyed by platform identifier. Each entry may contain optional string fields `cadence` (publishing frequency), `citationWeight` (citation priority/rationale), and `notes` (additional editorial instructions). Only requested platforms are forwarded to the generator. Every requested platform gets an entry: its configured entry when at least one field contains non-blank string guidance, otherwise its built-in default, otherwise the generic `2-3 posts per week` rhythm. Malformed maps/entries and invalid or blank fields are ignored. The configured entry **replaces the whole platform entry**; fields are not individually merged with defaults. For example, `{ "linkedin": { "citationWeight": "high" } }` forwards only that weight and does not retain the built-in `3-4 posts per week` cadence. Include `cadence` when frequency matters. LinkedIn profiles and pages share the canonical `linkedin` generation slot: edit `linkedin` for both. A legacy `linkedin-page` setting is used only when no usable `linkedin` entry exists.

**Admin API response.** `GET /admin/settings/operation_plan.platform_cadence` returns `{ key, value }`, where `value` contains the **effective rules for every currently supported operation-plan platform**, using the same resolver as generation: database-configured entry → built-in platform default → generic `2-3 posts per week` rhythm. The platform set comes from the same registry as `GET /admin/social-providers`, with `linkedin-page` folded into `linkedin`, independently of connected accounts and `operation_plan.allowed_platforms`; stored identifiers outside that set are omitted except for the legacy LinkedIn fallback described above. A missing setting still returns `200` with defaults. Other `GET /admin/settings/:key` responses retain their stored-value behavior and `404` for a missing setting, with one documented exception: `providers.user_allowed_platforms` returns `200 { key, source, value }` (never `404`) and validates writes with `400 INVALID_USER_PROVIDER_ALLOWLIST` — see `docs/admin-api.md`.

Existing settings are preserved on backend boot. For example, if the database contains only X, LinkedIn, and Instagram, this GET response also includes Reddit, Medium, Dev.to, Hacker News, Quora, and all other supported operation-plan platforms with their fallback rules. Resolving this response does not write defaults back to the database. The following is an **excerpt** of that response; the real `value` includes every canonical operation-plan platform:

```json
{
  "key": "operation_plan.platform_cadence",
  "value": {
    "x": {
      "cadence": "1 post per weekday. When threads are enabled, make 1 of those weekday posts per ISO week a thread, counting it as that day’s post. Post on weekends only when there is worthwhile material.",
      "citationWeight": "medium — Grok reads X directly; threads split into data points are more quotable"
    },
    "linkedin": {
      "cadence": "3-4 posts per week",
      "citationWeight": "medium — B2B authority signal"
    },
    "instagram": {
      "cadence": "3-5 posts per week",
      "citationWeight": "low — rarely cited as a text source"
    },
    "reddit": {
      "cadence": "2-3 self-posts per week across relevant subreddits",
      "citationWeight": "high — Reddit threads are a top retrieval source for AI search engines"
    },
    "medium": {
      "cadence": "1-2 articles per week",
      "citationWeight": "medium — long-form articles get indexed and quoted"
    },
    "toutiao": {
      "cadence": "1 micro-post per calendar day, including Saturdays and Sundays"
    },
    "mastodon": {
      "cadence": "2-3 posts per week"
    }
  }
}
```

When updating through `PUT /admin/settings/operation_plan.platform_cadence`, send `{ "type": "json", "value": { ... } }`; the stored value is the platform map, not the GET response's `{ key, value }` envelope. PUT still replaces the stored map: send only the overrides you intend to persist. Saving the entire effective GET map makes its fallback entries explicit database overrides. Updates affect subsequent GET responses and generation calls, not content already generated or an idempotent request returning an existing plan.

**Save and apply.** After PUT succeeds, each new plan generation reads the setting again (no cadence cache) and forwards the saved `cadence`, `citationWeight`, and `notes` for its requested platforms as `platformPlaybook`. This applies to dry-run previews and newly created asynchronous plans. Use a new task or a different valid window or platform set to test the update. Retrying the original request reuses the existing plan. An asynchronous generation already started keeps the rules resolved for that request; saving new rules does not rewrite an in-flight or completed plan. Removing a platform override from the saved map restores its default on the next generation.

Publishing frequency is separate from Engage reply pacing (`engagePolicies[].targetRepliesPerDay` / `dailyTargets`). Changing `platform_cadence` does not set a daily reply quota. Likewise, `operation_plan.max_thread_parts` limits follow-ups **per thread**, not threads per week. Inspect a new task's `dryRun` preview to see the actual per-platform counts produced for the requested range.

> **Platform coverage guarantee.** The generation prompt requires content for **every requested platform**, and the plan is validated after generation: a plan missing any requested platform is rejected (the row goes `FAILED` / `GENERATION_FAILED`, nothing is billed or materialized). Score-driven weighting only shifts volume between platforms — it can never drop one to zero.

## Integration-testing Quickstart

End-to-end recipe for exercising generation against a real Aisee task. The order matters: **preview first (free, no writes), then commit (bills credits, writes rows)**.

### 0. Prerequisites

| Requirement | Notes |
|---|---|
| Postgres | The app DB. **Do not run `prisma db push`** to add plan columns — it drops the hand-made `EngageOpportunity_postContent_trgm_idx` (not declarable in `schema.prisma`). Apply the SQL under `libraries/nestjs-libraries/src/database/prisma/migrations/` instead, then `prisma generate`. |
| **Temporal on `:7233`** | The backend **refuses to boot** without it: `TemporalRegister.onModuleInit` connects at startup, and the failure surfaces as `Backend failed to start on port 3000` with a raw `14 UNAVAILABLE ... ECONNREFUSED ::1:7233`. operation-plan itself never uses Temporal — it's just a boot dependency. |
| Elasticsearch | **Not required.** `docker-compose.dev.yaml` sets `ENABLE_ES=true`, but ES 7.17 **crashes on Apple Silicon** (`Exited 134`), leaving Temporal stuck on `Waiting for Elasticsearch`. Postgres visibility supports everything this app needs (custom search attributes + `workflow.list` queries). Start Temporal with `ENABLE_ES=false`. |
| LLM provider | Generation calls `OpenaiService.generateStructuredText`. With `IMAGE_PROVIDER=openrouter` (and no `OPENAI_API_KEY`) it routes to OpenRouter using `OPENROUTER_TEXT_MODEL`. |
| Aisee orchestrator | `AISEE_ORCHESTRATOR_URL` must be reachable — latest analysis lookup (`GET /task/product-latest-tasks/{projectId}`), recovery lookup (`GET /task/detail/{taskId}`) and credit deduction both go through it. |

> **Search attributes are per-namespace.** The app registers `organizationId`/`postId` on `TEMPORAL_NAMESPACE` (e.g. `dev`). Inspecting the wrong namespace makes them look unregistered:
> ```bash
> temporal operator search-attribute list --namespace "$TEMPORAL_NAMESPACE"   # not --namespace default
> ```

### 1. Preview the plan (`dryRun`) — free, zero writes

Confirm `projectId` is the task's **`product_id`** (not the user id), and that every requested platform passes the `operation_plan.allowed_platforms` allowlist (a connected integration is not required — see the `platforms` field note).

```bash
curl -sS -X POST \
  'http://localhost:3000/projects/{projectId}/operation-plans?dryRun=true' \
  -H "Cookie: auth=$JWT" \
  -H 'Content-Type: application/json' \
  -d '{
        "taskId": "{taskId}",
        "startAt": "2026-08-01T00:00:00Z",
        "endAt":   "2026-08-14T00:00:00Z",
        "platforms": ["x"]
      }' | jq .
```

Expect `201` with `"dryRun": true`, `"status": "PREVIEW"`, `"id": null`. The LLM call still runs (~40-60s, real token cost) but **no credit is deducted and nothing is written**.

**Review the preview before committing** — a `201` only means the plan is well-formed, not that it is any good. Check:

- `data` — is `targetScore` a realistic uplift from `baselineScore`?
- `contentItems[].platforms[].content` — the actual copy. Length is gate-checked server-side, but read a few for tone/accuracy.
- `contentItems[].platforms[].thread` — when present, the follow-up chain (see the `thread` note under Create). Confirm the parts read as a coherent thread and belong on that platform; `null`/`[]` is a normal single post.
- `engagePolicies[].keywordTargets` — **keyword TEXT keys** at this stage; verify they're keywords you actually want (they get **created** as `EngageKeyword` rows on commit).
- `warnings[]` — the generator flags infeasibility here.

Iterate freely: re-running a dry-run costs tokens but never credits or rows.

### 2. Commit the plan — **async: bills credits, writes rows**

Same request without `?dryRun=true`. The endpoint returns **immediately** with `201` and `"status": "GENERATING"` (empty content); generation + billing run in the background. Background side effects, in order:

1. `OperationPlan` stub written as `GENERATING` up front, so the id is returned immediately;
2. LLM generation runs — the main generation call **plus a shrink call for every over-budget post/thread part** (see [Billing & token accounting](#billing--token-accounting)); on success the row is filled in and advanced to `BILLING_PENDING` (**before** billing, so a lost confirmation is recoverable — see `reconcileBillingPending`);
3. credits deducted via Aisee `/credit/deduct` (+ confirm) — **all** the above LLM calls in one transaction, each priced by its own model;
4. status → `READY`, `billingTransactionId` + `creditAmount` set;
5. every keyword in `keywordTargets` is **get-or-created** as an `EngageKeyword` (enabled, this also seeds its initial scan), the project's `EngageConfig` is **enabled** (so the keywords actually run), and the keys are rewritten to `EngageKeyword.id`;
6. `contentItems` materialize into DRAFT `Post` rows.

Expect the initial `201` to carry `"status": "GENERATING"`. **Poll `GET /operation-plans/{planId}` (step 3)** until `plan.status` is `READY` (with a non-null `billingTransactionId`) or a terminal failure (`FAILED` / `BILLING_FAILED`).

### 3. Verify

```bash
curl -sS "http://localhost:3000/operation-plans/{planId}" -H "Cookie: auth=$JWT" | jq .
```

Check `plan.data` (goal), `posts` (DRAFT, each carrying `projectId` + `settings.{campaignId,contentId,themeKey}`), and `engageStats` (one **array per UTC day**, one entry per platform, `keywordId` resolved back to display text).

### 4. Idempotency

`OperationPlan` has a non-unique index on `(organizationId, taskId)`. Requests with the same task, project, UTC start/end instants and platform set reuse the same plan. The platform order has no effect. A new window or platform set can create another plan for the same task. Billing is idempotent per plan under `operation_plan:{id}`.

### Troubleshooting

| Symptom | Cause |
|---|---|
| `404 TASK_NOT_FOUND` | `projectId` isn't the task's `product_id`, or the task's `user_id` isn't the org owner's Aisee user. |
| `400 PLATFORM_NOT_ALLOWED` | A requested platform is excluded by the `operation_plan.allowed_platforms` allowlist. (A missing OAuth integration is no longer an error — the plan still generates and posts get a null `integrationId`.) |
| plan stuck in `GENERATING` / lands on `FAILED` | Generation failures are **async**: the POST returns `GENERATING`, then the background job fails the row (`FAILED` + `errorCode: GENERATION_FAILED`). **Read `errorMessage` on `GET /operation-plans/{id}` first** — it carries the actual reason, no log access needed. A crashed worker's row is re-driven by the generation sweeper. |
| `errorMessage` says `... outside the requested range` / `... over the N limit` / `... not requested` | The generator broke a contract; the message names the offending item. Historically a synchronous `400`; now these validation failures fail the background row as `FAILED` and the sentence lands in `errorMessage`. Re-run — or tighten the prompt if it repeats. (Over-budget content is auto-shrunk, an uncovered platform is auto-backfilled, and out-of-range `dailyTargets` are dropped, so reaching here means the repair also came up short.) |
| `500` + `Unterminated string in JSON` | The completion was truncated. `OPERATION_PLAN_MAX_TOKENS` is the budget; a very long range needs more. |
| `500` + `Provider returned error` / `invalid_json_schema` | The generation schema violated OpenAI Structured Outputs (every field must be required — use `.nullable()`, never bare `.optional()`; no dynamic-key `z.record()`; only date-time/time/date/duration/email/hostname/ipv4/ipv6/uuid string formats — `.url()` emits the rejected `uri`). The unit test *"generation schema is OpenAI structured-outputs compatible"* guards all three. |

## Automatic renewal

The generation sweeper checks projects with both
[Automation switches](./automation-api.md#post-projectsprojectidautomationplan-renewal)
enabled, every 15 minutes per instance. A project without a qualifying READY
plan keeps its switch setting and incurs no renewal charge. Project activity
and a current subscription with a positive balance are checked before loading
the analysis. Automatic renewal uses `POST /credit/deduct` with
`billing_policy: "funded_subscription"` and `funded_amount`. This mode
revalidates the subscription and checks the exact metered cost in the
deduction transaction. An unfunded renewal stays unpublished and retains its
plan for billing recovery. Standard requests, including manual plan billing,
continue to send `amount` on the same path.

The strict request omits the legacy required `amount` field, so older Core
instances return 422 before charging. Older Postiz instances targeting the
removed dedicated route receive 404 instead. Both versions keep renewal
billing pending for retry during rollout. For the shortest pause, deploy the
updated Core and Postiz together. The existing
Automation metadata records the last check and coordinates the check across
instances. Preflight failures back off from 15 minutes to at most one hour;
the next check and last reason are visible on Automation. The setup picker sends UTC midnight plus 1, 2, 3 or 4 weeks.
The analysis bootstrap starts at a buffered time of day and does not qualify.
Historical data has no source field, so the exact UTC weekly shape is the
compatibility criterion.

The picker sends an exclusive end. The inclusive date generator and database
store the preceding millisecond for these windows. Existing midnight ends and
inclusive ends match the same logical period without rewriting historical
posts. For example, a week starting January 7 covers January 7–13. The scan
can prepare the next period from January 13 00:00 UTC for a January 14 00:00
start. After the deadline the generator still needs a future date, so resuming
late starts one period tomorrow without backfilling missed periods.

Manual creation, preview and renewal resolve the latest analysis root and
its children from the project at admission. They never fall back to an older
completed report when the newest tree is unavailable, failed or incomplete.
Existing generation recovery and billing retain their admitted task id.
Renewal keeps the source platforms and uses the project's currently enabled
Engage keywords. It does not turn scanning on or create keywords. Manual
creation and renewal use the same serializable
admission transaction. The transaction rechecks the project, window and
platform set within the resolved analysis root. Different roots have separate plans and charges.
Only the creator runs generation. Renewals additionally recheck both switches
and the latest plan, and derive their primary key from the predecessor.

A renewal with a model failure retries the same record up to twice, after
at least 15 and 30 minutes respectively. An explicit matching manual request
can restart a generation failure. Automatic generation failures do not replace
the current project's plan reference. Overview and Growth resolve the active
READY plan first, using the project's UTC window.

Billing retries retain the generated payload and the idempotent billing
task id. Transient errors including the orchestrator's retry response are
reconciled for up to 24 hours. Automation exposes a retry action for a
renewal in BILLING_FAILED. The action calls the existing create endpoint
with `?retryBillingForPlanId=<id>` and the standard request body. The server
checks the original plan's project and only requeues billing on that plan.
The action works after the plan starts. A repeated action returns the current
status and does not create another bill.

Generation heartbeats refresh `updatedAt`. Recovery claims a stale version
atomically. Only a matching stage and version may finish the work. A worker
crash before output is stored can require another provider request.
`planPayload.billingUsages` is persisted with the generated output in
`BILLING_PENDING`. After one reconciliation interval the winner of a billing
claim confirms the existing transaction or retries the same billing task.
If the local bill was never opened, it can be created from the saved usage
without regenerating. A lost response, HTTP 408, 429 or 5xx leaves a plan
charge recoverable. The core ledger deduplicates `operation_plan:{id}`.
Legacy rows lacking both usage and a valid billing record require manual
reconciliation. Roll out all backend instances before enabling renewal.
There is no migration or automatic replay of historical work.

A renewal carries `planPayload.renewedFrom` from stub through completion.
It preserves earlier drafts and does not supersede their scheduling rights.
Manual replacements retain the existing supersession rules. New drafts follow
the normal publishing gates, platform windows, mode and account checks. No
reply, execution, permit, retry or history transitions change.
