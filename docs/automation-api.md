# Automation API

For ACCOUNT_BOUND_V1 default-account preview and concrete aisee-app changes, use [AIsee app multi-node integration](../../aisee-app/docs/aisee-app-multi-node-integration.md). Default accounts use the separate project sending-accounts resource. Controlled AUTOMATION work re-checks its live switches at claim/authorization; the legacy statements below that switches only gate enqueue do not apply to controlled automatic sends. Current plan activation uses this project's publishing endpoint with commit, not the historical `/posts/schedule { planId }` form.

A project's **Automation** surface: scheduled publishing (turn an operation
plan's drafts into queued posts) and managed replies (Engage). One project-scoped
namespace, three endpoints.

All routes are under `/projects/:projectId/automation` and require the standard
auth cookie/header.

## Why the project is in the path

`ProjectAuthGuard` is a **global** guard, but it only activates on a request that
actually carries a `projectId` — as a route param, query param, or body field. A
route without one is authorized by org membership alone.

The endpoints this namespace replaces did not carry one. `GET /operation-plans/:id`
and the old `POST /posts/schedule { planId }` were project-scoped actions wearing
org-scoped requests, which meant:

- an org member could read and activate **another project's** plan, and
- a project that had been **deactivated** could still be made to queue posts,
  despite the guard's rule that deactivating a project stops it producing new work.

Naming the project in the path fixes both, and the guard's GET/mutation split
lands correctly for free: the overview needs only project **access** (a
deactivated project must stay readable so its owner can inspect and re-enable it),
while both writes require the project to be **active**.

`AutomationService` additionally asserts that the plan it is about to commit
belongs to the authorized project — the guard authorizes the *id*, not the
relationship between the two.

## The switch chain

Three levels, ANDed. Nothing runs unless every level above it is on.

**What the chain gates.** For scheduled publishing it governs `DRAFT → QUEUE`
and nothing after it: `POST /posts/publish-due` reads none of these three, and is
org-scoped rather than project-scoped, so a post that has already reached `QUEUE`
is detached from the configuration that put it there. Switching publishing off is
a configuration change, not a recall — queued posts still go out. The full
gate-by-gate chain, including the queue and browser stages below this one, is in
[Post lifecycle: DRAFT → QUEUE → PUBLISHED](./post-lifecycle-draft-to-published.md).

The **platform** level is three-state, not two: a project where no platform has
ever been set true *or* false resolves to `null`, which is **unconstrained** (every
platform passes) — distinct from `[]`, every platform explicitly off, which
commits nothing. See
[Telling "never configured" from "everything off"](#telling-never-configured-from-everything-off).

The **feature** level is not independent from the platform level on projects that
never wrote it explicitly: `publishingEnabled` falls back to "is any platform on?",
so the two are one decision until the column is set.

Where each level is **stored** (all inside one `EngageConfig.metadata` JSON
column, read through `engage-config-metadata.ts` — see
[Where these settings live](#where-these-settings-live)):

| Level | Scheduled publishing | Managed replies |
| --- | --- | --- |
| **Master** | `metadata.automationEnabled` | same key |
| **Feature** | `metadata.publishingEnabled` | `metadata.autoReplyEnabled` |
| **Platform** | `metadata.replyPolicies[p].publishingEnabled` | `metadata.replyPolicies[p].autoReplyEnabled` |

Where the same levels appear on the **API**, which is deliberately not a mirror
of storage — the two per-platform maps are split by feature so neither endpoint
can write the other's keys:

| Level | Scheduled publishing | Managed replies |
| --- | --- | --- |
| **Master** | `enabled` | same field |
| **Feature** | `publishing.enabled` | `replies.autoReplyEnabled` |
| **Platform** | `publishing.platforms[p].enabled` | `replies.platforms[p].autoReplyEnabled` |

Managed replies depend on one more switch that publishing has no equivalent of:
`EngageConfig.enabled`, which governs post **discovery**. It is reported as
`replies.scanEnabled` but is **not** an Automation control — see below.

### Scanning is turned on WITH replying, never off with it

Discovery belongs to the Engage page. The Automation page neither shows it nor
accepts it: `POST /automation/replies` has no `scanEnabled` field, and a body
carrying one is ignored as an unrecognised property.

Instead the coupling is **one-way and implicit**:

| The save | What happens to scanning |
| --- | --- |
| replying switched **on** (`autoReplyEnabled: true`) | switched **on** with it |
| replying switched **off** | **untouched** |
| policies-only save | **untouched** |

**On, because replying with scanning off is not a configuration, it is a dead
end.** A reply answers an opportunity Engage found; with nothing found, nothing
is drafted, and the page shows a switch that is on and permanently idle carrying
no control that explains why. Two toggles for what a user experiences as one
decision is the confusion this removes — and doing it in the service rather than
asking the client to send both means the client cannot forget.

**Off never propagates, because discovery is not Automation's to stop.** Emptying
the Engage page as a side effect of a decision made on the Automation page is the
inverse of the same confusion, and it matches the rule the chain already states:
turning Automation off stops replying, not finding, so conversations keep
accumulating and are there the moment it comes back.

`replies.scanEnabled` is still transmitted for **diagnosis**, because the one
state this page cannot cause — the Engage page switching scanning off under an
active reply config — is otherwise unexplainable here: replies would read as on
and sit idle. Render it as status if at all, never as a toggle.

**Every switch defaults to OFF when absent.** Automation posts and replies with
the user's real accounts, so a missing — or malformed — value must never read as
authorized; this matches `enabled` and `autoReplyEnabled`, which have always
defaulted off for the same reason.

Nothing grandfathers a project in, either: configuring replies or picking
platforms is not the same as authorizing them to run. Every project starts with
Automation off and someone turns it on.

`publishingEnabled` is the one genuine three-state — absent means "never chosen",
which resolves from the platform selection, and that is distinct from an explicit
`false`. It is not a permission default: the master switch above it still has to
be on for anything to publish.

### There is no reply MODE

`metadata.autoReplyEnabled` is a plain boolean. It replaced a tri-state
`autoReplyMode` (`off | review | auto`) whose middle value meant "draft it and
park it for a human to send".

That mode is retired, for two reasons that pointed the same way. Managed replying
has **one** behaviour — the backend drafts, the extension sends — so `review`
described a product step that does not exist. And no client ever wrote anything
else: the Automation page sent `enabled ? "review" : "off"`, which is a boolean
spelled as an enum, next to an `enabled` field that already said the same thing.

**Stored rows are read, not migrated.** A row written before the switch still
carries `autoReplyMode`, and `readEngageConfigMetadata` reads `review` or `auto`
as `true`, anything else as `false`. The first write of any kind replaces the
whole blob and the old key disappears. Reading a stale `review` as `false` would
have silently switched off every project not touched since.

The name is gone from the wire too: `POST /api/engage/reply-due` returns no
`mode`. Deleting it — rather than serving a constant forever for builds that
might still read it — is possible because the API declares a minimum extension
version and refuses anything older with `426`, so it carries exactly one
contract. See [Extension version floor](engage/api.md#extension-version-floor).

With the mode gone, `state` carries the whole distinction: an automated reply is
written as `Post(state=QUEUE)` and drained under a lease exactly like a scheduled
post, while `DRAFT` means only "a person saved this and has not sent it". That is
also what makes a failed send recoverable — an expired lease re-offers the reply,
so redelivery needs no mechanism of its own.

A queued reply is still paced: it passes the project's local-time window and
minimum gap on the way out, exactly as a freshly generated one does. Only the
plan budget is skipped, because the budget bounds what is *produced* and a queued
reply was counted against it when it was generated. Details in
[the reply-due contract](engage/api.md#post-apiengagereply-due).

**The switches gate FUTURE work only.** A post already in `QUEUE`, or a reply the
extension is mid-send on, is past the gate and finishes. Turning a switch off is
a configuration change, not a recall — it stops new posts entering the queue
(`schedulePlanPosts` short-circuits) and stops the reply driver handing anything
out (`getAutoReplyConfigs` filters the project out of the query, so no budget or
pacing lookup is spent on it). Nothing is un-queued and nothing is rolled back to
`DRAFT`.

**A switch suspends, it does not reset.** Turning the master off leaves both
feature switches and every platform selection exactly as they were, so turning it
back on restores the configuration rather than an empty form. Same for the
publishing feature switch: it is stored independently of the platform list, so
switching it off keeps the selection instead of clearing it — which is why it
cannot be "is any platform on".

**Scanning is deliberately not gated.** `EngageConfig.enabled` remains the Engage
feature's own switch and still governs discovery. Turning Automation off stops
replying, not finding — so conversations keep accumulating and are there to act
on the moment it comes back. Gate scanning too by adding `automationEnabled` to
the scan queries, if that is ever wanted.

`GET /automation` transmits only the switches themselves, never the AND of them —
see [What the client derives rather than receives](#what-the-client-derives-rather-than-receives).

## Where these settings live

One JSON column: `EngageConfig.metadata`, read and written only through
`libraries/nestjs-libraries/src/engage/engage-config-metadata.ts`.

`autoReplyMode` and `replyPolicies` used to be columns of their own, and the
Automation switches were about to add two more. None of them is ever queried
BY — the driver loads the config row and reads them in code — so every new knob
cost a migration and bought nothing. `enabled` stays a real column precisely
because scan enumeration *does* filter on it, which is the test for whether a
value belongs in a column at all.

Two consequences worth knowing:

**The switch chain is applied in code, not in SQL.** A JSON path filter could
express it, but keeping it in TypeScript means the reply driver's gate and every
other read share one implementation of the defaults — and a default that differs
between the query and the code is exactly the bug that would be hardest to see.
`getAutoReplyConfigs` therefore filters `enabled` + `projectId` in the query and
applies the chain after. Affordable because the row count there is "projects in
this org", not "opportunities".

**One reader, one writer.** `readEngageConfigMetadata` applies the defaults and
drops malformed values; `mergeEngageConfigMetadata` folds a patch onto the
current settings and returns the whole object, so the stored blob is always
self-describing rather than a sparse diff readers have to reassemble. Nothing
else parses the column.

> **The model name is a misnomer.** `EngageConfig` now holds the per-project
> config for both Engage *and* scheduled publishing. Renaming it is a code-only
> change (`@@map("EngageConfig")` keeps the table) but touches every
> `engageConfig` model reference and `PrismaRepository<'engageConfig'>` type
> argument, so it is tracked separately. Read it as "project automation config".

### What is NOT in that column: the safety limits

The column holds what a USER configured for one project. What bounds it is
operator-level and lives in admin `Settings` rows, seeded on boot and never
overwritten once stored:

| Setting | Answers | Detail |
| --- | --- | --- |
| `engage_reply_daily_ceiling` | the most replies a day a project may be configured to send on a platform | [Reply limit](#the-reply-schedule-active-hours--a-daily-limit) |
| `engage_reply_warmup` | how much of that ceiling a newly driven account may use | [Warm-up](#warm-up-a-new-account-does-not-start-at-its-ceiling) |
| `engage_reply_channel_daily_limit` | replies to ONE community a day | [Same-channel concentration](#same-channel-concentration) |
| `engage_reply_pacing` | `minGapMinutes` (the floor under the derived spacing), `maxPerPoll`, `minScore`, `claimLeaseMinutes` | — |
| `platform_pacing` | the account-level write FLOOR and write WINDOW, shared with publishing | — |

The split is deliberate: a project's own settings are a preference and belong to
the project, while these are what the PLATFORM tolerates — the same for every
project on that account, and not a user's to raise. Every one of them is merged
onto a built-in default per key, so a malformed or partial row degrades to the
shipped value rather than to "unbounded".

## What Automation does NOT touch

**Hand-created posts.** A post the user wrote themselves carries
`operationPlanId = null`, and neither commit scope can reach it. The plan-scoped
query matches `operationPlanId` by **equality**, and null never equals a plan id;
the project-scoped one (used when no plan is active) matches
`operationPlanId: { not: null }`, and null never matches that either. So turning
Automation on, saving platforms, or committing a plan can never move a manual
draft. This is structural, not a filter applied afterwards, and is pinned by
`posts.repository.plan-scope.spec.ts`.

**Superseded plans.** Automatic renewal preserves prior drafts. Manually replacing a project's plan soft-deletes the prior plan's
drafts, and `deletedAt: null` is part of both queries — so an old plan's posts
never resurface, on either scope.

**Reply accounts.** Automation never picks an account: it sends through the
extension's own browser session, so the identity is whoever the user is already
signed in as. Choosing a specific account is a per-post edit, on a different
surface. The endpoints therefore neither return the connected accounts nor accept
per-account authorization — writing `IntegrationProject.engageEnabled` from here
meant a managed-reply save reached into an Engage setting that no gate anywhere
reads (the reply driver does not filter on it, and `pickXReplyIntegration`
matches by handle and ignores it).

**The new-conversation count.** It counts opportunities discovered by scanning,
which the Automation switches do not govern, so it belongs on the Engage surface
next to the conversations themselves — not on a page about switches and
schedules.

---

## GET /projects/:projectId/automation

Everything the Automation page renders, in one call. It replaced five separate
requests — two of them serialized, because the plan id had to come back before
the plan detail could be fetched — and two of those five turned out not to belong
on this page at all (the reply-account list and the new-conversation count are
Engage's, see [What Automation does NOT touch](#what-automation-does-not-touch)).

Deliberately **not** built out of the endpoints it replaced: the engage side
reads the bare config row rather than the fully decorated `GET /engage/config`,
which resolves entitlements plus a scan cursor per keyword, channel and tracked
account — none of it shown here.

It says nothing about the operation plan either — not its id, not a rollup of its
posts. The client never names a plan (the commit route resolves the project's
active one server-side), and the page has no number to show about one.

It is also strictly read-only: unlike `GET /engage/config`, loading this page
does **not** create an `EngageConfig` row for a project that has never used Engage.

- **Response**:

```jsonc
{
  "projectId": "<project-uuid>",

  // The Automation master switch.
  "enabled": true,

  // ISO timestamp of the last post this project actually published, or null if
  // it never has. Covers scheduled posts AND engage replies — both are Post
  // rows, and both are "something that went out"; scoping it to an operation
  // plan would make a project that only replies look like it had never acted.
  //
  // A real timestamp rather than a "checked N minutes ago": there is no polling
  // clock to report. The status banner used to show a hardcoded "Just now"
  // beside a hardcoded "In 24 min" countdown, neither of which measured
  // anything.
  "lastPublishedAt": "2026-08-19T07:30:00.000Z",

  "publishing": {
    // The feature switch, on its own. `active` is NOT sent: it is just
    // `enabled && this`, and a value the client can compute is one that can
    // disagree with a server-sent copy of itself.
    "enabled": true,

    // The zone every window below is in, unless that window overrides it.
    // Hoisted because the project writes ONE zone for all its platforms (the
    // browser's), so repeating it per platform was the same string N times.
    // Absent when the windows genuinely disagree — an admin can pin a different
    // zone per platform, and a window with NO zone means UTC, which does not
    // agree with a sibling that names one.
    "timezone": "Asia/Taipei",

    // ONE entry per platform, carrying both halves of that platform's state.
    // Previously a `platforms` array beside a parallel `windows` map, which the
    // client had to cross-reference — and the array was a lossy projection of
    // the same information.
    //
    // `enabled` ABSENT = the project has never decided for this platform. A
    // platform can appear with only a `window` when an admin restricted it and
    // the project never touched it — that window has to stay visible, or the UI
    // would show its own default hours for a platform that is actually capped.
    "platforms": {
      "x":        { "enabled": true,  "window": { "start": "09:00", "end": "18:00" } },
      "reddit":   { "enabled": true,  "window": { "start": "07:00", "end": "12:00" } },
      "linkedin": { "enabled": false, "window": { "start": "09:00", "end": "18:00" } }
    }
  },

  "replies": {
    // Engage's post-SCAN switch — whether this project keeps DISCOVERING
    // opportunities at all. READ-ONLY here: it belongs to the Engage page, and
    // POST /automation/replies has no field for it — switching replying on turns
    // it on. Render as status, never as a toggle. Present so that the one state
    // this page cannot cause (the Engage page switching scanning off under an
    // active reply config) is explainable instead of "on but idle".
    "scanEnabled": true,

    // The managed-reply switch.
    "autoReplyEnabled": false,

    // The zone every `activeHours` below is expressed in, unless that platform
    // says otherwise — the same hoist, with the same unanimity rule, that
    // `publishing.timezone` uses. Absent when the platforms genuinely disagree,
    // or when they all run on UTC (a platform with no zone is UTC, not
    // "unset", so it does not agree with a sibling that names one).
    "timezone": "Asia/Shanghai",

    // ONE entry per platform: that platform's reply policy.
    //
    // Connected reply ACCOUNTS are deliberately absent. Automation never picks
    // an account — it sends through the extension's own browser session, so the
    // identity is whoever the user is already signed in as. Choosing a specific
    // account is a per-post edit, on a different surface.
    //
    // `activeHours` and `dailyReplyLimit` are that platform's REPLY SCHEDULE,
    // reported as the driver will actually enforce it: the policy's own values
    // where it set them, the defaults (08:00–18:00, 4 a day) where it did not,
    // the limit clamped to the platform's safety ceiling, and THEN discounted by
    // the account's warm-up factor. A client rendering the stored policy alone
    // would show blanks for hours that ARE being enforced — an unconfigured
    // platform is still driven, not unscheduled.
    //
    // Two fields appear CONDITIONALLY, so the common case carries nothing a
    // client has to explain:
    //   `warmupFactor`      while this account is still warming up (< 1). Note
    //                       it is reported whenever the account is in warm-up,
    //                       even when the discount did not actually lower the
    //                       configured limit — it describes the ACCOUNT, not the
    //                       arithmetic.
    //   `channelDailyLimit` where the platform caps replies to one channel a
    //                       day (reddit; x has no channel at all).
    //
    // `nextCheckAt` is the next time AIsee will check THAT platform for reply
    // opportunities: (last reply GENERATED on this platform, or now if it never
    // has) + the spacing DERIVED from those two (the window spread across the
    // limit). It is `null` whenever this platform is not actually being driven
    // — the master switch, `scanEnabled`, the global `autoReplyEnabled`, or this
    // platform's own `autoReplyEnabled` is off — so a null never implies a time
    // that will never arrive.
    //
    // `null` is the NORMAL value for any platform the user has not switched on,
    // and a past value is a health signal rather than an error. Both need
    // deliberate handling — see "Reading nextCheckAt" below.
    "platforms": {
      "x": {
        "autoReplyEnabled": true,
        "length": "short",
        // No `timezone` here: it matches the hoisted one above.
        "activeHours": { "start": "08:00", "end": "18:00" },
        "dailyReplyLimit": 4,
        "nextCheckAt": "2026-08-21T15:30:00.000Z"
      },
      "reddit": {
        "autoReplyEnabled": true,
        "length": "medium",
        // Stated because it DIFFERS from the hoisted zone.
        "activeHours": { "start": "08:00", "end": "18:00", "timezone": "Europe/Berlin" },
        // 20 was asked for. reddit's safety ceiling is 25, but this account has
        // only been driven for two days, so the ceiling is 25 × 0.3 = 7.
        "dailyReplyLimit": 7,
        "warmupFactor": 0.3,
        // reddit is the one platform capped per community by default.
        "channelDailyLimit": 2,
        "nextCheckAt": "2026-08-21T08:10:00.000Z"
      }
    }
  }
}
```

### The reply schedule: active hours + a daily limit

A platform's reply rhythm is TWO settings, and the spacing between replies is
derived from them rather than configured beside them:

| Key | Default | Meaning |
| --- | --- | --- |
| `windowStart` / `windowEnd` / `timezone` | `08:00`–`18:00`, UTC when no zone is named | the hours this account may be seen replying in |
| `dailyReplyLimit` | `4`, clamped to the platform's ceiling × warm-up | replies per LOCAL day (the day rolls over in `timezone`); also the denominator the spacing is paced against |

```
pace    = minutes LEFT in the active hours / replies still OWED today
spacing = max(clamp(pace × jitter, 1, minutes left), engage_reply_pacing.minGapMinutes)
```

**Budget-based, not a flat division of the window.** At 09:00 with an
08:00–18:00 window and nothing sent, 600 minutes across 4 replies is a
150-minute pace. By 15:00 with one sent, it is 180 minutes across the 3 still
owed — 60 minutes. The gap self-corrects: a day that falls behind speeds up, a
day running ahead stretches out.

The flat `window / limit` it replaced was a FLOOR that never looked again, so
every reply the day failed to place (no eligible opportunity at that minute, a
send that failed, a closed browser) was lost for good and the account finished
under its limit with hours of window unused. Measured against a day where 80% of
poll moments have something worth replying to and 10% of sends fail, 8h/10
replies completed 51% of the time under the flat gap and 100% under this one.

**Jittered by ±25%**, because a reply every 150 minutes on the dot is the same
bot signature `platform_pacing` spends its ranges avoiding. The factor is
DERIVED from the last reply's timestamp rather than drawn per check: the gate is
re-evaluated every poll, and a fresh draw each time would let it re-roll until
it got a short gap. Within one cycle the factor is fixed, so the gap only ever
tightens as the window drains — it never bounces.

**Never past the end of the window**, or a gap drawn long at 16:50 would park
the day's last reply after closing time. And never under `minGapMinutes`
(default **10**), the org-wide floor an operator can raise to slow every project
down at once — raise it above a platform's derived pace, though, and it becomes
the binding constraint and silently caps that platform under its configured
daily limit.

`dailyReplyLimit` in that formula is the EFFECTIVE one — after the safety clamp
and the warm-up discount — so a warming-up account is spaced further apart as
well as capped lower, and `nextCheckAt` moves with it.

**The ceiling is per platform, and it is an ACCOUNT-SAFETY limit** — the rate at
which the platform itself starts limiting, filtering or banning:

| | x | reddit | linkedin | devto | quora | medium | hackernews |
| --- | --- | --- | --- | --- | --- | --- | --- |
| safety ceiling /day | 30 | 25 | 25 | 15 | 15 | 10 | 10 |

A `dailyReplyLimit` above one is accepted and stored, then clamped on read — and
clamped again by the account's [warm-up](#warm-up-a-new-account-does-not-start-at-its-ceiling)
factor. `GET /automation` reports the number after BOTH: what the page shows is
what the driver enforces.

> **Not the same number as an operation plan's reply volume.**
> `OPERATION_PLAN_REPLY_VOLUME` (x 4, reddit 3, linkedin 3, devto 2, quora 2,
> medium 1, hackernews 1) belongs to PLAN GENERATION — it is stated in the
> generation prompt and clamps the model's `targetRepliesPerDay`, and nothing at
> send time reads it. Using it as the safety cap is what this split fixed: a
> user deliberately asking for 10 a day on x was silently given 4.

**Admin-tunable** via the `engage_reply_daily_ceiling` Setting
(`{ "<platform>": <n> }`). It is MERGED onto the built-ins per platform, so
naming one platform leaves the rest alone; an unusable entry falls back to the
built-in, and every value is capped at 100/day so a typo cannot remove the
ceiling.

> ⚠️ These numbers are engineering judgement about each platform's throttling
> mechanism, not published rules — no platform documents a reply-rate ban
> threshold. And volume is only half of what gets an account limited: content
> similarity and link ratio matter at least as much, and neither is bounded by
> this number. The two that ARE bounded, below, are concentration and ramp.

#### Warm-up: a new account does not start at its ceiling

The ceiling is multiplied by a warm-up factor before anything is enforced:

| days driving this account | factor | x's effective ceiling |
| --- | --- | --- |
| 0–6 | ×0.3 | 9 |
| 7–29 | ×0.6 | 18 |
| 30+ | ×1 | 30 |

**"Days" is not the platform account's age, and cannot be.** Engage replies go
out through the extension's own browser session, so no registration date is ever
visible to this codebase. The clock is the **org's first reply on that
platform** — how long *we* have been driving the account — which is the variable
actually worth controlling: an account that has been in the product for a day
and is already running at its ceiling is the exact pattern that gets one
limited. An org that has never replied on a platform counts as **day 0**, the
slowest tier, not as "unknown, go ahead".

Its blind spot: swapping in a NEW platform account keeps the old one's
first-reply date, so the new account skips its warm-up. `Integration.createdAt`
would catch some of those, but only the platforms that have an integration.

The clock is ORG-wide, not per project — two projects driving one reddit login
share its history. Warm-up bounds the CEILING, so a project asking for less than
the discounted number keeps what it asked for, and the result is floored at
1/day: warm-up slows an account, it never stops one. Admin-tunable via
`engage_reply_warmup` (`[{ "days": 0, "factor": 0.3 }, …]`), taken **whole** —
any unusable rung discards the stored ladder for the built-in rather than
applying half a curve, and a ladder must start at day 0.

`GET /automation` reports `warmupFactor` on a platform **only while that account
is still warming up** (factor < 1), so a warmed-up account carries no field the
client has to explain. It is reported whenever the account is in warm-up, even
when the discount did not lower the configured limit — a project asking for 4 a
day on x is under the discounted ceiling either way, and the field still says
the account is ramping.

#### Same-channel concentration

`channelDailyLimit` caps replies to ONE channel — a subreddit, a publication, a
tag feed — per local day. **reddit: 2**; every other platform is unconstrained by
default.

A daily total says nothing about spread, and spread is what the platform reads:
three comments across three subreddits is three people having a day, three in one
subreddit is a campaign, and reddit's spam filter is tuned for that shape. Only
reddit is capped because it is the only platform where the channel is both
populated and meaningful as a community (x has none at all; the article platforms
set a publication or tag, where concentration means much less).

Enforced on BOTH lanes: an exhausted channel is excluded from the candidate pick
(a reply we would refuse to send must not be paid for) and from the queued claim
(a backlog must not deliver the stack of comments the cap exists to prevent).

**Counted ORG-wide, not per project** — unlike `dailyReplyLimit`, which enforces
a number the user configured for one project. A community's spam filter counts
the ACCOUNT's comments and cannot see our project boundaries, so two projects
driving one reddit login share this budget.

Admin-tunable via `engage_reply_channel_daily_limit` (`{ "<platform>": <n> }`),
merged onto the built-ins per platform — so it can cap a platform the defaults
leave alone. The minimum is 1: a 0 would read as "no channel may receive a
reply" but the gate works by excluding channels that already have replies today,
so it would silently have behaved as 1. Use the platform switch to stop a
platform.

**Omitting the schedule keys is not "no schedule".** The platform is driven on
the defaults above. To stop it replying, switch `autoReplyEnabled` off (or set
`dailyReplyLimit: 0`, which is honoured as "not today" and is distinct from an
absent field).

> **Retired: `checkIntervalMinutes`.** The old single "check every N hours"
> cadence. It is still accepted and echoed back for older clients, but nothing
> reads it: a stored 8 hours would let two replies through a ten-hour window
> while the same policy asked for four, and a number that can contradict the
> schedule beside it is the reason the pair replaced it.

### Reading `nextCheckAt`

```
nextCheckAt = (last reply GENERATED on this platform, or now if never) + spacing
```

The spacing is the derived one above — the same value the driver gates on, from
the same anchor, so the two cannot disagree. Because the pace tracks the
REMAINING window, a client polling this endpoint sees the value move EARLIER as
the day goes on, never later: treat it as an upper bound that converges, not as
a fixed appointment.

**The anchor is the last reply GENERATED, not sent.** It reads
`EngageSentReply.createdAt`, which is written when the backend drafts a reply,
and it does not filter on state. A reply that was drafted but never made it out
still moves this forward.

**Four values, three of them easy to misread:**

| Value | Means | Render as |
| --- | --- | --- |
| `null` | this platform is not being driven at all | "未启用" / not scheduled — **never** a countdown |
| in the future | normal operation | countdown or relative time |
| ≈ `now` (within a second of the response) | this platform has **never** generated a reply | "下一轮" / "any moment" — not `00:00:00` |
| well in the past | it has been due for a while and produced nothing | **not a negative countdown** — "等待中", and worth flagging |

The last row is a health signal, not a bug: the further `nextCheckAt` has slipped
into the past, the longer that platform has been idle while switched on. A
platform whose value is three weeks old is one to investigate (no opportunities
passing `minScore`, scanning stopped, or the budget gate skipping the project).

**Do not feed `null` to a date formatter.** It is the normal value for every
platform the user has not switched on — four of seven in a typical config — and
`formatDistance(null)` renders "Invalid Date" rather than nothing.

#### Explaining a `null` without another request

`null` means one of four switches is off, and the same response says which. Check
in this order and stop at the first `false` — that is the one the user has to
change:

| # | Field in this payload | If false |
| --- | --- | --- |
| 1 | `enabled` | Automation is off for the whole project |
| 2 | `replies.scanEnabled` | Engage is not discovering opportunities (Engage page owns this) |
| 3 | `replies.autoReplyEnabled` | managed replying is off for the project |
| 4 | `replies.platforms[p].autoReplyEnabled` | **this platform** is off — the most common case, and the one users miss, because a platform absent from the map or left unset counts as OFF rather than inheriting |

> ⚠️ **`autoReplyEnabled` appears at two levels and they are different switches.**
> `replies.autoReplyEnabled` authorizes the PROJECT to reply; each
> `replies.platforms[p].autoReplyEnabled` authorizes ONE platform. Reading the
> project-level `true` and expecting a timestamp on every platform is the single
> most common misreading of this payload — a project can be fully switched on
> while five of its seven platforms are off, and every one of those five reports
> `nextCheckAt: null` correctly.
>
> They are same-named on purpose: it is one question ("does this reply
> unattended?") asked at two grains, and renaming either would make the level a
> reader has to learn from a name rather than from its position. The level is the
> path, not the field.

#### What it does NOT account for

`nextCheckAt` applies the spacing only. The driver has three further gates, and
none of them moves this timestamp:

| Driver gate | Reflected in `nextCheckAt` |
| --- | --- |
| derived spacing (active hours / daily limit) | ✅ |
| active hours themselves (`windowStart` / `windowEnd`) | ❌ |
| the day's `dailyReplyLimit` | ❌ |
| the same-channel cap (`channelDailyLimit`) | ❌ |
| plan budget (when `ENGAGE_REPLY_BUDGET_GATE_ENABLED`) | ❌ |

So a platform with a `09:00`–`18:00` window can report `22:30`: the spacing
elapses then, but the driver skips it and the next real attempt is the following
morning. A platform that has already spent its `dailyReplyLimit` reports a time
today and will not reply until tomorrow. Treat the value as "not before this",
not "at this".

---

### Telling "never configured" from "everything off"

`publishing.platforms` carries this per platform rather than in a separate flag:
an entry's `enabled` is **absent** until the project decides about that platform.
The two readings are opposite, so they must stay distinguishable:

| | meaning | effect on a commit |
| --- | --- | --- |
| no entry has `enabled` | never chose platforms | **unconstrained** — every platform the plan has |
| entries exist, all `false` | every platform deliberately off | queues **nothing** |

Collapsing them would either silently stop publishing for every project that
predates this setting, or silently ignore a user turning every platform off.

### What the client derives rather than receives

Three values are deliberately not transmitted, because each is computable from
what is — and a duplicated value is one that can disagree with itself:

| Derived | From |
| --- | --- |
| is publishing actually running | `enabled && publishing.enabled` |
| is replying actually running | `enabled && replies.scanEnabled && replies.autoReplyEnabled` |
| the managed-replies feature switch | `replies.autoReplyEnabled` |
| is THIS platform replying | the above **AND** `replies.platforms[p].autoReplyEnabled` — equivalently, `replies.platforms[p].nextCheckAt !== null`, which the server has already ANDed for you |

Render the switch CONTROLS from each feature's own `enabled` / `autoReplyEnabled`
(`scanEnabled` is status, not a control),
and status, counts and "will this run" from the derived values. Driving the
controls off the derived value makes both snap to off the moment the master goes
off, which reads as "your settings were cleared" rather than "suspended".

---

## POST /projects/:projectId/automation/plan-renewal

Brand plan auto-renewal is a project switch with no platform or detail settings.
POST `{ "enabled": true }` or `{ "enabled": false }` returns
`{ "saved": true, "enabled": <boolean> }`. The overview exposes
`planRenewal.enabled` from `EngageConfig.metadata.planRenewalEnabled`.
Missing or invalid values mean off. The feature runs only when both
`enabled` and `planRenewal.enabled` are true. Pausing the master retains the
selection. Disabling either switch stops future admissions. An admitted
generation can finish and incur the usual credit charge.
Without a qualifying plan, the saved switch waits for the existing Brand
Influence setup flow. It cannot create the first plan. Concurrent project
metadata changes are merged again on transaction retry, preserving opt-outs.

See [operation plan renewal](./operation-plan-api.md#automatic-renewal) for timing,
recovery and the interaction with scheduled publishing. Upgrade all backends
before enabling the UI. Older metadata writers may discard the new key.
No schema change or backfill is required.

### Brand plan renewal status

When the module is enabled, `planRenewal` also reports the latest plan
`status`, `canRenew`, `nextCheckAt` (the earliest eligible check) and
`lastFailureCode`. For a failed renewal bill, `billingRetry` carries the
original plan id and input fields for the recovery request described in
[Automatic renewal](./operation-plan-api.md#automatic-renewal). These fields
are read-only and add no configuration.

## POST /projects/:projectId/automation/enabled

The project's Automation master switch.

- **Body**: `{ "enabled": true | false }` — required. An empty body is a `400`
  rather than being read as "off".
- **Response**: `{ "saved": true, "enabled": false, "rescheduled": null, "scheduled": null }`

`rescheduled` reports the queued posts moved back inside their publish window by
the OFF→ON transition — `{ "moved": 2, "skipped": [{ "id": "…", "reason": "claimed" }] }`,
or `null` when no realignment ran (switching OFF, or publishing was already
running) or one failed. Only the QUEUE half is reported: a draft that moves has
no consequence the user needs to hear about, while a scheduled send that could
**not** be moved is a real exception to what they just asked for. See
[When the alignment runs](#when-the-alignment-runs).

`scheduled` reports the commit the **OFF→ON** transition ran — the same
`scheduled` / `failed` / `total` / `alreadyScheduled` shape as
[`POST /posts/schedule`](./posts-api.md#post-postsschedule) — or `null` when the
switch went off, or was already on.

Writes **only** that column. Both feature switches and every platform selection
underneath keep their values, so flipping it off and back on restores exactly the
configuration that was there.

**Resuming commits.** Turning the master back on queues the plan posts that
stayed in `DRAFT` while it was off. A suspension that silently stranded
everything materialized during it left the user with "Automation: on", a queue
that never filled, and no control on the page that explained why. The switch
still does not *reset* anything: turning it off queues nothing and un-queues
nothing, and a post already in flight finishes.

The commit re-checks the feature switch itself, so master-on with scheduled
publishing still off correctly queues nothing. No platform list is passed — the
project's own saved selection decides, since this switch carries none of its own.

Its own endpoint rather than a field on the two feature endpoints because it
governs both — folding it into either would make "suspend everything" a write
that also has to carry that feature's whole configuration.

Not routed through `EngageService.saveConfig`, for the same reason the publishing
endpoint isn't: that method starts the global Engage workflows and kicks an
immediate scan whenever it is handed `enabled`.

---

## POST /projects/:projectId/automation/publishing

Save which platforms this project publishes to and when — and, with `commit`,
queue the active plan in the same call.

- **Body**:

```jsonc
{
  // The scheduled-publishing FEATURE switch. Omit to leave it as it is — a
  // client reordering platforms should not have to restate it. Independent
  // from `platforms`: switching the feature off keeps the selection intact so
  // it comes back unchanged.
  "enabled": true,

  // The COMPLETE enabled set, not a delta: every platform absent from it is
  // turned off. A partial-update shape would make "turn every platform off"
  // inexpressible.
  "platforms": ["x", "reddit"],

  // Optional, per platform. Only the platforms named here change; a stored
  // window survives a save that does not mention it.
  //
  // SEND THE TIMEZONE. Absent, it falls back to the project's stored zone,
  // then the admin window's, then UTC — so bounds picked against a local
  // clock end up enforced against a different one. A UI that shows the user
  // a local-time window must stamp the zone that window was read in.
  "windows": {
    "x": { "start": "09:00", "end": "17:00", "timezone": "Asia/Shanghai" }
  },

  // Optional — also commit the project's drafts. NOT needed when `enabled`
  // flips this switch from off to on: that edge commits on its own.
  "commit": true,
  "publishMethod": "extension" | "api"   // optional, only meaningful with a commit
}
```

- **Response**: `{ "saved": true, "scheduled": <schedule result> | null, "rescheduled": <realign result> | null }`

`rescheduled` carries the same shape as on the master-switch endpoint above.
Unlike there it runs on **every** save, because a window edit is exactly when a
realignment is due — and since both passes only touch posts that are outside
their window, a save that changed nothing relevant moves nothing.

`scheduled` is `null` only when no commit ran. It otherwise carries the same
`scheduled` / `failed` / `total` / `alreadyScheduled` shape as
[`POST /posts/schedule`](./posts-api.md#post-postsschedule), scoped to the
committed platform slice.

### When this endpoint commits

A commit runs when **either** `commit: true` is sent, **or** `enabled: true`
flips the feature switch from off to on.

**Why the switch-on commits.** The switch used to be pure configuration. That
read as a clean separation and produced a dead end: a project whose plan
materialized while publishing was off kept its posts in `DRAFT`, the switch-on
did not move them, and nothing else ever would — the user saw "Scheduled
publishing: on", an empty queue, and no control that explained the gap.

**Only the OFF→ON edge.** A save that leaves an already-on switch on — a window
edit, a platform reorder — still needs an explicit `commit`, so editing a window
never silently queues a batch behind the user. A save that turns the switch
**off** commits nothing.

The edge is detected **server-side**, deliberately: only the server sees the
previous value that makes an edge an edge, and every caller of this endpoint has
to get the same behaviour.

**The plan id is resolved server-side** from the project's active plan. The
client never names a plan, so it cannot name the wrong one.

**A project with no ACTIVE plan still commits.** `getActivePlan` requires
`startsAt <= now <= endsAt`, so a plan that ran past its end date stops being
"active" while its `DRAFT` posts are still live rows on the calendar — and the
supersede sweep only deletes drafts when a *newer* plan materializes. Those posts
used to be unreachable by every path: nothing queued them, and the 7-day stale
sweep does not look at `DRAFT`. The commit therefore falls back to a
**project-scoped** batch (every live plan post of the project) when no plan is
active, keeping the same two invariants — `operationPlanId: { not: null }` so a
hand-authored draft is never swept in, and `deletedAt: null` so a superseded
plan's drafts are never resurrected. A project that has never generated a plan
commits an empty batch rather than erroring.

⚠️ **Committing a backlog publishes it immediately.** An overdue draft keeps its
past `publishDate` — the window pass never moves a time backwards across the
clock — so it is due the instant it reaches `QUEUE`. See
[Operational consequences](./post-lifecycle-draft-to-published.md#operational-consequences)
for what that means for a project holding a large backlog, and how to stage it.

**Not routed through `EngageService.saveConfig`.** That method starts the global
Engage workflows and kicks an immediate scan whenever it is handed `enabled` —
saving publishing settings has no business doing either.

### Plan (re)generation also commits

A commit also runs from a trigger entirely outside this endpoint:
`_materializePlanPosts` (`operation-plan.service.ts`) calls the same
`PostsService.schedulePlanPosts` this endpoint calls, right after every
materialization — the first time a plan reaches `READY`, an idempotent retry of
an already-`READY` plan, and a `BILLING_PENDING` reconciliation.

**Why.** The OFF→ON edge above only fires once, at the moment Automation is
switched on. A project that generates (or regenerates) a plan while Automation is
**already** on never crosses that edge, so nothing would ever commit its fresh
`DRAFT`s — the same dead end the switch-on commit exists to close, mirrored onto
the opposite ordering of "turn Automation on" and "make new content".

**Scope.** Plan-scoped to the plan that just materialized, not project-wide — a
plan stranded in `DRAFT` from before this existed still needs the project-scoped
fallback (no active plan → every live plan post) that this endpoint's own commit
falls back to.

**Safety.** `schedulePlanPosts` re-checks `isPublishingActive` and the
per-platform filter itself, so calling it unconditionally after every
materialization is a no-op for a project with Automation off, or for a platform
the project has not enabled — nothing here bypasses the switch chain above. It is
also idempotent: only rows still `DRAFT` are touched, so a repeated
materialization (the retry / reconcile paths) never re-commits an already-`QUEUE`
post.

**Best-effort.** Wrapped the same way the alignment call beside it is — a
generation that succeeded must not be reported as failed because the commit
could not run; a failure is logged and the posts simply stay `DRAFT`, recoverable
the normal way (an explicit `commit: true`, or the OFF→ON edge above).

### Per-platform publish time window

Three tiers, most specific wins: **project window → admin platform override →
admin global default**. The admin tiers live in the `extension_publish.time_window`
setting (see [posts-api.md](./posts-api.md)); the project tier is what this
endpoint writes.

`start`/`end` are local `"HH:MM"` and may wrap past midnight (e.g. `22:00`–`02:00`).
A platform with no window at any tier is **unconstrained**.

The zone resolves per window: the project's own `timezone` wins; absent, it
inherits the zone of the admin window it narrows (an admin who pinned
`America/New_York` meant those bounds to be New York time, and a project
shortening the hours inside that window did not mean to reinterpret them);
absent both, **UTC**. `GET /automation` returns the resolved zone alongside each
window, so a client can show which zone the times are actually enforced in
rather than assuming the viewer's own.

The rule is the same everywhere it runs: if a `DRAFT` post's platform resolves to
a window and its `publishDate` falls outside that window (in the window's
timezone), a **new random instant inside the window** replaces it — re-picked,
never clamped to the nearest boundary, since the materialized time was only ever
the plan's generated default. A post already **inside** its window is never
touched. Applies group-wide: a thread's segments share one publish time.

A malformed project window is **dropped** and the admin tier stands, rather than
the window being cleared — a bad edit must never widen publishing past what an
admin allowed.

**Bounds are anchored to the wall clock, not to midnight-plus-N-minutes.** The
two are the same on 363 days a year and different on the two a DST zone is 23 or
25 hours long: midnight + 9h is `10:00` on a spring-forward day, and a window the
transition falls *inside* — say `01:00`–`05:00` — is three real hours that day and
five on the fall-back day, not the four its bounds suggest. Each occurrence
therefore resolves its own opening instant and its own real duration, so
`09:00`–`18:00` means those hours every day of the year, which is the entire
point of expressing a window in local time. (Before this, a post could be placed
at `05:59` local in a window that closed at `05:00`.)

#### When the alignment runs

Three times, and all three are needed — none of them subsumes another:

| When | Scope | Why it cannot be dropped |
| --- | --- | --- |
| **Plan generation** (`POST /projects/:projectId/operation-plans`) | that plan's DRAFTs | Without it the calendar shows the generator's own times, which then silently change at commit. What the user sees should be when the post goes out. This pass itself still only ever touches `DRAFT`s — but generation as a whole now also *commits* those aligned drafts when Automation is already active; see [Plan (re)generation also commits](#plan-regeneration-also-commits). |
| **Saving publishing settings** (this endpoint) and the master switch going **OFF→ON** | the project's DRAFTs, then its QUEUE | The window that matters is the one that exists *now*; a window edited after generation has to reach the posts already scheduled. DRAFTs first, because the QUEUE pass measures its gap against them — spacing against a draft that is itself about to move is spacing against a slot nobody uses. |
| **Commit** (`commit: true`) | the committed slice | Last line of defence — the window may have changed since the save, and this is the point of no return. |

Running it more than once is safe **because only out-of-window posts move**: the
second pass finds everything already compliant and does nothing. That same
property is why a user who dragged a post to a different time inside the window
keeps that time.

The generation and settings passes are **best-effort** — neither generating a
plan nor saving settings fails because the schedule could not be tidied — and
both are gated on the same `enabled && publishing.enabled` chain as the commit.

Both passes read `DRAFT` **and** `QUEUE` even though each moves only one of
them: a post the other pass owns still occupies a slot in the same window, and a
placement blind to it would drop a post right on top of one. The posts a pass
does not own are pinned — they hold their slot and the minimum gap is measured
against them.

**A post is never moved backwards across the clock.** The window is anchored to
the post's own local day, so committing at 19:00 a post dated 22:00 tonight
against a `09:00`–`18:00` window offers a time *this morning* — and a `QUEUE`
post dated in the past publishes on the spot, which is the opposite of what a
window is for. Such a post keeps its own time (out-of-window is bad;
published-right-now is worse) and the alignment passes report it as
`window-passed`. All three passes apply this, the commit included, so they cannot
disagree about it.

#### Rescheduling posts that are already queued

Moving a `QUEUE` post is a different operation, not a different filter, and it
has its own method (`rescheduleQueuedPlanPosts`).

A queued post's publish time is not a column you can move. An API post's Temporal
workflow read its `publishDate` when it started, sleeps until then, and
**returns** on waking to find the date changed — so a bare `UPDATE` strands it in
`QUEUE` until the stale sweep turns it into an unexplained `ERROR`. Moving one
means writing the date **and** terminating + restarting its workflow, behind the
same two gates [`changeDate`](../libraries/nestjs-libraries/src/database/prisma/posts/posts.service.ts)
uses:

| Gate | Skipped as | Why |
| --- | --- | --- |
| `releaseId` starts with `claim_` | `claimed` | A workflow may already be inside `postSocial`, and terminating it cannot cancel an in-flight HTTP call — a new workflow would publish a **second copy**. |
| less than 30s to `publishDate` | `imminent` | The workflow may no longer be sleeping, which is what makes `terminate()` clean. A past-due post falls here too. |
| the new time would be in the past | `window-passed` | See above. |
| the workflow restart threw | `workflow-failed` | The date is written and the old timer is gone, so the post has **no timer** and must be rescheduled. Not reverted — a revert can fail too — but named loudly and sent to Sentry. |

Both gates **skip** rather than fail: this runs as a follow-up to saving
settings, where "one of eleven posts is publishing right now" is a normal state
of the world, not an error the save should surface as a failure. Every skip is
returned so the caller can say what was left alone — the two write endpoints
carry it back as `rescheduled`.

Moves are applied **serially**, because each one terminates and restarts a
Temporal workflow and a burst of those is the load pattern that makes
`terminate()` race the timer it is trying to beat.

Extension-published posts take the same path: `startWorkflow` recognises them and
returns without touching Temporal, and the extension's publish-due query is
`publishDate <= now`, so the row change is all they need. The gates still apply —
a post inside its lockout is one the extension may already be publishing.

#### Minimum gap between posts

`extension_publish.min_gap` — `{ default: 30, platforms: { <platform>: 45 } }`,
in minutes, resolved platform override → global default → built-in **30**, then
combined with the `platform_pacing` write floor using `max` (for every platform,
including TikTok and YouTube).

The window says *when* a project may publish; this says how close together two of
its posts may land. Without it the window pass was per-post and blind: two posts
re-picked independently could land in the same minute, which on a narrow window
was likely rather than unlucky. Posts are therefore allocated per **window
instance** (one platform, one occurrence of the window) so each placement can see
its siblings.

The default is deliberately generous. It is a **target, not a constraint** — see
the degradation below — so a wide window is the only place it has any effect, and
that is exactly where a small value would let three posts pile into five minutes
of a nine-hour window with nothing to pull them apart. For reference the engage
reply driver's own gap is 25 minutes, and an original post is a higher-risk action
than a reply.

Two things it does **not** do:

- **It never widens the window.** When the window cannot hold its posts at the
  configured gap, the gap degrades — full gap → an even `span/(n+1)` share → none
  — and the shortfall is logged with the window and the gap actually applied.
  Overflowing the window is the precise thing this mechanism exists to prevent,
  so it is never traded for spacing. A window too narrow for its posts is a
  configuration problem, and saying so beats quietly producing a schedule nobody
  asked for.
- **It does not retrofit onto compliant posts.** The gap is enforced against the
  posts being *placed*. Two posts already sitting one minute apart *inside* the
  window stay one minute apart — moving them would mean re-rolling in-window
  times, which is what makes every save shuffle a schedule that was fine.

Not to be confused with `extension_publish.segment_gap`, which is the
**seconds**-scale pause between the segments of one thread. That is what a real
thread looks like; different posts are not a thread.

### Platform filter

`platforms` restricts the commit to those platforms, matching
`Post.providerIdentifier` case-insensitively (`"X"` and `"x"` are the same
filter). Every count in the result — `total`, `alreadyScheduled`, `scheduled`,
`failed` — is scoped to the filtered set, so a caller that committed only `x`
never sees counts for posts it did not ask to touch.

Idempotent by construction: `state = DRAFT` is itself the filter, so a repeated
commit matches nothing. `total > 0` with an empty `scheduled` means the slice is
already committed; `total = 0` means nothing matched.

---

## POST /projects/:projectId/automation/replies

Save the managed-reply half: the config flags and the per-platform reply policy.

- **Body** — every field optional; only what is present is written, so a client
  can flip one switch without restating the rest. An entirely empty body is a
  `400` rather than a silent no-op reported as success.

```jsonc
{
  // The managed-reply switch, and the ONLY switch this endpoint accepts. Sent
  // as `true` it also turns Engage's post scanning on.
  "autoReplyEnabled": true,

  // The COMPLETE per-platform reply policy set — not a delta. Any platform
  // absent from this map has its reply policy CLEARED. Omit the field entirely
  // to leave every policy untouched.
  //
  // What a reply SAYS (strategy, length, mention tags) and WHEN it may be sent
  // (`activeHours`, `dailyReplyLimit`) share one object. Omitting the schedule
  // keys runs that platform on the defaults — see "The reply schedule" above.
  //
  // `activeHours` is the same `{ start, end, timezone? }` a publish window
  // uses and the same shape the GET reports, so a client writes back exactly
  // what it read.
  "policies": {
    "x": {
      "autoReplyEnabled": true,
      "length": "short",
      "mentionTags": ["@acme"],
      "activeHours": { "start": "08:00", "end": "18:00", "timezone": "Asia/Shanghai" },
      "dailyReplyLimit": 4
    }
  }
}
```

> **Two spellings of the window, and `activeHours` wins.** The column stores
> `windowStart` / `windowEnd` / `timezone`, and the GET echoes those stored keys
> back inside the policy blob beside the `activeHours` it computed — so a
> read-modify-write carries both. The flat keys are still accepted for older
> clients, but when a body has both, `activeHours` is the one applied: honouring
> the echoed keys would silently discard the edit the client just made. An
> `activeHours` that names no `timezone` CLEARS a stored one, because the window
> a client sends is the whole window.

**Unlike publishing**, the window is not a separate `windows` map. `policies` is
already keyed by platform, so a second map keyed the same way would mean writing
into two places to configure one platform; publishing needs one only because its
`platforms` is a list.

**Validated at the boundary**, by the same constraint `POST /engage/config` uses
— one blob, two doors, one rule. `autoReplyEnabled` must be a boolean,
`activeHours` `{ start: "HH:MM", end: "HH:MM", timezone?: string }` with
`start !== end` (or the legacy `windowStart`/`windowEnd`/`timezone`, both or
neither), `dailyReplyLimit` a whole number ≥ 0, `length` one of
`short|medium|long`, `mentionTags` an array of strings. A malformed one is a
`400` rather than a `200` that silently stores the default — the caller would
otherwise only notice when the number it set was not the number being enforced.
`autoReplyEnabled` is the field where that matters most: `"false"` is a
non-empty string, so an unvalidated one would read as **true** and start the
platform replying. A limit ABOVE the platform's ceiling is
accepted and clamped on read, so `GET /automation` is where you see what will
actually run.

### `policies` is the complete set, not a delta

Same shape rule as `platforms` on the publishing endpoint, for the same reason.
A platform the map does not name has its reply policy **cleared**:

| Stored | Body sends | Result |
| --- | --- | --- |
| `{ x, reddit }` | field **omitted** | both untouched |
| `{ x, reddit }` | `"policies": { "x": {…} }` | `x` replaced, **`reddit` cleared** |
| `{ x, reddit }` | `"policies": {}` | **both cleared** |
| `{ x }` | `"policies": { "x": {} }` | `x` cleared (an entry left with nothing is dropped) |

The replacement is per platform too: the object sent for `x` **is** that
platform's whole reply policy, so a key the caller does not restate is gone.

Under a merge neither "stop replying on reddit" nor "reset this panel" could be
said at all. A client can only overwrite keys whose names it knows, so a key it
has never heard of — a retired one, or one written by an older build — outlives
every save it makes. Clearing has to be expressible, and "absent means cleared"
is the only spelling that does not need a second, delete-shaped endpoint.

**This makes a partial save destructive.** A client that sends `policies` at all
must send the full set it wants stored. To change one switch — including
`autoReplyEnabled` alone — omit the field rather than sending `{}`.

Platform keys are matched case-insensitively (`"X"` updates the stored `x`
rather than creating a second entry beside it).

### Two switches have no field here

Deliberately, and a body carrying either is ignored as an unrecognised property:

- **`scanEnabled`** — Engage's scan switch is the Engage page's. This endpoint
  turns it on implicitly when replying goes on, never off when replying goes off.
- **`autoReplyMode`** — retired entirely. Managed replying has one behaviour, so
  the switch above is the whole answer. See
  [There is no reply MODE](#there-is-no-reply-mode).

`autoReplyEnabled` and `policies[p].autoReplyEnabled` are two levels of the same
chain, not two names for one switch — see
[the switch chain](#the-switch-chain). The two levels are written independently:
turning replying off while omitting `policies` never rewrites the per-platform
selection, or turning it back on would restore an empty form instead of the
configuration that was there.

- **Response**: `{ "saved": true }`

Per-ACCOUNT authorization is deliberately not accepted. Automation never picks an
account — it sends through the extension's own browser session, so the identity
is whoever the user is signed in as; choosing a specific account is a per-post
edit on a different surface. The flag such a payload would write
(`IntegrationProject.engageEnabled`) is an Engage setting no gate anywhere reads,
and it stays on the Engage surface, which has a UI for it.

Publishing keys (`publishingEnabled`, `publishingWindowStart`,
`publishingWindowEnd`, `publishingTimezone`) sent here are **dropped**: they are
the publishing endpoint's to change. Conversely, the publishing endpoint
preserves every reply-side key.

Both halves currently share `EngageConfig.replyPolicies`, so the replacement
above is scoped to the **reply half only**: a platform cleared by an omitted key
keeps its publishing keys, and is dropped from the map entirely only when nothing
at all is left. Clearing a reply policy therefore never moves a publish window,
which is exactly the cross-module clobbering this split exists to end. Splitting
that column is tracked separately.

Config flags **do** go through `EngageService.saveConfig`, so switching replying
on — which switches scanning on with it — also starts Engage's workflows and
triggers an immediate scan, exactly as `POST /engage/config` does. That is the
point: the opportunities a newly enabled reply config needs start arriving at
once rather than at the next scheduled scan.

`POST /engage/config` takes the same switch under the name `autoReplyEnabled`,
and still refuses it without a `projectId` — the driver only reads project-scoped
configs, so a switch set on the legacy null-project row would be inert.
