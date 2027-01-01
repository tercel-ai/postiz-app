# Multi-node Sending API Responsibilities and Documentation Ownership

Updated: 2026-10-20. This index supports integration across the backend, extension, and platform administration app. It distinguishes APIs that aisee-app must integrate from other implemented APIs. It does not change any interface or permission.

## Documentation Locations

| Document | Audience and maintained content |
| --- | --- |
| [Single-node and multi-node sending upgrade overview](multi-node-sending-before-after.md) | Before-and-after comparisons across the three repositories, cross-repository calls, flowcharts, sequence diagrams, and deployment order |
| [aisee-app frontend integration guide](../../aisee-app/docs/aisee-app-multi-node-integration.md) | Page changes, call order, code entry points, and acceptance criteria |
| [aisee-app frontend API reference](../../aisee-app/docs/aisee-app-multi-node-integration-reference.md) | Actual frontend business calls, field sources, and response handling; not the complete backend protocol |
| [Organization sending modes](organization-sending-modes.md) | System capability, organization state machine, transition safeguards, platform-write receipts, and exception handling |
| [Account and node design](../../aisee-dev-workspace/architecture/project-account-extension-node-binding-design.md) | Account binding, node and execution protocols, concurrency, permits, quotas, and storage design |
| [Optional account selection policy](../../aisee-dev-workspace/architecture/project-account-optional-identity-implementation.md) | REQUIRED/OPTIONAL, first-claim binding, and server-side safeguards |
| [Administration page](../../aisee-manage/app/pages/post/config/sending/index.tsx) | Display and modification of the system capability switch and account selection policy |

The two frontend integration documents remain in `aisee-app/docs` and focus on frontend delivery. Backend design stays in its owning repository; frontend developers should not have to infer the current call order from historical protocols.

## Integration Responsibilities

| API or capability | Primary caller in this release | Additional aisee-app integration required? |
| --- | --- | --- |
| Project sending-context | aisee-app | Yes. Unified initialization already aggregates the mode, preselection policy, accounts, reported nodes, and defaults |
| Project sending-accounts/save | aisee-app | Yes. Saves Project defaults without requiring a client-supplied revision field |
| Existing Post / Engage business APIs, saved-content enqueue, business status, and retry | aisee-app | Adapt existing entry points while preserving the original record identity; see the frontend reference |
| GET/POST /sending/mode | aisee-app organization settings and extension Options | Required for organization settings. This is not a platform super-admin API, and each editor does not need to query it separately |
| GET/POST/PUT /admin/settings/sending.account_bound_enabled | aisee-manage | No. System capability switch requiring platform super-admin permissions |
| GET/POST/PUT /admin/settings/sending.account_selection_policy | aisee-manage | No. System REQUIRED/OPTIONAL policy, separate from the organization's autonomous/controlled mode |
| /extension/send-protocol | Extension | Not required for new frontend initialization; no longer a prerequisite before sending-context |
| /user/send-preferences | Existing personal-policy clients and backend aggregation | No new personal-settings UI in this release. Project context already returns the effective preselection requirement |
| GET /projects/:id/sending-accounts and organization sending-accounts | Compatibility clients and standalone default-configuration clients | Project pages use context in this release; organization-wide default-account UI remains deferred |
| GET /integrations/list, Project account lists, and reply-accounts queries | Existing account-management and compatibility clients | Preserve their existing uses; new selectors do not need to assemble these GET responses again |
| Project account association and reply-permission updates | Existing authorization flows | Preserve explicit user authorization; selectors do not grant permissions automatically |
| /extension/nodes registration, credential verification, and node-session reporting | Extension and its diagnostic/node-management clients | Not part of this frontend integration. Account lists use context terminals; the Web app does not generate node identities or transmit node credentials |
| /extension/send-attempts claim/renew/draft-exposure/preflight/start/outcome and related operations | Extension executor | No. Enqueuing business content from the Web app does not grant permission to write to a platform |
| General /sending/executions queries and reconciliation | Operations tools with the required permissions | General execution inspection remains privileged. The scoped attended post-review exception below exposes no execution credentials |
| /sending/mode/autonomous-effects and resolve | Organization-admin exception-handling tools | Outside the current frontend scope; mode settings do not implicitly add a manual reconciliation UI |

“Not part of this integration” does not remove existing functionality or change permissions. The table classifies integration responsibilities; controllers and services remain authoritative for authorization.

All controlled browser platforms report through `POST /integrations/extension-session`.
A fresh verified actor report with `nameObserved: true` replaces the matched
integration's `name` with the nonblank name read in that probe. Blank, cached,
replayed or unmarked names preserve the existing value. Older clients use the
existing report contract and can still synchronize handles. The optional flag
is compatible with older servers. The account keeps its ID and bindings, and
`sending-context` returns the stored fields through its existing contract.

Node reports, including Controlled drain reports during Autonomous mode, use
the same channel entitlement and count non-deleted channels when creating or
restoring one. A failed package lookup returns the per-platform
`ACCOUNT_CHANNEL_ENTITLEMENT_UNAVAILABLE` code if the provider allows new
connections. A successful lookup at capacity returns `ACCOUNT_CHANNEL_LIMIT`. Node reports
bound the strict package read, including its response body, to four seconds.
Malformed package data or an unusable effective channel limit receives the
unavailable code. A recognized plan can still supply missing raw limits.
A verified existing channel still accepts a session observation in either case.
The no-node reporting path and send admission keep their existing rules. TikTok
does not register through the extension's no-node reporting path.

## Controlled account selection at claim and start

This rule supersedes first-available-browser selection for OPTIONAL work.
The existing claim, publish-due and reply-due endpoints use the same decision for
manual, automated, priority and targeted work. A verified session alone cannot
supply an account. An unbound original waits for an explicit selection or a
matching project or organization default for its platform and action. A configured
but unavailable project account blocks fallback. The preselection barrier still applies.

For an inherited target that differs from the effective default, the claim returns
no payload for that item, including on replay. The original keeps its account and
intent. The business summary can return `timing.reason=SEND_BINDING_RECONFIRMATION_REQUIRED`
without marking a failure or disabling a safe `allowedActions.selectAccount`.
Saving a changed effective default records the existing `PRESELECTION_REQUIRED`
marker on affected bound inherited queue items and originals kept as editable
drafts in the same transaction. Restoring that default, requeueing the draft
and replaying earlier claims cannot release the hold. Explicit routes require
recorded evidence for the selected account, or a selection receipt that matches
the account and route revision on the same intent. Generic creation and Reply
queue receipts retain their idempotency role. They do not prove account choice.
Legacy adoption retains the old target and requires selection before execution.
Switching to autonomous mode rechecks the same selection rules before transferring
a bound route. It records previously undetected mismatches and keeps the original
intent in the controlled drain. The autonomous browser-write endpoint refuses
authorization for an original still bound to Controlled mode or a previously transferred original with a retained hold. Use the existing revision-checked original edit
or explicit Post Now account selection operation. An expired browser reservation without native authorization cannot be reclaimed
or changed on lease expiry. The original must report a verified stop or settle
through the existing review path where eligible. For a single-segment attempt,
an authenticated no-permit stop permits explicit account reselection while
retaining its original evidence. Native reservations still use the existing
pre-permit protection and expiry path.
Unbound work retains `ACCOUNT_BINDING_REQUIRED`. Changing only the date or text
does not constitute an explicit selection.

For a held original, the full `POST /posts` editor may send
`posts[0].confirmedIntegrationId` on `schedule` or `now` after user confirmation.
It must match the current original account and the explicit `integration.id`.
The original must still be editable with matching route and content revisions.
The item response echoes `confirmedIntegrationId` only for this operation.
Selecting a different account uses the existing explicit edit. Prefilling the
original account leaves the hold intact. A saved queue edit still on hold
returns `sending.timing.reason=SEND_BINDING_RECONFIRMATION_REQUIRED`. The
status API also exposes this reason on a held, editable withdrawn draft.
Deploy the backend before the website. No schema or extension change is needed.

Before the first permit the server checks the route again. A pristine native
reservation can be cancelled using existing account-change evidence, with
`granted=false` and the intent back in QUEUED. Existing permits, exposed drafts,
confirmed segments and unresolved evidence retain their original protections.
No API shape or schema changes. Deploy all backend instances first, then update
the extension to hide unbound and mismatched previews. Older extensions are
subject to the same server checks. No history rewrite or automatic replay.

## Integration catalog and account connection

- New OAuth starts, callbacks and pending page selection must be allowed by
  `providers.user_allowed_platforms`. A closed provider returns
  `403 USER_PROVIDER_NOT_ALLOWED`. Page selection on a deleted pending channel
  returns `404` without contacting the provider or restoring a target channel.
  A refresh target accepts either the channel ID
  or an unambiguous provider account ID within the current organization and
  provider; deleted or unfinished channels are not refresh targets.
- A refresh callback trusts only the server-side refresh state, validates that
  the provider returned the target account, and updates only that active row.
  Invalid or outdated refresh state returns `400 INVALID_REFRESH_TARGET`.
  Registered OAuth callback origins are request-local, including custom instance
  registration and code exchange; they do not change process configuration.
- Both extension reporting routes preserve existing observations and verification.
  Creating or restoring an Integration still needs channel entitlement and its
  provider must be in the catalog. Control-plane refusals use the existing
  `ACCOUNT_CREATION_NOT_ALLOWED` handling. An unreadable catalog prevents new
  accounts without blocking reports for active ones. No extension payload,
  actor binding, send authorization, pacing or receipt changes.
- Roll out the backend before the website. The refresh state is short-lived
  (five minutes); a refresh started on a previous backend version may need
  to be restarted during rollout. No schema or catalog migration is needed.

## Safety Information Retained by the Frontend

Requirements differ by API. Enqueuing a saved Reply needs only `sentReplyId` and optional `integrationId`. The backend prevents duplicates using the original draft/task and uses the content currently stored on the server for the first enqueue; the frontend does not supply a revision or request identifier. Post creation, Project default saves, and mode saves still carry identifiers or revisions automatically according to their own contracts. Do not remove those fields globally or add them indiscriminately to every request. The frontend preserves original record IDs and business `allowedActions`, distinguishes request retries from another send attempt, and never creates new content to bypass an outcome awaiting confirmation.

## Documentation Corrections

- Replace the old frontend flow of “read the extension protocol, then query accounts, policy, and defaults separately” with Project context as the unified entry point.
- Keep page-level tasks in the frontend guide and actual business requests with field-by-field explanations in the API reference.
- Keep system configuration, node registration, execution, and reconciliation outside aisee-app development responsibilities.
- Preserve organization-admin mode settings and existing account authorization, manual-send confirmation, automation, and autonomous sending. Consolidating documentation does not change functionality.
- Treat legacy `planId` adaptation in existing plan submissions as business compatibility, not as a dependency of the new multi-node protocol.


## Attended recovery of an unsent post

The standalone extension can offer **Review result** for an original uncertain single-post attempt. `GET /sending/executions/:id/posts/:rootPostId/review` returns only eligibility, the current resolution revision, and the target account. `POST /sending/executions/:id/posts/:rootPostId/review-not-sent` accepts an `eventId`, that revision, and explicit `reviewedNotSent: true` and `draftsClosed: true` acknowledgments. The reviewer must inspect the target account and close all original platform drafts before confirming non-submission. A filled composer or an expired lease alone is not proof of non-submission.

This is a narrow attended exception to general execution reconciliation. Only an active organization member who originally owned the intent policy or registered its executor node may use it, with project ownership checked. Both endpoints require the original EXTENSION POST, exactly one matching root payload and segment, matching intent/execution/content/route/fencing scope, no confirmed segment in the intent history, an expired execution lease, completion of the applicable cooldown, and no newer account writer. Ordinarily the submit permission must also have expired, or the exposed or unknown draft must have no permit fields. For renewable media in reconciliation, both preview and attended confirmation use the expired lease and the same stopped-execution checks even when the original upload deadline is later. A fixed-lease client cannot use this exception. Generic executor stop receipts still require the original permit to expire or a supported platform stop proof. Other partial publications retain administrator review. The original sender may use [X thread resume](#original-sender-resume-of-an-untouched-x-thread) for eligible untouched parts. The general execution inspection and reconciliation endpoints retain their superadministrator requirement.

The write rechecks all conditions in the existing serializable send transaction, records an audited `definitely_not_submitted` outcome in the original ledger, settles held quota, and increments the resolution revision. Stable event receipts make acknowledgment retries idempotent while preventing them from resetting a later retry. No platform write or requeue occurs. Only the existing, separately checked `POST /posts/:rootPostId/retry` queues another attempt.

Design scope: this addresses a user who verified that an older filled composer was never submitted. It reuses SendOutcomeEvent, the existing quota/account settlement, and the existing retry endpoint, with bounded single-attempt reads and an indexed confirmed-history count. It adds no schema, independent recovery queue, expiry-based permission, or change to existing API contracts. Existing clients remain compatible; the new optional extension flow requires a backend with these routes. A future change to thread recovery requires separate evidence for each segment.


## Explicit Post now on an idle controlled queue

`POST /posts/schedule` accepts an explicit per-post `date` together with `expectedRouteRevision` and `expectedContentRevision` when an original controlled EXTENSION POST is already QUEUED. This updates the original root/thread schedule under the existing serializable send transaction. It does not edit content, replace the intent, claim work, allocate quota, or bypass pacing. Only an idle QUEUED intent with no active writer, uncertain or confirmed history, or legacy occupancy can be rescheduled. Reserved, sending, reconciling, or published work is rejected. The business summary exposes `allowedActions.reschedule` only for that idle queue; plain enqueue replays continue to retain their original date.

After an eligible Post Now enters the queue, aisee-app can wake the local
extension using the existing `aisee:post-publish` event with accepted `postIds`.
For CONTROLLED, it checks the Automation Post default, the accepted root route
and the cached local actor. AUTONOMOUS keeps its eligible current-session path.
Other eligible nodes discover the task normally. The event can display the
original while it waits. The existing claim provides the frozen task, target,
schedule and sending authorization.


## Durable X draft exposure

For older clients without NATIVE_FLOW_V1, before opening a controlled X post or reply composer the executor records local draft exposure and obtains
`POST /extension/send-attempts/:id/segments/:index/draft-exposure`. The authenticated
original node and lease are required. The acknowledgment persists the existing
PENDING segment result as `draft_exposed`, keeps the execution and intent SENDING,
and retains account occupancy without allocating a submit permit or quota. An
expired exposed draft cannot be reclaimed or renewed into another sender for the
same content. Account occupancy is separate: after lease, the existing 30-minute
preparation deadline and all permits expire, a fenced release retains the original
content as UNKNOWN/RECONCILING while independent tasks wait through account pacing.
The preparation gap is captured by the existing policy read at exposure. A missing
acknowledgment prevents the browser from opening the draft. Content/media validation
and downloads run before exposure; opening X is already an exposure boundary because
it can restore a draft before injection. Deploy this backend endpoint before loading
a new executor that requires it. No new HTTP field or database migration is needed.

An older client renews the original execution before exposing a later X thread draft. NATIVE_FLOW_V1 instead checks and authorizes each segment before native work, with no renewal during that segment. Retained ownership, prior confirmation, account spacing, and the original
applicable preparation cap remain enforced. A still-owned native X thread
uses the pacing-relative preparation deadline described below. An already exposed draft with an
expired lease requires attended review instead of renewal. Original-node
pre-permit UNKNOWN reports retain reconciliation; stale-owner reports preserve
their evidence and quarantine competing owners. Single original posts can use
attended absence review after the lease expires, including a browser crash before
any outcome report. Replies and partial threads retain administrator resolution.


## Explicit owner-requested retry of an uncertain post

For a manual Controlled extension Post with an explicit frozen account and an
UNKNOWN segment, the scoped review can return `reconfirmIntegrationId` when
the original choice needs confirmation. The owner must review the original
account and duplicate risk. Send `confirmedIntegrationId` with that exact
ID, `confirmDuplicateRisk: true`, the reviewed resolution revision and a
fresh request ID to the same execution retry endpoint. The successful response
echoes the confirmed ID. An omitted or changed account cannot clear the hold.
A confirmed choice is recorded on the existing intent. Session sync, defaults,
mode changes and ordinary retry receipts cannot supply this confirmation.

For a previously accepted owner retry with no replacement, the original
execution remains RETRY_REQUESTED and the intent remains QUEUED. Only its
immediately preceding fence and matching owner retry receipt qualify.
The scoped review checks the original chain, account, prior authority and
absence of any confirmed segments. It never offers absence attestation for
that superseded execution. The confirmation transaction preserves the existing
queue date, priority, revisions of content and route, quota and outcome evidence.
General edit, account change and retry permissions remain frozen.
Deploy all backend instances before the extension. Earlier clients cannot
clear the hold. No schema change, backfill or automatic retry is needed.

The extension can offer **Retry** for an uncertain original Post
attempt, including a thread with zero confirmed segments. The scoped `GET /sending/executions/:id/posts/:rootPostId/review` adds
`canRetryUnconfirmed` alongside `expectedResolutionRevision`. This admission flag
requires controlled sending, an active project, a ready account, the original
owner scope, loss of write authority, and no confirmed or newer
writer. It does not assert that the first attempt was unsent.

The initiating action is the user's Retry in the extension or Post Now on the
website. The extension checks the live Medium account and any matching publication,
then uses this same endpoint if no confirmed publication was found. A positive
local Medium receipt blocks requeue even if its report never reaches the backend;
the extension requests result synchronization instead of trusting stale eligibility.

The service validates every ordered post and segment against the frozen payload,
content hashes, integration and route/content revisions. Any current or historical
confirmed segment, release evidence, live permit, changed chain or competing
writer blocks a whole-post retry. Untouched trailing PENDING segments are allowed
only without authorization or result evidence; at least one stopped uncertain or
exposed segment must remain. Reply retry and legacy absence review remain
single-segment operations. The old absence-review response reports
`canReviewNotSent:false` for threads, without blocking `canRetryUnconfirmed`.

A saved unverified platform URL or item ID, including the TikTok journal marker
for an observed video ID, requires publication review. The review reports
`retryBlockedReason: SEND_PUBLICATION_REVIEW_REQUIRED`, with both retry and
generic absence review disabled. The same reason appears in the Post's
`allowedActions.retry` and timing. Ordinary Retry, Post Now, changing the account
and editing before sending all check the saved original evidence in their
mutation transactions. Claim and initial write authorization also check earlier
attempts on the same intent, including retries already queued by older clients.
This recheck covers the gap between a website preview and submission, when
another browser may report a new result. A platform event that has not reached
the server can still be protected by the original browser's journal. The server
has no basis to infer that event from a timeout or the end of occupancy.

The client can inspect the platform in the authenticated browser and report a
supported result through the original reconciliation path. A later generic
UNKNOWN or stop report cannot erase a saved candidate. Existing privileged,
revision-checked reconciliation remains available for cases without a supported
browser lookup. Duplicate-risk confirmation cannot clear this hold. An UNKNOWN without
a publication clue keeps the original recovery rules. YouTube exact-draft resume
keeps its existing source and identity checks. Deploy all backend replicas
before the website and extension. No migration or history replay is needed.

Earlier servers could automatically queue a local video after a structured
pre-submit stop. Claim and initial authorization recognize the outstanding old
automatic retry from its original execution and deadline-bearing outcome event.
At claim, an untouched queue returns to the existing stopped state and ordinary
manual Retry. The stop receipt, pacing and any exact YouTube draft are retained.

`POST /sending/executions/:id/posts/:rootPostId/retry` accepts a stable
`requestId` and `expectedResolutionRevision`, with optional `type: "now"` for
website Post Now. The optional type writes the existing root dispatch priority
and manual Post Now admission context in the same transaction. The idempotency
fingerprint includes this option when supplied. UNKNOWN requires
`confirmDuplicateRisk: true` or a reviewed Reddit absence decision. Missing
confirmation returns `SEND_DUPLICATE_RISK_CONFIRMATION_REQUIRED`. Reply
retains its waiting and review-required responses. The Post endpoint returns
`{sendIntentId,status:"QUEUED"}`. The serializable transaction retains the original
segment evidence and any HELD quota, archives its executor as `RETRY_REQUESTED`,
advances fencing and resolution revisions, releases only its account ownership,
and queues the same original intent. A SendMutationReceipt audits the requesting
member and makes transport retries idempotent, including after a newer claim.
No absence acknowledgments, negative outcome, content copy, or quota release are
implied. A later Medium claim uses the existing authenticated executor-status
read to observe the original RETRY_REQUESTED status before native operation,
and checks a higher fence and the same frozen account/content scope. It preserves
the original local UNKNOWN journal.

All platforms retain existing pacing for confirmed Posts and Replies. Other
outcomes use a three-minute minimum from verified stop, failure or UNKNOWN
report. Missing results use the end of write authority, independent of sweep
time. An exposed legacy X draft retains its preparation guard. Existing
confirmed cooldowns, quotas, write windows and active writers remain binding.
New ordinary native grants last at most ten minutes. Previous grants keep
their deadlines. For a single CONTROLLED X local OPFS video Post, an optional
`xLocalVideoRenewal: true` on native segment start requests up to two hours from
authorization. The server verifies the stored payload and preparation deadline
before granting it. The preparation deadline does not truncate an issued
extended grant. The grant ends at the earliest of the upload cap, the end of the current continuous platform write window (including overnight windows), or one second before a quota boundary. The server stores the X renewal opt-in in the existing execution context when it authorizes the segment. Only that execution uses the renewable protocol. The start response includes `occupancyLeaseExpiresAt` capped at 120 seconds or the permit deadline, whichever comes first. The extension calls the existing execution `renew` route every 30 seconds while waiting for Post. A successful response supplies `serverNow` and `leaseExpiresAt` without extending `submitBefore`. After worker loss the original execution can enter RECONCILING with an UNKNOWN segment. Normal writer recovery frees the account with the existing three-minute minimum cooldown, preserves confirmed pacing and accepts idempotent late receipts without replacing a later writer. There is no automatic replay.
An older server ignores the flag and an older extension omits it, retaining
the ordinary limit. The updated server also caps older X local video clients at the current window end. Cloud media and replies retain ordinary limits.
Prior X grants without the opt-in retain their fixed lease. YouTube and TikTok local uploads also require a renewable lease.
A reconciled uploader cannot renew that lease. After expiry, the two-hour
upload cap alone no longer blocks retry. Review can return `retryAvailableAt`
and `serverNow` with both actions false while waiting. Deploy the backend
first. Older clients lacking confirmation cannot request an UNKNOWN retry.
Old servers can still schedule stopped videos. Upgrade clients and reload
the extension. No schema migration or automatic historical replay is needed.
New authorization still enforces all ordinary account and quota checks.

Business status follows the current attempt; explicitly superseded uncertainty
remains in history and quota accounting. Any new late positive or uncertain
receipt from the superseded executor preserves its evidence and quarantines the
old and current writers. A confirmed late receipt commits the original held
quota. A stale negative receipt cannot reset a newer intent. Existing general
administrator reconciliation permissions remain unchanged. The
[exact local YouTube draft recovery](#controlled-youtube-local-video-execution)
can settle the original receipt before a replacement receives write authority.

Backend fencing blocks further automated authorization for the old executor.
It cannot disable a submit button already rendered by X or prevent a human from
submitting an old draft on another device. The extension should close original
local compose tabs before requesting another attempt when they are available;
late evidence remains a reconciliation event rather than proof of non-submission.


## Shared account pacing admission

Controlled claim discovery, X draft exposure, queued business timing, and final
submit authorization use the same account lower bound: the later of persisted
`nextWriteNotBefore` and `lastConfirmedAt + current operation gap`. For Posts,
the backend takes the larger of the platform write floor and the minimum from
`extension_publish.min_gap`. For every Controlled Post platform, including
TikTok and YouTube, that setting resolves in order from a valid platform
override to a valid global default to the built-in 30 minutes. The backend
uses deterministic minimums at authorization. A policy reduction takes
effect for new decisions while previously persisted cooldowns retain their
original deadlines.

For example, a previous REPLY can persist a three-minute interval while the
following POST requires thirty minutes. Expiry of the previous three-minute
clock alone does not make that POST eligible. Claim stays queued and the public
timing projection reports the thirty-minute bound before a composer opens. A
policy increase after reservation is rechecked at draft exposure, and the final
permit still rechecks policy, quotas, identity, account ownership, and deadlines
atomically. Timing projections allocate no quota and are not send permits.


## Seven-platform browser parity and diagnosis (2026-11-11)

The native baseline comparison and per-platform corrections are documented in
[`aisee-browser-extension/docs/account-bound-send-protocol.md`](../../aisee-browser-extension/docs/account-bound-send-protocol.md#seven-platform-native-flow-comparison-with-1209-2026-11-11).
LinkedIn comment-scope and stable profile-photo handling are browser-side fixes;
they add no API request or sending step. Final account, content, cookie, permit
and one-shot checks remain authoritative. A true local input rejection before any
tab or write settles NOT_SUBMITTED; missing or ambiguous post-dispatch evidence
continues to require reconciliation. These browser compatibility fixes do not
change CONTROLLED account binding or AUTONOMOUS current-session handover.

The existing read-only diagnosis script now accepts explicit platform and action
selectors. For example, run in the deployed backend checkout:

```sh
pnpm exec ts-node --project scripts/tsconfig.json scripts/diagnose-send-attempts.ts --user USER_ID --platform linkedin --action REPLY --details --limit 100
```

Use `--platform all --action all` to inspect both actions across all seven
platforms. For compatibility, a user scan without those selectors still defaults
to Dev.to replies. `--reply` always retains reply scope; `--organization`,
`--attempt`, pagination and output limits remain available. Output summarizes
stored stage/error codes rather than tokens, content or raw platform evidence.
The script does not repair or resend anything. Its help and mocked-query tests do
not connect to a database; an operator must verify the deployment database before
running a live diagnosis. A manually submitted comment needs positive verification
against its original record, not another send.


## Front-loaded native execution contract: NATIVE_FLOW_V1 (2026-11-12)

This user-approved contract supersedes the earlier controlled ordering of filling
first, then calling backend preflight/start. Implementation and the permitted joint regression suites are complete; live platform publication acceptance remains outstanding. The reference native flow is the actual 1.20.9 sibling checkout.

1. Before the native operation, recover old receipts, check the original business
   identity, negotiate ownership, and atomically claim the original task. Validate
   content/media and fetch assets before authorization where possible. Prepare an
   empty native composer and select any intended company persona
   without filling or attaching content. Personal sender identity comes from the
   verified account-management cache. X authorizes before opening a composer
   because opening it can restore an existing human-sendable draft.
2. Complete fresh backend preflight and actor reporting, then call the existing
   segment start route with `authorizationMode: NATIVE_FLOW_V1`. Existing frozen
   actor, project/organization membership, revision, fencing, pacing and quota
   checks remain. LinkedIn company sends require established company authority and explicit native
   company selection; a controlling personal account alone is not sufficient.
3. The acknowledged grant must echo `authorizationMode: NATIVE_FLOW_V1` and
   `executionDeadline`, equal to `submitBefore`. Except for local video uploads, new grants are bounded by ten
   minutes from authorization, the applicable thirty-minute preparation cap and
   quota-window ends. The first segment starts its preparation clock at claim.
   Later eligible X segments get 30 minutes inside allowed write windows
   after the effective account pacing floor. The backend merges eligible UTC
   intervals across clock changes and requires at least 30 seconds before the
   earliest applicable deadline. Their permit still expires by write-window
   close. The execution lease covers that same native
   window without renewal. An absent or mismatched echo must stop the new client
   before any native content mutation; it must not silently fall back to the old
   after-fill backend round trip. Old clients and API executors retain their
   existing short-permit behavior when the mode is omitted.
4. Persist and verify the grant in the local journal before allowing native work.
   `beforePrepare` performs the front-loaded server exchanges. After it returns,
   all backend interaction by the send path is deferred until the native operation
   returns a result or stops. In particular, there is no AIsee preflight, identity
   report, start, lease renewal or auth-token refresh between fill and submission.
   For the new mode an AUTHORIZED segment already protects possible draft
   exposure, so no separate X draft-exposure backend request is sent after start.
5. The legacy-named `beforeSubmit` callback is local admission before native
   filling/upload. It checks the cached owner/browser identity and durably
   consumes the existing one-shot command. The original page writer checks its
   bounded capability synchronously at its native click, without a separate
   after-fill coordinator, backend request or identity-discovery request. Verified
   Medium preview/Quora no-composer navigation may bind only the remaining budget
   to the same-origin/session document, never renew it. Reddit retains its native
   platform request after consumption. This client correction changes no backend
   API, mode/account rules, quota, frequency limit or database schema.
6. After the native operation completes, persist its result and any platform ID/URL
   before reporting the original execution outcome. Lost report acknowledgments
   replay only the same report/event; never replay the platform submission. Missing
   URLs or ambiguous outcomes remain uncertain instead of being invented as failed.
7. Worker loss, lost grant acknowledgments and expired native windows never
   recreate a usable permit. Retain the original content and ledger, apply existing
   fenced reconciliation/account cooldown rules, and preserve late receipts without
   stealing newer occupancy. Authorization is not permission to repeat a send.
8. Each thread segment is an individual platform write. Backend checks may occur
   between completed segments, before the next native operation; none may interrupt
   a segment already executing. Website status/history shapes and original IDs are
   unchanged. AUTONOMOUS retains current-browser identity, pre-work admission and
   post-work outcome reporting; its in-work owner checks must not refresh AIsee auth.

Required regressions include zero AIsee calls/renewals/auth refresh during native
work, denied/unsupported authorization before fill, preserved old-client defaults,
long native preparation within the actual deadline, local owner/session/persona
changes and expired-command rejection, restart without replay, idempotent outcome
replay, account pacing/quota boundaries, and all seven platforms' Post/Reply paths.

### Native media, worker lifetime and user-facing errors

File attachments are downloaded before content mutation and before authorization where the platform permits it. Native URL embeds, such as non-cover Dev.to Markdown images, retain their original URLs and do not introduce a separate file-upload step. Native uploads and platform-side processing remain inside the platform operation. Requested media must reach the platform's completed-upload/readiness condition before publication; a local preview is insufficient. X, LinkedIn and Dev.to stop when their attachment preparation fails instead of continuing with missing images. A stop after a page can contain a draft is not proof of non-submission and must not set `neverSent` or trigger automatic replay.

LinkedIn prepares the empty own-author scope before authorization. The original author snapshot is retained through filling and image-driven editor remounts; read-only marker restoration on the new editor does not authorize a different persona. Non-author media toolbar links do not change that identity proof.

The extension uses `chrome.runtime.getPlatformInfo()` every twenty seconds only during active native work, stopping in `finally` or at the local keepalive deadline (ten minutes by default, extended to the granted duration for longer uploads). This makes no network request and is not a backend lease renewal. Chrome documents that extension API calls reset the worker idle timer; bounded local activity reduces idle suspension but cannot guarantee survival across browser shutdown, OS sleep or every worker execution limit. See [Chrome service-worker lifecycle](https://developer.chrome.com/docs/extensions/develop/concepts/service-workers/lifecycle) and [service-worker migration guidance](https://developer.chrome.com/docs/extensions/develop/migrate/to-service-workers). The journal remains authoritative after worker loss.

History, publish activity and compose results map internal sending codes to actionable English at presentation boundaries. Raw stored errors, evidence, allowedActions and state decisions remain unchanged. Unsupported server authorization asks the user to update the backend/extension before retrying; unknown results ask for status review rather than claiming that nothing was sent.

### Cross-mode maintenance and crash context

Native activity is shared by CONTROLLED and AUTONOMOUS so automatic recovery, queue polling, scan/reply maintenance and scheduled session/auth maintenance defer while native work is active. Deferral must preserve one-shot alarms and recurring cadence rather than dropping pending work. Explicit user sign-in/sign-out remains available, and local owner/session checks still reject changed identities. A scheduler alarm must not refresh the AIsee token or negotiate another sending mode before checking this boundary.

X opens its composer after front-loaded authorization and immediately binds the new tab to the existing authorized journal using local storage only, before filling. The stored tab identity survives worker restart; failure to persist it stops native filling. This is not another start request or proof of non-submission. Existing original-record retry/reconciliation rules remain unchanged; this change does not add automatic replay or redesign explicit reply retry cleanup.

### Joint verification and rollout

Fresh final verification on 2026-11-12:

| Repository | Passed | Failed | Skipped | Scope |
| --- | ---: | ---: | ---: | --- |
| Standalone extension | 4096 | 0 | 0 | Full suite, 214 test files |
| Backend | 5478 | 0 | 15 | Full permitted suite, 329 test files |
| Website | 482 | 0 | 5 | All existing Node, PM2 startup and Python tests, run serially |

Type checks passed for all three repositories. Backend excludes the frozen `apps/extension/**`, `billing-records.query.sql.spec.ts` and `engage-normalize-sql-parity.spec.ts`; no database operation was performed. Website serial execution avoids the previously observed fixed-delay Bing test contention; it does not omit that collection. Backend and website skips are existing test declarations.

Acceptance evidence includes `native-prepare-boundary.spec.ts` for all fourteen Post/Reply entry points, `runtime.spec.ts` for the no-backend native interval and per-thread-segment ordering, `runtime-platforms.spec.ts` for durable one-shot consumption, `native-alarms.spec.ts` and `scheduler-native-boundary.spec.ts` for maintenance deferral, and `native-worker-lifetime.spec.ts` for bounded local-only keepalive. The backend `send-execution.service.spec.ts` verifies old-client defaults, native deadline bounds, company evidence, expiry/late ownership fencing, and successful 180-second Post/Reply work across actual CONTROLLED-to-AUTONOMOUS handover with exactly-once quota settlement. Media regression cases reject incomplete uploads; Dev.to also rejects a failed requested cover download before opening a page.

Deploy the backend before repacking/reloading the extension. Older clients that omit native opt-in retain their old short-permit behavior. A new extension against an old or inconsistent server stops before filling instead of silently reverting to after-fill authorization. This change needs no schema migration and keeps original business IDs and outcome events. It does not automatically repair historical UNKNOWN records or claim that a closed page proves non-submission. No real social post/reply was submitted during this verification.


## Direct local database diagnosis (2026-11-12)

`diagnose-send-attempts.ts` runs locally against the configured PostgreSQL connection; it does not call the backend HTTP API. After validating `DATABASE_URL`, the script passes that exact URL as the Prisma datasource override. A generated client may contain an embedded test datasource, so its implicit default is not proof that the operator-selected remote database is used. The script performs bounded ORM reads only and never repairs, requeues or submits content. Initialization and query failures print safe Prisma error categories, including `errorCode` on initialization errors, without printing connection URLs, credentials or raw queries. Local TCP reachability and a client initialization failure can therefore describe different targets until this explicit override is applied. Verification: the repaired CLI completed a scoped read against the explicitly verified remote `aisee_postiz_dev` database. The focused diagnostic suite passed 36 tests; the full permitted backend suite passed 5483 tests with 0 failures and 15 existing skips. Frozen `apps/extension/**` and the two documented database-dependent test files remain excluded. The diagnostic script and tests passed their isolated TypeScript check. No business records were changed.

The extension's [Chrome verification record](../../aisee-dev-workspace/reviews/native-browser-verification-2026-11-12.md)
distinguishes a verified new LinkedIn Post from DOM-only checks and Medium's CDN
403 failure. Medium now waits for its empty article editor before requesting
backend preparation or consuming local permission; an absent editor settles via
the existing PREPARED/NOT_SUBMITTED stop-proof path. No backend source, endpoint,
quota or journal state contract changes are required for that readiness fix.
Historical UNKNOWN records remain subject to their existing recovery rules.


## Historical missing-receipt Engage writer

The existing privileged Post quarantine resource and local maintenance service
can retire one captured, claimed, nonrecurring Engage root with no related
receipts and a matching saved reply/project/platform. Their request contract is
unchanged: revision, original-executor stop, no pending submit and actual evidence
are required. The ordinary reply absence-recovery endpoint is not broadened.
Review includes credential-free Post fingerprints so a prepared plan cannot
silently adopt changed content or a changed private claim.

The operation preserves old evidence and marks the old Post soft-deleted
DRAFT/LEGACY_QUARANTINED; it does not mark it unsent, grant replay or modify quota.
Only its captured ownership is removed. Live legacy write predicates fence late
publication, failure, target and enrichment callbacks and draft edits; failed
publication updates stop before opportunity/billing side effects. Manual URL
backfill remains available for a live PUBLISHED ACCOUNT_BOUND reply whose same
organization/project/root REPLY intent is SUCCEEDED, has confirmed segments and
has no active execution. That metadata-only operation updates releaseURL without
changing platform ID, account/author, settings, state, intent, quota or permissions;
it cannot confirm, revive or resend content. Both modes retain old-content fencing
and normal new-content account/pacing/permit rules.
Backend deployment/restart must precede applying recovery; no migration is needed.
See `organization-sending-modes.md` for the scoped prepare/apply CLI.

## Account-only Post Now before sending authorization (2026-11-12)

An explicit website account choice is expected on a saved queued Post. The
previous zero-execution-only rule is replaced by evidence-based preauthorization
revocation. No two-minute timeout proves that content was not submitted.
`allowedActions.selectAccount` permits a safe account change; ordinary
`reschedule` remains false for RESERVED work. A RESERVED record exposes account
mutation only after selecting a different single account. Content/settings
changes and date-only edits retain their existing guards.

The existing `POST /posts/schedule` item accepts `type: "now"`, original `id`,
`expectedRouteRevision`, `expectedContentRevision`, selected `integrationId` and
stable `requestId`. The shared summary/mutation predicate requires the same
EXTENSION POST chain and matching revisions, no publication/claim markers or
confirmed/UNKNOWN/authorized/exposed segment. No-execution queues remain valid.
A RESERVED/EXPIRED extension preparation is revocable only if its original claim
persisted `authorizationMode: "NATIVE_FLOW_V1"`, never started, and retains its
complete matching PENDING segment set with no permit, authorization timestamp,
confirmation or result/exposure marker. Earlier safely canceled account-change
attempts remain auditable and do not prevent another preauthorization edit.
Other execution history retains its immutable account/recovery rules.

The serializable transaction rechecks membership, mode, active project, complete
chain/content, legacy protection and zero quota reservations for revoked work.
It validates the new account through the existing binding resolver, marks old
executions CANCELLED and pending segments NOT_SUBMITTED with an audited
`account_change_before_native` marker, clears only matching account occupancy,
and advances fencing plus route/intent revisions. Old account/target/payload,
lease authentication, preflight evidence, pacing clocks and quota history remain.
The same Post chain/SendIntent becomes QUEUED with the new target. There is no
new Post, intent, platform submission, quota refund or pacing reset. Mutation
receipts preserve prior routes and revoked IDs; lost-response replay does not
repeat the edit.

Targeted `/extension/send-attempts/claim` and both existing due adapters accept
optional claim `authorizationMode: "NATIVE_FLOW_V1"`. The execution stores that
contract at claim time. The standalone extension adds it only to newly persisted
pending requests; old durable requests retain their exact body/fingerprint.
Opted-in starts must use the same native mode and cannot call the old
preauthorization draft-exposure endpoint. Revoked claims cannot renew, preflight,
start or replay a claim into usable authority. Historical status/receipt access
remains authenticated by the original lease. Stale stop cannot fail the new
route. Late positive/UNKNOWN evidence is retained against the original actor
and quarantines the original business content/new owner for reconciliation.

The accepted schedule item echoes `integrationId` and `routeRevision`; the website
requires that acknowledgment before waking the extension or closing the editor.
Deploy all backend instances before updating the extension and website. Old
clients/old durable claims omit the contract and remain immutable after claim;
existing records are never retroactively opted in. No schema migration or
historical reset is required. CONTROLLED account verification, pacing, quota,
permits and journal rules remain; AUTONOMOUS current-browser identity, Reply
account immutability and mode handover semantics are unchanged. Tests do not
prove live publication.


### Reviewed preauthorization stop recovery (2026-11-12)

A native opted-in preparation can become FAILED_FINAL with Post ERROR after an
authenticated structured stop receipt before any authorization. The shared
summary/mutation predicate allows account selection only with complete matching
payload/segments, no execution start or permit/authorization/exposure/confirmation,
and validated no-pending-submit/no-permit stop evidence. The same proven stop
history remains eligible after explicit retry returns the intent to QUEUED or
creates a new native RESERVED preparation; every historical attempt is rechecked.
Generic failure, old
clients, ever-authorized history and UNKNOWN remain immutable. The transaction
preserves the original NOT_SUBMITTED stop result, cancels the old execution,
fences it, and restores the same chain/intent to QUEUED with the new account.
Pending continuation segments receive the ordinary account-change cancellation
marker; prior proof is never overwritten. Pacing, occupancy ownership and quota
checks remain unchanged. No new business record or automatic unknown replay.

Extension receipt recovery authenticates the old execution first. A settled
no-permit PREPARED journal may be acknowledged locally against authoritative
NOT_SUBMITTED/terminal-no-permit state. Manual actions skip only conclusively
obsolete canceled/expired manifests without unresolved local submission evidence.
After exact replay returns REPLAYED_EXECUTION_UNAVAILABLE for CANCELLED/EXPIRED,
an explicit action can persist at most one fresh claim for the current route;
other failure/UNKNOWN/authorization states do not grant replay. Website requires
the exact account/revision acknowledgment and distinguishes account selection
from frozen content/draft saving. Deploy backend before extension and website;
no schema migration or historical opt-in is introduced.


## Full original Post editing before sending authority (2026-11-13)

This replaces the earlier account-only editor restriction. Existing `POST /posts`
accepts the complete normal editor payload (body, media, settings, thread and
root tags/schedule/account), retaining the original root/group and SendIntent.
An existing coordinated Post requires one original root, a stable top-level
`requestId`, and per-Post `expectedRouteRevision` and `expectedContentRevision`.
Both expected revisions accept nonnegative integers, including zero: the stored
Post content revision starts at zero, and enqueue copies the saved Post revision
into its SendIntent. The full editor, scheduling and optional versioned saved
Reply inputs must retain that exact value; clients must not clamp it to one or
omit it to bypass conflicts. The transaction still compares current revisions,
checks send evidence and advances versions only on an accepted edit. This input
validation correction requires a backend deployment only, without a schema change.

`allowedActions.edit` is the explicit full-editor permission; `selectAccount`
remains for older account-only consumers. Unclaimed API originals are editable;
any API execution remains immutable. Existing recurring controlled admission
restrictions remain; safe Reply editing follows the versioned preauthorization policy below.

The serializable coordinator transaction uses the shared evidence predicate and
shared preparation revocation helper, then invokes the existing repository editor
mapping in the same transaction. Native opted-in preparations may be revoked only
with complete never-authorized/no-exposure evidence, including validated no-permit
stop history after retry. Old clients, UNKNOWN, authorization or confirmed history
remain blocked. Removed children are soft-deleted, preserving execution references.
Audited revoked old payload/segment hashes remain self-consistent; they need not
match subsequently edited current content. Unrevoked payloads must still match the
current full chain before revocation. Original lease/receipt evidence, quota and
account/platform pacing are preserved; late contradictory receipts quarantine the
original intent/current owner rather than silently replaying content.

Each accepted full-editor submission advances both contentRevision and
routeRevision by one; exact request replay returns its durable transaction
acknowledgement without another edit. The response includes original `postId`,
`integration`, `state`, `publishMethod` and a transaction-snapshot `sending` summary
with the same intent/root and accepted revisions. New claims hash the edited
current payload; old execution payloads are never rewritten.

`type:draft` retains the same Post as DRAFT and intent as existing CANCELLED with
an audited `context.editableDraft:true`. Public status is DRAFT and edit remains
available. It cannot dispatch or block active controlled drain. Only another
explicit editor submission can resume the same intent as QUEUED; no new status,
schema migration, business row replacement or automatic retry is introduced.
Deploy backend support before the website full-editor client. No test is proof
of browser rendering or live platform publication.

AUTONOMOUS full editor submissions with stable request ID and both expected
revisions use the existing repository mapper in a mode-locked transaction. Only
complete live unclaimed legacy chains are editable; captured/claimed/result
evidence remains blocked. Thread removal soft-deletes old rows and preserves
independent roots. Old client scheduling requests keep their previous contract.
Controlled API originals may be saved as drafts without changing method; an
unsupported API dispatch is rejected before mutation unless an explicit valid
extension choice is supplied. Full editor saves never silently change methods.

Editor idempotency hashes the original request before short-link transformation;
receipt replay returns the accepted snapshot without generating new links or
advancing revisions again. Changed request bodies cannot reuse the same ID.


### Unified Post discovery cursor and Post Now priority (2026-11-13)

Post Now is a priority change on the original Post, not another action or queue.
The existing dispatch.mode=now/requestedAt marker expresses that choice. Backend
claim discovery persists only one POST cursor per node and the existing separate
REPLY cursor; no POST_NOW cursor action, schema change or database migration is
required. SendIntent and SendExecution actions also remain POST/REPLY.

An authenticated POST poll first tries up to 100 marked immediate-work
candidates from one snapshot; the snapshot query itself has no row-count limit.
This priority prepass has no durable cursor and does not advance or rewind
the POST cursor after a grant. If it cannot grant work, the normal POST keyset
scan continues over all eligible due Posts, including marked ones. Its durable
progress therefore reaches tasks beyond a blocked priority prefix across bounded
polls. Priority and ordinary scans have independent finite budgets. This gives
immediate work bounded priority while preserving eventual discovery beyond
blocked prefixes. All candidates still pass current mode/project/actor,
account occupancy, pacing, quota and permit decisions; a priority flag bypasses
none of them. Original mutation receipts remain authoritative for exact replay.
Direct root claims and Reply retain their existing semantics.

An earlier backend version attempted to store POST_NOW in SendClaimCursor.action,
which violates the existing POST/REPLY CHECK (PostgreSQL 23514), even on an empty
POST poll. This correction removes that write; retain the original database
constraint. The proposed constraint-widening migration is withdrawn. Deploy the
corrected backend and let existing pending claim requests recover normally. No
cursor/history/business-record reset, SQL application, db push or schema migration
is needed. If an earlier expanded database already contains POST_NOW rows, the
corrected code ignores them and never deletes or uses them automatically.

## Original Post and Reply recovery corrections (2026-11-13)

An exact retry of first CONTROLLED enqueue from an existing Post draft checks its
original `send-create` receipt before classifying the request as a later full edit.
It retains the original root/thread group and intent; changed payloads cannot reuse
the request ID. Full-editor acknowledgements retain their separate edit receipts.
An edited unbound OPTIONAL queued Post keeps the existing `CURRENT_SESSION` and
`AWAITING_CURRENT_ACTOR` admission semantics; a saved draft remains non-dispatchable.

CONTROLLED saved Reply editing now uses the existing `PATCH /engage/sent/:id`.
It accepts existing content/generation-input/date fields plus `requestId`,
`expectedRouteRevision`, `expectedContentRevision`, and optional `integrationId`.
The stable request and both expected revisions are required for an existing intent.
Omitting account selection retains the original account and selection provenance;
`null` requests inheritance/default resolution. An unresolved OPTIONAL account uses
`CURRENT_SESSION` and `AWAITING_CURRENT_ACTOR` until a configured default matches a verified claimant or the user explicitly chooses an account.
Omitting `scheduledAt` retains the schedule; a future ISO value schedules, and
`scheduledAt:null` requests server-now only on this versioned controlled edit.
Legacy null-date requests remain invalid. Exact acknowledged future-date retries
still return their receipt after that scheduled time passes.

Reply `allowedActions.edit` and `selectAccount` use the same complete native
preauthorization evidence as Post. The transaction preserves the original
sentReplyId, root, intent, opportunity and external reply target; it revokes safe
preparations through the existing cancellation marker, advances both revisions,
and stores a durable `{id,postId,post,sending}` acknowledgement. Old clients,
authorization/exposure, UNKNOWN, confirmation, incomplete history and existing quota
reservations remain protected. Existing origin, policy, quota and pacing are not
reset. Changed accounts still require fresh actual browser identity verification.
The accepted Reply is already queued; clients wake the existing bridge after
checking the acknowledgement rather than creating another content record.

Legacy AUTONOMOUS queued Reply edits now recheck claim, admission, captured,
quarantined and deleted evidence under the same mode lock as browser admission.
Content, generation inputs and date commit together; rejected edits do not partially
reschedule a protected reply. The existing original-schedule lockout remains.
Safe API/bound legacy schedule changes restart the existing Temporal workflow;
explicit extension work retains browser routing. Legacy browser discovery and its
atomic claim both require due time and a null/EXTENSION method, preserving old
null-method automatic replies while excluding manually scheduled API work.

Both existing due responses retain safe optional `reason`, `executionId` and
`status` from controlled claims alongside `due`, pacing and protocol. They expose
no lease credentials or raw evidence. Empty discovery, temporary waiting and
uncertain publication remain distinct; expired occupancy never proves non-submission
and never automatically replays UNKNOWN or confirmed content.

Deploy the backend before clients use versioned Reply edits or null-date immediate
submission. No schema migration, new status, endpoint, queue or cursor is required.
Older saved-Reply enqueue requests retain their original idempotent contract.
Tests verify coordination and request handling, not live platform publication.


## Quota-aware controlled claim (2026-11-13)

Controlled POST and REPLY discovery now checks the next root write's applicable
quota before creating a new execution. The existing candidate transaction resolves
the current operation policy and reads its existing quota buckets, or the same
historical baseline used by reservation when no bucket exists. The precheck creates
no bucket or reservation, does not consume quota, and does not bind an exhausted
OPTIONAL original to the candidate browser account. The verified candidate's canonical
account is used for this read before first-claim binding.

Exhausted candidates retain their original business and preparation state and are
skipped while discovery continues for other eligible accounts. Existing claim/due
responses carry `reason: SEND_QUOTA_EXHAUSTED` through their current reason field;
no new response field or endpoint is required. A later normal poll uses a new request
ID and rechecks the current policy/window/ledger. Replaying an already accepted empty
claim keeps its original empty result; replaying a live old claim remains credential
recovery and does not authorize a platform write. Existing requested activity/history
may remain visible in the extension; this change prevents new execution admission.

This preserves the existing budget dimensions and scopes. Automation's project
reply allowance remains enforced only where the existing policy requires it; manual
operations retain their existing exceptions and account safety limits. Post is not
charged against a Reply-only allowance. UNKNOWN/HELD usage remains counted, and
expiry does not release it. No quota setting, daily limit or timezone is reinterpreted.

Thread continuation segments retain their existing per-segment authorization
and quota checks; claim does not reserve capacity for an entire thread.

Availability is not a reservation: another sender or a policy change can consume
the remaining capacity after claim. Final `/start` still performs the original
atomic quota reservation and rejects an exhausted allowance before granting a permit.
AUTONOMOUS legacy discovery retains its existing project/transport gates and current
browser account behavior. Deploy the backend to enable this earlier CONTROLLED gate;
no client upgrade, schema migration, new status, cursor or queue is required.


## Existing-API cached account preflight (2026-11-13)

`GET /extension/send-protocol` adds the optional capability `cachedActorPreflight: true`. The standalone extension uses the existing `POST /integrations/extension-session` observation fields (`SESSION_BOUND_ACTOR`, `sessionBinding`, actor identity, fresh `probeId`, `preflightChallenge`, and observed time). No endpoint, website contract or database column is added.

Before updating the session, the backend validates cached continuity against the previous verified session: exact integration, namespace, actor, scope binding and company controller/context. This is required again when confirming the challenge. The challenge-bound report advances `probeId` but preserves the original live verification timestamp and `lastVerifiedIdentity`. Start still requires the exact session/segment probe, revisions, frozen target, node credential, policy, fencing and timing. Cached continuity cannot register/recover an account or bypass expired live proof. LIVE observations remain supported for account-management refresh and older clients.

The extension alone owns cache refresh, switch invalidation and native company selection. CONTROLLED send preparation consumes that cache; personal composer/avatar/profile-link identification is removed. AUTONOMOUS does not validate social identity and uses CURRENT_SESSION; original Aisee owner checks, admission, journal, pacing and uncertain-content safeguards remain. Publication-returned identity may be recorded as an outcome without introducing a pre-send probe.

Deploy the backend first; new clients stop before native work if the capability is absent. No migration or website update is required. Live platform acceptance is separate from code verification.


## Account continuity correction (2026-11-16)

Seven-platform verified accounts no longer expire on the backend after five
minutes. Historical `verificationExpiresAt` values are ignored and the compatible
field returns null. Logout, actor/session changes and revocation still invalidate
account evidence; sending permits, quotas and uncertain-result protection remain.
Cookie checks/heartbeats use five-minute pacing and node-online tolerance is
fifteen minutes. Ordinary maintenance remains passive unless renewal, recovery,
account changes or an explicit check require live verification. CONTROLLED sends
reuse unchanged acknowledged session bindings; AUTONOMOUS keeps the current
browser account. Legacy STALE display text means verification is needed, not
platform cookie expiry. Deploy the backend before the extension; no migration,
new business state or API is needed. See the [complete contract](../../aisee-browser-extension/docs/account-bound-send-protocol.md#browser-login-continuity-without-a-verification-ttl-2026-11-16).


Review clarification: raw `GET /extension/nodes` session rows also return
`verificationExpiresAt: null`, matching sending-context/account projections for
historical records. Node connection labels are advisory, not claim/start gates;
backend account-evidence, authorization and idempotency checks remain mandatory.

### Expired uncertainty does not reserve queue capacity (2026-11-16)

Quota availability/reservation settles eligible expired UNKNOWN holds as RELEASED
using the existing writer-expiry proof, without changing business records,
SendIntent, execution or segment outcomes. `/status` and `allowedActions` still
require original-content reconciliation; no retry eligibility changes. Account
occupancy, pacing and concurrent authorization remain enforced. Confirmation
settles previously returned capacity as actual usage exactly once, including
across mode-revision buckets. See `organization-sending-modes.md` for the updated
quota policy and deployment order. No request/response fields or schema change.

### Medium/Quora empty preparation before native authorization (2026-11-17)

The extension now prepares Quora Post/Reply composers and checks Medium Reply
restored drafts before requesting the existing segment preflight/start. Failed
empty preparation retains PREPARED and uses the original stop-confirmation API;
post-dispatch uncertainty still reports UNKNOWN. No endpoint, request/response
field, authorization policy or allowedActions changes. Existing Medium response
matches stop before sending and require the current saved-reply verification
path; they are not reported as a successful new execution. Rebuild/reload the
extension; no backend migration or historical auto-retry is needed.

## Confirmed-success-only daily quota (2026-11-17)

The confirmed-success-only policy in postiz-app's `organization-sending-modes.md`
supersedes the earlier HELD/expiry-based quota admission notes above. Only
`confirmedUnits + requestedUnits` is checked against the daily limit; held/failed/
UNKNOWN attempts do not consume successful quota. Existing account occupancy,
pacing and content replay protection remain separate. Late successes are counted
once, including released historical reservations. No API, client capability or
schema changes; deploy the backend. Already-dispatched/late outcomes are recorded
truthfully and can exceed the limit before subsequent authorizations stop.


## Signal Feed saved draft reads (2026-11-17)

`GET /engage/opportunities` adds optional `draftReplyId` for the latest non-removed
saved DRAFT working copy in the same organization/project. Existing `sentReplyId`
and `replyLink` continue to identify the latest non-draft reply independently, even
when a newer working copy exists. The draft marker grants no editing or sending
authority and does not change opportunity status or counts. Removed/deleted
working copies are excluded from draft recovery only; non-draft publication IDs
and links retain their previous selection semantics, including platform removal.

The existing `GET /engage/opportunities/:id` route now combines its original flat
card read with the existing detail reader, returning the saved working copy for NEW
opportunities as `sentReply`, including its original Post content and inputData;
no draft yields null. SCHEDULED/REPLIED detail selects the latest non-draft reply,
so another working copy cannot replace queued/published content. Other states
retain the original empty editor response. The authenticated user is forwarded
from the controller and the existing attachSentReplySending helper supplies
`sending` and `post.sending`, including authoritative allowedActions. Detail
selects executionProtocol/sendIntentId so historical controlled work retains its
summary after mode handover; failed summary reads fail the request rather than
falling back to an editable draft.
The frontend must load detail before opening the editor and check save-draft
acknowledgements. Existing save-draft remains DRAFT-only, uses the original scoped
working copy, and never grants a lease, permit, claim or send intent. No schema
migration is required; older frontends ignore the additive list field.

### Existing Reply drafts beside another claimed reply

An opportunity can have multiple EngageSentReply/Post records. Its SCHEDULED
status is a reply-claim marker, not an assertion that every linked Post is QUEUE
or that a timer remains active. A terminal failed coordinated attempt retains its
claim/audit context; a separate pre-existing human DRAFT can still be present.
Do not reset the opportunity or cancel/retry the sibling just to edit that draft.

The existing `GET /engage/sent/:id` is the exact-record editor read. Opportunity
detail can legitimately select another reply and must not supply the clicked
draft's content, strategy, mentions or sending permissions. The existing
`PATCH /engage/sent/:id` accepts content/settings edits to an original unclaimed
legacy DRAFT as well as its existing QUEUE editing behavior. It uses the same
mode lock and conditional Post update; DRAFT remains DRAFT, and the opportunity,
sibling records, intents and executions are unchanged. DRAFT scheduling through
this route is rejected; normal enqueue/claim is still required for publication.
Deleted/removed, claimed/admitted, quarantined and intent-owned originals retain
their protections; coordinated originals still use the versioned coordinator
editor. Generation/new-draft `save-draft` keeps its existing actionable-status
gate, including rejecting SCHEDULED. No new endpoint, field or migration.

### Latest saved working copy and nullable legacy origins (2026-11-17)

Human legacy DRAFT lookup accepts both NULL sendOrigin and non-AUTOMATION origins.
SQL nullable NOT alone excluded the NULL origin written by ordinary draft creation,
so each opportunity-level save could insert another Post/Reply. The explicit NULL
branch now shares the existing legacy/protected protocol predicates and the same
Serializable lookup/write transaction with bounded conflict retry. Coordinated
automatic drafts retain their separate ACCOUNT_BOUND_V1/AUTOMATION scope; QUEUE,
claim, quota, confirmation and UNKNOWN semantics are unchanged.

Existing human copies are selected by server-owned inputData._draftSavedAt, then
createdAt and ID, through the same latestDraft selector. Missing/invalid legacy
save provenance falls back to createdAt, never either general updatedAt clock.
NEW opportunity detail and human draft upsert use this ordering; Feed
draftReplyId selects the most recently saved copy while non-draft publication IDs
and links retain their original creation-order contract. Existing explicit-ID
draft PATCH updates the selected original, without generation or another row.
Regeneration remains version history, not implicit sending authority. Historical
duplicate records are neither deleted nor repurposed. No schema change is needed.
Deploy the backend for nullable upsert and latest-save ordering; the website can
use the already-deployed exact-ID DRAFT PATCH independently.

Context-review correction: Post.updatedAt and Reply.updatedAt are general metadata
clocks and cannot identify the last content save. Failure annotations and author
enrichment must not promote old content. Only human DRAFT upsert/create and safe
exact-ID human DRAFT PATCH write _draftSavedAt inside the same transaction as the
content. Partial PATCH preserves omitted saved settings. This is an optional,
server-owned key in the existing inputData JSON, not a request DTO field, state,
column or migration. Existing clients ignore it and continue sending ordinary
content/strategy/brandStrength/mentions. All human read selectors use one complete
save/creation/ID comparison, including timestamp ties. Automatic QUEUE and
coordinated automatic DRAFT producers retain their original findFirst lookup,
payload and mode/claim semantics; they neither sort by the human save marker nor
write it. Legacy automatic DRAFT input is also not restamped as a human save.

The existing general timestamps, per-record revisions and best-effort per-
opportunity generationHistory cannot supply atomic per-original content-save
provenance; the narrowly scoped JSON key avoids changing their existing meanings.
Unmarked historical duplicates are preserved, with no guessed rewrite or cleanup.
Deploy all manual-draft read/write API instances together for the new save clock;
there is no DDL or migration command. Deployment is performed only by the user.

## Segment preflight serialization conflicts (2026-11-17)

Normal mode guards now use compatible `FOR SHARE` Settings row locks instead
of no-op updates. Organization configuration mutations take system SHARE then
organization UPDATE locks; the system capability writer takes system UPDATE.
Normal CONTROLLED authorization reads only locked mode/transition metadata,
not organization-wide blocker statistics. Full status projections and historical
handover checks retain their existing readers. Repeated unchanged maintenance
markers no longer update the organization Settings row. PostgreSQL raw-query
40001/40P01 conflicts are normalized into the existing P2034 retry path.

Segment preflight now opts into the existing `sendTransaction` exponential
backoff with jitter for residual Prisma P2034 conflicts.
The same database transaction is retried at most four times in total, with fresh
mode, node, lease, execution and segment checks on each attempt. A successful
retry only issues the existing identity challenge; it does not grant a submit
permit or perform a platform write. Persistent conflicts still fail closed.

This applies to the shared CONTROLLED Post/Reply preflight endpoint on every
supported platform, including retained controlled work during mode handover.
AUTONOMOUS execution, request/response fields, allowedActions, pacing, quota,
outcome settlement and original-content retry eligibility are unchanged. Deploy
every backend/orchestrator process using these guards; no client update,
migration or historical resend is required. Old processes still perform no-op
writes, so a mixed rollout retains the old contention source until they stop.

### Policy and draft writers use the same coordination boundary

Account-preselection policy readers now share the existing Settings row rather
than rewriting its original JSON/timestamp. Policy saves acquire exclusive write
intent before checking expectedRevision. Absent-policy REQUIRED defaults and the
lastRequiredRevision barrier are preserved. Bind/edit callers still perform their
existing account, version, ownership and pacing checks.

Plan materialization and Post/Reply content operations read a locked narrow mode
context via `lockModeIn`, avoiding dashboard blocker aggregates for configured
CONTROLLED organizations. System disable still yields PAUSED. Autonomous and
historical eligibility fall back to complete state checks; configuration writers
and administrative status APIs retain their full projections. Existing API fields,
allowedActions, quotas and unknown/confirmed-content replay rules do not change.
No frontend/extension update or migration is required; update backend/orchestrator.

The internal `lockModeIn` return contract is explicitly `SendModeContext`, limited
to mode/revision fields and common transition metadata. It does not expose the
dashboard's blocker/reallocation/count projection; persisted reallocation data
is still validated. This is a TypeScript contract clarification, not an HTTP
response change. Disposable PostgreSQL tests now also verify same-receipt browser
settlement versus administrator recovery in both commit orders, starting from
AUTHORIZED and UNKNOWN: a real serialization conflict retries against current
evidence and cannot overwrite the winning terminal decision or duplicate its
recovery receipt. Existing ownership, quota provenance and replay rules remain.

### Original reply receipt evidence

The authenticated extension execution status exposes the segment's existing
`authorizedAt` so readback can exclude comments known to predate authorization.
`submitBefore` limits the original click, and does not limit subsequent
recovery. Unique exact matches can confirm without a timestamp. The controlled
owner retry API continues to distinguish active work, duplicate-risk review,
confirmed publication and accepted requeue. Platform reading does not change
admission.

The original node registrant can confirm a saved Controlled reply receipt through `POST /sending/executions/:id/replies/:sentReplyId/verify` as an active organization member. This applies to every platform in `CONTROLLED_REPLY_PLATFORMS`. Use the execution revision from `GET /engage/sent/:id/status`. Send `expectedResolutionRevision`, `eventId`, `status: confirmed`, `platformId` (the saved comment ID), `verifiedAccountId`, frozen `text`, original `targetUrl`, `evidence` and the platform's comment `url` where applicable. The browser must recheck the signed-in account, target, exact complete comment and unique ID after the user's explicit confirmation. The transaction checks the original node user, project, account, post, content and route revisions, execution fence, expired permit and matching UNKNOWN evidence. A missing or conflicting ID, mismatched link or negative review is rejected. Douyin, Toutiao and Xiaohongshu accept an optional comment locator with the verified ID. Reddit accepts a native comment ID with an optional permalink. The other platforms require their own canonical link. An accepted response contains `status: confirmed`, `platformId` and any verified link. Repeating the same event returns the same result without a second settlement. The existing outcome transaction preserves the original evidence, settles the original quota, marks the reply PUBLISHED and the execution SUCCEEDED.

X and LinkedIn require the exact saved comment URL. X uses the stable account ID and accepts a renamed or missing historical display handle. LinkedIn shortlinks require the frozen `p-<code>` parent and a canonical permalink whose activity matches the comment URN. The browser resolves the shortlink before reporting the evidence. Reddit accepts bare post IDs and `t3_` post IDs, with `t1_` reserved for comment parents.

Legacy Medium review requests without `verifiedAccountId` can settle only attempts without saved publication evidence. Once evidence exists, confirmation requires the original sender and the saved receipt. Dev.to retains its existing absence review. Automatic receipt reporting still uses the original node outcome endpoint. The extension offers **Mark manually published** after a unique historical match on X, Reddit, LinkedIn, Medium, Quora, Hacker News, Dev.to, Toutiao, YouTube, Douyin and Xiaohongshu. YouTube also accepts explicit confirmation of a verified comment link. TikTok still needs its native comment receipt. Deploy the backend first. Older extensions retain their existing recovery behavior. No migration is needed.

Douyin, Toutiao and Xiaohongshu use an extension locator ending in `#comment-<commentId>`. Accept only the original Douyin video or note, canonical Toutiao micro-post or verified signed detail for the same Xiaohongshu note. A bare parent or mismatched comment cannot confirm a reply. Controlled outcomes and explicit verification use the frozen target. Autonomous browser writes check the saved opportunity and require the same confirmed receipt, URL and browser write on publish-reply. Link-only manual callbacks remain unavailable for these locators. ID-only clients remain supported. Deploy the backend before the extension. No schema, quota, retry, scheduling or membership changes are required.

Autonomous reply adapters in the extension identify the comment's own ID and
optional permalink. They report `commentId` on the confirmed browser-write
outcome. The publish-reply callback references that outcome with
`browserWriteId`. The backend verifies the original saved Post, organization,
user, platform and optional link, then copies the verified ID into `releaseId`
and uses the existing Engage publish and billing workflow. Legacy outcomes
can confirm publication. Their `platformPostId` may point to the parent item,
so only an explicitly recorded comment ID is used as a reply ID. The existing
X URL-derived ID and link-only callbacks still work. Deploy the backend before
the extension.

A URL-less publication requires a confirmed browser write for the same reply,
organization, user and platform, even when the extension could not read a
comment ID. Older callbacks without a write ID can use their scoped confirmed
ledger entry. The extension can resubmit a confirmed receipt through
**Check status** after a callback failure. Manual links still use the existing
published-reply metadata endpoint. A concurrent receipt replay preserves a link
saved by another request.

### Single account due responses and browser authorization

The legacy branches of `POST /posts/publish-due` and `POST /engage/reply-due` omit tasks awaiting account reselection, including previously handed-over rows. The guarded claim only accepts a null `releaseId`. An outstanding claim stays attached to the original task after its time window; the Post backlog includes unresolved due claims in `leased`. Existing settlement and reviewed recovery own release of the exact claim. A due response is separate from the one-shot browser-write authorization used by current clients. Concurrent authorizations are checked against the original saved Post, including when a Reply supplies its sent-reply ID. Response shapes and database schema are unchanged.

## Browser publication receipts

An authenticated original browser can settle a single-segment Publish or
Reply with a verified HTTPS permalink when the platform exposed no native
ID. The outcome still requires either the opaque platform ID or that link.
Native IDs and URLs are independent strings, each up to 2,048 characters.
API attempts and multi-segment threads continue to require a native ID.
The result URL becomes `releaseURL`; `releaseId` stays null for a URL-only
receipt. An authenticated follow-up receipt for the same publication can
add the missing field to both the saved Post and the segment without
rewriting its original event or settling quota again. Outcome event
deduplication, original ownership, and retry eligibility apply as before. Legacy URL-as-ID events remain readable and accepted. Deploy this
backend before the extension that emits URL-only receipts. No migration is
required.

### Attended recovery of an unbound legacy failed Post

`GET /posts/:id` and group detail expose `legacyRetryRevision` and
`allowedActions.retry.reason = LEGACY_POST_RETRY_REVIEW_REQUIRED` for eligible
unbound legacy calendar extension failures while controlled sending is active.
The revision binds the reviewed original content, error, and claim snapshot.
Post Now uses the existing `projectId` query scope and opt-in `readOnly=true`
to load that detail without persisting media normalization. Ordinary detail
requests retain their existing normalization behavior.
`POST /posts/:id/retry` accepts `type: "now"` and an optional `legacyReview` with
`requestId`, `expectedRecoveryRevision`, `integrationId`, `reviewedNotSent: true`,
and `draftsClosed: true`. The user reviews the original platform attempt and
confirms the account for the new send. Stored error text or a cleared claim
alone cannot establish non-submission.

Recovery is scoped to an active project and organization member, one legacy
calendar root with no thread, recurrence, integration, intent or publication
evidence, and no protected legacy writer or unresolved autonomous receipt.
A recent browser claim remains protected through the existing lease window even
if an old failure callback already cleared its release ID.
The coordinator rechecks eligibility, resolves the account and queues the same
Post via ordinary controlled admission. One existing SendMutationReceipt
retains the failure, historical claim, review, account and request identity.
Accepted recovery returns `accepted: true` with the same Post and SendIntent
IDs and its current state. A replay can therefore acknowledge a retry that has
already moved beyond QUEUE.
Normal claims, platform pacing, quotas, author verification and callback fencing
apply. The ordinary retry request is compatible with existing clients. There is
no schema change, backfill or automatic historical replay. The website reads the
original Post detail for send decisions. Calendar and table list contracts are
unchanged. Full content edits still use `POST /posts`; scheduling an existing
eligible Post uses `POST /posts/schedule`.

### Website Post Now after an unconfirmed controlled attempt

The website loads `GET /posts/:id?projectId=…&readOnly=true` on an explicit
Post Now click. For an unconfirmed original it posts the exact execution's
resolution revision to the owner retry route above with `type: "now"`.
The existing transaction checks known publication, live permits, ownership
and newer writers before accepting. The change is backward compatible for
existing clients. Deploy this backend contract before the updated website.
The matching-browser wake uses the existing message. No database migration is needed.


### Current-account Post Now on an original Post

`POST /posts` with `type: "now"` can apply the editor payload and send the same
original using the current project's selected account. `POST /posts/schedule`
with `type: "now"` and `integrationId` applies the same account decision to the
saved content. Both commit the new binding and priority on the original Post
and SendIntent, using the submitting member's current send policy. An explicit
Post Now permits a new account for a terminal failed original without requiring
the old preparation to qualify for ordinary account editing. An unconfirmed
original uses the existing stopped-attempt checks for the old execution,
including authorization expiry and confirmed history. Live or confirmed work
cannot enter that recovery. Existing execution and outcome evidence stays in
place. Account selection, current permissions, pacing, quotas, and activation
remain in force. No new Post, API route or database migration is needed.

## Controlled X thread continuation after pacing

For a retained `NATIVE_FLOW_V1` X Post execution in `SENDING`, the next
untouched segment gets 30 minutes of permitted preparation time. The clock
begins at the later of the persisted account cooldown and the current platform
floor, and consumes time while the write window is open. The server requires
the original account occupancy, a
contiguous confirmed prefix with native X IDs, and a pending suffix with no
authorization, permit or outcome. Expiry and fresh authorization use the same
deadline. Preflight, actor and content revisions, current pacing, quota and
one-shot permit checks apply to each subsequent write. Expiring a live permit
still preserves possible submission as UNKNOWN.

The existing post summary reports a retained partial send as `SENDING` during
this wait, with an `ACCOUNT_WRITE_INTERVAL` or `PLATFORM_WRITE_WINDOW_CLOSED`
reason and `timing.nextSendNotBefore`. The execution status carries the same
eligibility bound in `nextWriteNotBefore`, including deferral to a later
opening when the current window is too short. An explicit timing denial from
segment start grants no permit and leaves the segment pending. After a local
journal failure, the original authenticated state can retire only a matching
unpermitted preparation before a fresh one-shot start. Retry remains
blocked once any segment is confirmed. Historical reconciliations keep their
original evidence and require explicit review by the original sender to reopen an
eligible untouched suffix.
Deploy the backend first. Older clients retain their original restart
behavior. No schema migration or API field is required.

### Original sender resume of an untouched X thread

An active organization member can preview and resume a reconciled native X Post
using the Aisee account and browser node that owned the original execution at
`GET /extension/send-attempts/:id/resume-thread` and
`POST /extension/send-attempts/:id/resume-thread`. Preview exposes the confirmed
platform IDs and the current resolution revision. Resume requires that revision
as `expectedResolutionRevision` and `reviewedRemainingAbsent: true` after review
on X. Authentication checks the original active node, its registered owner and
the original execution lease.

The transaction rechecks active intent and revisions, the original account
route and verified browser session, an idle rollout-ready account with no legacy
writer, a confirmed prefix, and an untouched suffix with no permit, exposed
draft, quota reservation or outcome. It records the original sender's request and
reuses the original execution and confirmed receipts. The first pending segment
uses a fresh preparation start and must pass ordinary preflight, pacing and quota
checks before the server can authorize it. Status for a resumed execution adds
`resumedXThread: true` so the extension can defer while the original X login is
unavailable. Concurrent or stale requests cannot
reopen a different revision. Deploy the backend before the extension. No
database migration is required.

## Public unconfirmed diagnostics on business status (2026-11-23)

`sendBusinessSummary` adds optional allowlisted `unconfirmedPhase`
(`AUTHORIZING`, `AUTHORIZED`, `SUBMITTING`) and `unconfirmedCode` fields to
`sending.segments[i]` only when `status === 'UNKNOWN'`. Values are parsed from
stored segment evidence against a closed public allowlist, including
`SEND_UPGRADE_REQUIRED` and `SEND_WORKER_RESTARTED`. These diagnostic fields
carry a phase and reason code only. The existing segment `url` field still
carries the reported platform URL, including an unverified candidate under
`UNKNOWN`. The phase alone does not establish a platform click or supersede
an existing specific local reason. The same `allowedActions`, uncertainty,
retry eligibility, pacing, and quota rules apply. The fields are additive
and compatible with older extensions and `aisee-app`. No migration is required.

Toutiao Publish Activity uses the existing segment outcome route for a
verified published match from Toutiao Works Management. A partial listing
keeps the original result uncertain. The client still requires the existing
server retry decision after a complete lookup supports absence.


## Controlled YouTube local-video execution

YouTube POST defaults use the existing project or organization sending-account binding API. The account defaults DTO and read response use the controlled sending platform catalog, and YouTube Reply defaults use the same contracts. This is a backend compatibility fix: deploy the updated backend before the website attempts to save a YouTube default. Existing bindings require no migration.

The website stores a single `local_opfs` media reference in the original Post. The reference contains its installation owner, asset ID and file metadata. The YouTube claim transaction authenticates the node before checking that the public node ID equals the owner in the frozen content. Other nodes leave the Post queued. Post status returns `LOCAL_VIDEO_OWNER_OFFLINE` through the existing timing reason once the Post is due and the owner is offline.

Only Post attachments accept an OPFS reference. Provider settings, including a remote YouTube thumbnail, keep the existing remote media validation. Controlled YouTube enqueue requires explicit visibility and an explicit made-for-kids choice. This applies to saved drafts and content requeued through the edit or retry paths. Incomplete settings return `YOUTUBE_VIDEO_SETTINGS_REQUIRED` before the Post enters the queue. Autonomous draft scheduling checks the stored attachments under the mode lock and returns `LOCAL_VIDEO_CONTROLLED_REQUIRED` for a local video.

The existing `start` and `renew` routes carry both deadlines. For YouTube local video, `start` issues a fixed native deadline of at most two hours, constrained by the quota window, plus `occupancyLeaseExpiresAt` of at most 120 seconds. The optional boolean `localVideoDraftResume` reduces the deadline to at most three minutes under the same quota constraints when true. The backend accepts true only for segment zero of a single-segment native local-video YouTube POST. The extension sends it after reopening the original video ID and verifying that the draft upload is complete. The worker checks both clocks before attaching or clicking the final Studio control. Only the current authorized single segment can renew the account lease. The extension resumes a completed draft without occupancy renewals. Renewal cannot extend the permit or revive an expired lease. A late acknowledged renewal is discarded by the client if its last known lease already expired.

The owner retry preview returns `supportsYouTubeDraftRetry: true` for eligible native local-video attempts. A known original YouTube video requires `type: "youtube-draft"` and `youtubeDraft: { executionId, videoId }` on the existing owner retry POST. The pair identifies the original execution and the canonical watch URL saved in its UNKNOWN receipt. The service validates the pair, content, account, browser installation, loss of write authority and current fencing before the existing retry transaction queues the original intent. A later marked attempt retains this source even after a restart or lost start response. Ordinary retry of a marked attempt that stopped before receiving a permit retains the same source. The public summary uses `YOUTUBE_DRAFT_RETRY_REQUIRED` for an unresolved exact draft. The owner reviews that case in Publish Activity.

The existing intent and execution context carry `youtubeDraft`. POST claims through `/posts/publish-due` and the targeted send-attempts claim route require `youtubeDraftRetry: true` for these marked posts. A successful claim returns the immutable pair. At `start`, a marked attempt must send `localVideoDraftResume: true`, and the backend checks the original authorized receipt against the current segment and account again. Older extensions can still claim initial uploads and unrelated sends. An older backend rejects `type: "youtube-draft"` during request validation, including when a rolling deployment sends the request to a replica that has yet to be updated. Deploy the claim and start guards on every backend replica before enabling scoped recovery, and retain the guards during a rollback while marked work exists. Existing permits keep their original deadlines. No database migration is required.

When upload occupancy expires, normal writer recovery clears only that account slot, applies the original pacing gap from lease expiry and leaves the original content in reconciliation. The browser renews only after observing progress and stops the stalled attempt after 90 seconds without progress. `outcome` accepts an authenticated receipt for the original execution and stable event ID, including a receipt verified later from the exact Studio video ID recorded before Save. The original quota settles once, and a later writer keeps its own account slot. The authorized segment is the draft boundary because Studio can create a private draft at attachment.

Updated servers advertise `youtubePreSaveStop: true` on `GET /extension/send-protocol`. After proving its own native worker and editor are stopped and that final Save was never dispatched, the extension can report `failureCode: "YOUTUBE_PRE_SAVE_STOPPED"` on the existing authenticated segment stop-confirmation route. The existing proof includes the journal digest, permit hash, phase, `noPendingSubmit: true` and `executorStoppedAt`. The attached `youtubeStop` has the current `fencingVersion` and either `kind: "verified_draft"` with the exact `videoId`, or `kind: "upload_not_dispatched"` with no video ID. A missing listing cannot prove an upload was never dispatched. The transaction verifies the original active authenticated node, intent/fence, account, immutable content, attempt phase and any existing draft evidence. The stop timestamp must fall between execution preparation or permit issuance and server acceptance. A matching proof can stop the original segment before a live permit expires and releases only the original account slot and unused quota. Existing permit timestamps remain in the audit record.

In every mode the stop transaction records `NOT_SUBMITTED`, sets the execution and intent to `FAILED_FINAL`, and leaves the Post in ERROR. The segment result stores `retryNotBefore`. The stop response omits the old automatic schedule. Only manual recovery queues the original Post. Verified YouTube draft scope is retained. Replayed stop evidence cannot create work.

If Studio shows a matching saved publication after an exact draft retry is queued, the authenticated original outcome can settle the original execution when every replacement is untouched or proven stopped before Save. The same outcome transaction cancels any unpermitted reservation for this intent and clears only its account slot, preserves stopped attempts and unrelated account writers, and returns the original confirmation through the usual status response. The original quota is corrected if its stop released it. A replacement with unresolved write authority, changed scope or a different video preserves the general conflicting-receipt behavior and audit evidence.

A missing asset before authorization records `LOCAL_MEDIA_MISSING` in the existing structured stop confirmation. The website opens the original Post for replacement through the existing edit-and-retry path. A known or possible Studio draft uses confirmation and review. A move to Autonomous mode returns `LOCAL_VIDEO_QUEUE_REQUIRES_CONTROLLED` while a local-video Post is queued or only reserved. An upload that already has authorization stays in the existing controlled drain and settles through the original execution. This requires no schema migration.

The authenticated browser calls `POST /extension/send-attempts/local-videos/release` with `assetIds`, an array of up to 32 UUIDs. The server checks non-deleted Posts that can still use the file and frozen YouTube executions with active or unresolved segments. Frozen references include all registered user rows for the same installation ID in the organization. It returns `releasedAssetIds` only for assets cleared by that check. When an asset is withheld, the response also includes `blockedAssets[]` with `assetId` and `reason`. `SEND_UNRESOLVED` takes precedence when an active or unresolved execution needs the file. `POST_IN_USE` identifies a live Post reference. The extension uses the same request for automatic cleanup and explicit deletion. Only the local candidate selection changes for explicit deletion. Older clients can ignore the extra field. The corresponding installation and asset IDs are recorded durably in existing `SendMutationReceipt` records. Repeating a request returns the recorded release after a lost response. Publication status, attachment metadata, and execution history retain their original results.

The authenticated `POST /extension/send-attempts/local-videos/release-selected` route accepts the same `assetIds` plus the `postIds` covered by an explicit Publish Activity selection. The release transaction checks all non-deleted Post references, including published Posts. A reference outside the selection, a live Post, or an active or unresolved send protects the file. Shared references are checked again when a previous release receipt already exists. The route uses the same retirement receipts and release response. Older backends leave this route unavailable, so the extension keeps the local files. No migration is required.

The Video Library reads associations from `GET /extension/send-attempts/local-videos/:assetId/posts`. It authenticates the current organization member and browser node and checks the exact UUID and owner in each stored YouTube Post attachment. It returns `released` and `posts[]` with `id`, `title`, `state`, and `publishDate`, including draft, queued, failed, and published Posts. It excludes soft-deleted and nonmatching Posts. The read does not release the video, change the Post, or require the current mode to permit sending. The browser can use `released` to avoid retaining lingering bytes for a retired ID. No migration is required.

A Post save or edit checks the same release receipts in the existing serializable write transaction. If release won the race, it returns `LOCAL_VIDEO_RELEASED` and the editor asks the user to attach the video again. If the Post write won, its live reference prevents release. Rolling deployments must update every Post-writing backend replica before extensions begin requesting releases. Retain the attachment fence during a rollback. The endpoint needs no schema migration.

Deploy the backend before the website and Chrome 148+ extension. The server advertises YouTube through the additive `localVideoPublishing` flag while keeping the existing session-binding platform array compatible with older executors. Legacy autonomous and API video routes keep their existing behavior.

For untouched queued Reddit Plan roots with a fixed subreddit and no Flair, the existing controlled and autonomous claim transactions may set `redditTargetPending` and `redditLegacyFlairResolution` in `Post.settings`. The same pending/resolve API reads actual options. A selected or confirmed optional Flair keeps the original queue time and account; an observed required Flair without a match moves only that post to DRAFT. Controlled resolution updates the existing intent and post content revisions together; the no-match transition cancels the intent as an editable draft. Pending reads do not reserve a send. A controlled prior execution is eligible only when the existing account-change evidence check proves no submission permit was issued. For an autonomous post, a browser receipt may include an exact `postClaim` binding to its lease and timestamp. Only matching NOT_SUBMITTED evidence allows the claim to be released for Flair resolution, retaining the original claim time for pacing and all receipts for audit. Historical receipts without this binding, uncertain work, and confirmed work remain on their existing recovery paths.

For a resolved legacy root, `POST /posts/publish-due` includes `redditFlairRevision`, the hash of the stored settings. `POST /sending/mode/browser-writes` accepts the optional field and requires an exact match for marked Reddit posts, returning 409 `REDDIT_FLAIR_CONTENT_CHANGED` for missing or stale revisions. Pending or missing required Flair returns 409 `REDDIT_FLAIR_PENDING`. Existing admission request IDs remain recoverable before new-admission checks. The extension waits and refreshes instead of submitting stale content. These fields reuse existing APIs and settings; no database migration is required. The backend can be deployed before the updated extension, but older extensions cannot send a marked post until upgraded. Other platforms are unchanged.

Historical autonomous Reddit Plan posts with a browser `NOT_SUBMITTED` receipt but no claim binding can be reviewed by the original user through `GET /sending/mode/posts/:id/reddit-flair-recovery` and explicitly confirmed with `POST` to the same path. The snapshot is scoped to the organization, user, post, exact claim and all receipts. The confirmation means the user stopped previous executors and checked that the post is absent. The transaction retains original receipts and claim time, records a separate review receipt and parks the post for Flair resolution. It refuses confirmed, unknown, foreign-user, changed, multi-post, or non-autonomous work. A failed Post becomes a draft; ordinary plan admission may schedule it after resolution. No platform write occurs during review. No schema migration is needed.

A legacy Reddit Plan post in ERROR is subject to the same Flair readiness gate on retry. The existing failed callback accepts an optional `redditFlairRevision`; after legacy Flair recovery, stale callbacks without the matching revision cannot change the Post, while the stored settings and state are rechecked at the write boundary. An unmatched required Flair in DRAFT returns `REDDIT_FLAIR_REQUIRED_DRAFT` so the browser requests an edit instead of continuing to wait. In CONTROLLED mode, original-user review preserves the audit record, releases only the reviewed legacy drain entry, and reuses ordinary reallocation and admission.

The existing browser-write admission can return REDDIT_FLAIR_REVIEW_REQUIRED for an ERROR legacy Reddit Plan Post lacking exact NOT_SUBMITTED claim proof. This rejection creates no admission; clients should show the existing Flair recovery review. If same-user, same-content, exact-claim non-submission is proven, admission first commits the existing Flair pending marker and then returns REDDIT_FLAIR_PENDING. No API endpoint or schema change is required.

## Reddit Flair on an uncertain controlled Post retry

The existing `GET /sending/executions/:id/posts/:rootPostId/review` advertises `supportsRedditFlairRetry: true` for Reddit on servers supporting this contract. Clients must require this explicit flag before sending the new field: older servers might otherwise ignore it and queue a post without the chosen Flair. The existing owner-scoped `POST /sending/executions/:id/posts/:rootPostId/retry` accepts an optional `redditFlair` object containing the bare `subreddit`, `flairLabel` (a string or null), `flairRequired`, and `reviewedNotSent: true`. The extension obtains the latest options from Reddit and reports them through the existing monitored-channel capability endpoint before this request. The retry transaction checks the original owner, project, frozen content and account, execution/permit deadlines, absence of confirmed results, unchanged target and, for legacy requests, no saved selection. It reads the latest same-organization monitored-channel capability, requires fresh options and requirement observations, checks the selected label is unique in that list, and rejects an absent selection when required. A missing or changed capability returns `REDDIT_FLAIR_OPTIONS_CHANGED`; no retry is queued. Capability reports do not create monitored-channel rows. The existing capability report returns `updated: 0` and `supportsUnmonitoredFlairRetry: true` when no monitored record was updated. An unmonitored target can use the same owner retry with an explicit `selectionConfirmed: true`, the original `expectedFlair`, and the selected template ID and label. An explicitly empty selection is accepted only for an observed optional rule. The browser checks the exact eligible ID and label or the current optional rule before requesting a permit. Legacy label-only and automatic matches still require a fresh monitored-channel observation.

On acceptance the same transaction changes only the original Reddit settings and synchronized Post/SendIntent content revision, fences the old execution, and queues the existing intent. A null optional Flair carries the existing legacy resolution marker so it is not parked again. Prior execution payloads and UNKNOWN evidence remain untouched. The request fingerprint includes the Flair choice and confirmation; a repeat request is idempotent. Late original outcomes retain the existing conflict/quarantine handling. Ordinary retry requests and other platforms are unchanged. This path does not recover autonomous UNKNOWN receipts or a settled `FAILED_FINAL` controlled attempt. Deploy the backend before the extension; there is no schema migration.

For Reddit Flair recovery, a legacy saved `flair.name` is a saved selection even if its ID is empty. An optional no-Flair retry clears obsolete required flags and empty legacy Flair objects. Existing execution, ownership and revision checks remain in force.

For an uncertain controlled Reddit retry with an existing Flair, the `/review` response advertises `supportsRedditFlairReplacement`. The optional `redditFlair.expectedFlair` captures the original ID, name and label; `flairId` supplies the selected current template ID. The owner transaction compares the snapshot against the original Post and the frozen execution, validates the selected label against fresh monitored-channel capability, and atomically updates the original Post and intent before requeueing. A null optional choice clears the old selection. A stale selection, changed content, confirmed evidence or active permit rejects the retry. The channel capability continues to store labels; the authenticated extension obtains the template ID from Reddit. Older clients retain their existing behavior; new clients require the capability flag before sending replacement fields. Backend deployment precedes the extension. No schema migration is needed.

The monitored-channel capability observation may also carry `flairTemplates` (ID and label) alongside the existing Plan-facing `flairs` labels. The two lists share an observation time and a label-only refresh clears old templates. Attended controlled Retry validates the selected ID and label against the fresh template snapshot, preserving same-label options without changing Plan selection. The existing `/extension/send-protocol` advertises `redditCapabilityScope`; only then may a controlled sender report asynchronously with `expectedOrganizationId` and `expectedUserId`, which the capability endpoint checks against the authenticated request before writing. Older servers omit the flag and those reports are skipped. Deploy the backend before the extension; no schema migration is required.

For an attended Reddit Retry carrying `flairId` in a monitored community, a missing or changed template snapshot returns `REDDIT_FLAIR_OPTIONS_CHANGED`; the server does not fall back to a label-only match. The extension rereads and synchronizes options, then asks the user to select again before retrying. Legacy requests without an ID keep the existing label-based validation. The existing owner, execution and duplicate-evidence checks are unchanged.

When an ID-based owner Retry finds a changed Reddit Flair snapshot, the transaction records a selection-required marker bound to the original execution in the existing SendIntent context before returning `REDDIT_FLAIR_OPTIONS_CHANGED`. Subsequent automatic or ordinary owner retries of that execution are rejected until an explicit Flair selection sends `selectionConfirmed: true`. An accepted retry clears the marker atomically while preserving the original evidence and applying the existing account, permit, revision and mode checks. `/review` advertises `supportsRedditFlairSelectionPersistence`; updated clients require it. Legacy label-only conflict handling remains unchanged. No database migration is required; deploy the backend before the extension.


A controlled Reddit Post whose existing execution requires an explicit Flair selection is not superseded or requeued by Post Now or separate absence review. The original reconciliation remains available for the extension’s attended Flair retry. A requested account change is not applied until an allowed recovery path completes. No new claim or account lease is created while selection is pending.


Controlled Reddit owner retry advertises `supportsRedditFlairSelectionNotice`. A `selectionRequired` notice on the existing retry request records the execution-bound requirement after verifying the original saved Flair and stopped review scope; it returns `REDDIT_FLAIR_OPTIONS_CHANGED` without queuing or claiming. Post status projects `redditFlairSelectionRequired` while the requirement applies. An explicitly selected Flair can use the existing owner retry after a late structured stop has settled the exact original execution as NOT_SUBMITTED; confirmed or replaced executions remain protected. Edited Post Now also checks the existing requirement. Deploy the backend before the updated extension; older extensions keep their existing behavior. No schema migration is required.

For an exact Reddit Post execution with a structured NOT_SUBMITTED receipt, the existing owner review exposes the selection-notice capability even before a Flair marker is recorded, while `canRetryUnconfirmed` remains false. The existing owner retry accepts `selectionRequired` solely to persist the execution-bound marker; it checks owner, content, account, evidence and mode, and does not queue. A subsequent explicit Flair selection uses the existing stopped-attempt retry. This additive extension requires deploying the backend before the updated extension and does not change the schema.

Controlled Reddit Posts without a saved Flair, including ordinary and retried Posts, validate the final community's live rule before submission authorization. Engage reference Posts also verify the rule for a saved selection. The additive `redditFlairPreflightStop` capability lets the extension attach `CONTROLLED_REDDIT_FLAIR_SELECTION_REQUIRED` to the existing authenticated stop confirmation for a single Reddit Post segment without a permit. The stop settles as NOT_SUBMITTED, releases the write slot and sets the existing execution-bound Flair selection requirement. An authenticated stop before authorization needs no additional lease wait for attended selection. The owner review accepts an explicit choice and queues the same intent. Monitored communities retain snapshot validation, and unmonitored communities rely on exact validation before the browser receives a permit. Deploy the backend first and use a browser build that supports exact Flair selection on controlled sender nodes. The existing routes and schema remain in use.

The controlled review and retry also accept a frozen legacy Reddit target stored as a single top-level subreddit string. An accepted choice updates the Flair fields in that same settings shape. The existing Post settings carry an optional `flairSelectionConfirmed` flag for an explicit template ID, which is frozen with the post. An automatic match or an optional empty choice clears the flag. The browser must validate the exact chosen ID and label before submitting; a changed choice returns to review. A historical, already reported Flair stop can first record the existing owner selection notice before the attended retry. The original stopped receipt and its lease checks remain in force. The original target, evidence and revision checks apply to both settings shapes.

An autonomous browser stopped before submission can read and synchronize monitored-channel Flair choices through the existing capability endpoint. The browser waits for an explicit choice locally, then reuses its original queue row and the normal browser-write admission. Loading or choosing Flair does not reserve an account, authorize a platform write, or change the original attempt's outcome.

The autonomous due payload forwards a saved Reddit template ID and its existing label, with the nested template name as a fallback. The browser checks the ID against the final community before using it.


## YouTube video comments

The existing `POST /engage/opportunities/:id/draft` stream accepts an optional
`youtubeContext` with the 11-character video ID, title, description, and up to
five top-level comment samples. The generator uses the sample only for a
YouTube opportunity with that video ID. It escapes the comments as discussion
context and falls back to the saved opportunity if the field is absent or
mismatched. The samples are transient draft input. Older backends ignore the
optional field. No schema migration is required.

A Signal Feed YouTube Reply is a top-level comment on the original video. The saved Reply and existing `POST /sending/intents/reply` path freeze the video ID and the matching HTTPS watch URL in the existing reply settings. Multi claims are restricted to a node that declares YouTube Reply capability and has the verified account session. Auto uses the existing browser-write admission with the current account. The admission request must
include `youtubeReply: true` before the server creates any autonomous write.
The Auto extension success callback requires the original confirmed write ID,
and its native comment ID must match the submitted link's `lc`. Manual
confirmation requires a comment link for the opportunity's original video.
The confirmed controlled outcome carries the comment's own ID and its canonical `watch?v=…&lc=…` URL for that video. The status and history responses consume the existing result fields. Studio possession and video-file checks apply to YouTube Post.

For a controlled YouTube Reply with a definite pre-submission stop, the
existing `POST /posts/:rootPostId/retry` requeues the same intent when
`allowedActions.retry` permits it. It keeps the frozen watch target, account
binding, and prior execution evidence. Local-video validation applies to
YouTube Post retries. An unknown or confirmed outcome remains protected by
the existing retry checks. The correction requires only a backend rollout.

Deploy the backend first, upgrade the browser extension, then expose the website UI. No schema migration is required.

## TikTok keyword scans

TikTok scan support extends the existing Engage scan task and ingest routes.
The platform catalog and the demand-driven scheduler determine whether
TikTok keyword units are due. New extension builds pass `tiktokSearch=true` to
`POST /engage/scan-tasks/ingest` to receive those units. Older builds omit the
parameter and never claim TikTok work. TikTok uses the existing lease,
freshness, scoring, ingest quotas, and project subscriptions. The extension
scans the first video results page and leaves an incomplete lease to expire
without ingesting or advancing it. Channel and tracked account units are
unsupported. There is no data migration.

The scan capability leaves the OAuth provider and sending capabilities
unchanged. TikTok native local-video uploads require verified actor, permit and
receipt support before the existing bind, retain, and release contracts can
apply to TikTok Posts.

## TikTok native local-video Posts and replies

Controlled TikTok video Posts use the existing single-segment Post and
`local_opfs` media contract. The node that owns the asset must claim the
execution. TikTok uses the existing long-upload permit, occupancy renewal,
and authenticated release endpoints. The stable browser actor is
`tiktok.user_id`. For an OAuth-linked browser account, `Integration.internalId`
continues to identify that browser actor while the existing `rootInternalId`
holds the app's OAuth grant identifier. OAuth reconnect verifies that grant
against the callback, including previously recovered OAuth accounts whose
grant root was already saved. An initial OAuth link to a browser-first account
requires an active verified node with a matching live TikTok actor and
provider-reported handle observed within the last five minutes. An existing
grant can only be reconnected with the same OAuth identifier. This keeps the
original Integration and its sending history. Autonomous API publishing
requires an OAuth credential on the selected account. A browser-only TikTok
account is available for Controlled browser sending when its session is
verified.

TikTok and YouTube share the existing stop-confirmation transaction and
three-minute manual retry minimum for Controlled local-video Posts. The protocol
advertises `tiktokPrePublishStop: true` for clients that can report
`failureCode: "TIKTOK_PRE_PUBLISH_STOPPED"` with `tiktokStop.fencingVersion`.
The receipt is accepted only for the original active node, authorized
segment, matching permit, fence and immutable Post. The client must
acknowledge cancellation in the original document and close its uploader
before reporting the stop. A browser-reported UNKNOWN remains in
reconciliation. If the lease recovery worker first recorded a missing-result
placeholder, the same valid original stop can still be accepted. When
lease recovery extends the account cooldown, it records the prior and
imposed deadlines and the account revision in the placeholder. The stop
restores the prior deadline only if the imposed deadline and revision still
match and the account has no active writer. Exact replays of settled
outcomes return the recorded result before changing the account revision.
A replay whose content differs from the recorded event is rejected.
Historical placeholders without this evidence retain their cooldown. The transaction releases the original
account slot and unused quota. It records the later of acceptance and verified
stop time plus three minutes as a floor for manual Retry, Post Now and
rescheduling. No automatic requeue occurs. Claim and authorization recheck
`platform_pacing`, `extension_publish.min_gap`, account cooldown, write
window and quota. The three-minute rule adds no configuration key. The
existing YouTube proof and exact-draft resume contract remain valid.

A confirmed Post requires the canonical video link for the frozen account.
The new `tiktokLocalVideo` compatibility bit leaves the list understood by
old extensions unchanged. Unconfirmed uploads retain their asset and audit
history. This needs no database migration.

### TikTok photo Post contract

Controlled Post Now and Schedule accept a single root segment with 1–35
ordered remote JPG, PNG or WebP media items in `image`. The reservation
freezes that list as `mediaUrls`. The `tiktokPhotoPost` protocol capability
allows the extension to include `tiktokPhotoPost: true` on the existing
targeted `POST /extension/send-attempts/claim` request and the scheduled
`POST /posts/publish-due` poll. Both routes forward the flag to the same
claim service. Clients without this flag skip photo posts. The original TikTok session, actor and quota checks
still apply. Photos share the native upload permit, renewable lease and
fenced pre-Post stop with TikTok video. Media remains in the existing
uploaded media store and has no owner-node requirement.

A confirmed outcome for a photo execution must provide the numeric native
item ID and canonical `https://www.tiktok.com/@handle/photo/id` for the
frozen account. Publish Activity derives its review and retry decisions
from the original execution. A saved photo link blocks duplicate-risk
retry, and an expired occupancy does not prove the photos were never posted.
The same status and late reconciliation endpoints accept the original
photo receipt. No migration is required.

Controlled replies require a canonical TikTok video target and a native
comment receipt on that video. Autonomous browser-write admission requires
the updated reply client with `tiktokReply: true`. The existing
`PATCH /engage/sent/:id/publish-reply` callback additionally requires a
`browserWriteId` and a direct `?comment=<id>` link to the opportunity's video.
The confirmed COMMENT outcome must belong to the same organization, user, Post
and platform, and its saved link and comment ID must match the callback. A
missing or mismatched outcome leaves the business reply, opportunity and
billing unchanged. An ambiguous result remains in reconciliation. Unattended
TikTok replies are disabled until the native comment receipt is validated on
a live comment-enabled target.

A TikTok video can serve as a source for Turn into Post. The generator requires
an explicit text-post target before generation, draft persistence or billing.

The optional `tiktokContext` field on the existing draft stream contains
the original video ID, title, description, and up to five top-level comment
samples. The generator requires the same video ID as the saved opportunity.
Text remains transient and is escaped before entering the model prompt.
Viewer opinions supply discussion context without becoming facts about the
video. A request without fresh context uses the saved opportunity.

Attended UNKNOWN recovery requires the original execution ID on edited or account-selected Post Now requests. Autonomous browser recovery binds the reviewed receipt to its owner and content. A new receipt supersedes that attempt while preserving its UNKNOWN evidence.

## Local X video

Controlled Post creation and editing accept one local_opfs video in a single X post. The protocol advertises xLocalVideo. Both targeted and due claims require xLocalVideo=true, NATIVE_FLOW_V1 and the owning node for these posts. The frozen segment carries the reference with empty mediaUrls. X uses the regular native permit and account lock, including the existing unknown outcome and retry rules. Release checks include X posts and outstanding executions. Deploy the backend before the extension and editor. No schema migration is required.

### Reconciling Post list rows

Authenticated GET /posts/list reads include only sending.status for SENDING and RECONCILING intents, including during mode handover. Filters and counts still use Post.state. The read grants no submission permission. Existing clients can ignore sending. No migration or replay is needed.

The authenticated detail endpoint owns allowedActions and diagnostic codes. List progress never grants a retry. A missing local X file can report LOCAL_MEDIA_MISSING only before authorization on the original native single-video Post. This keeps the standard X permit and occupancy unchanged. Clients send this proof only when xLocalVideoMissingStop is advertised. Upgrade all server replicas before updating clients. No schema migration is required.

## Controlled Douyin video and photo publishing

Controlled Post creation and editing accept a single Douyin post carrying either one `local_opfs` video or 1–35 cloud photos (JPG/JPEG/PNG/WebP, ≤ 50 MB each), with `privacy_level` in `PUBLIC_TO_EVERYONE | MUTUAL_FOLLOW_FRIENDS | SELF_ONLY` and an optional `title` (≤ 30 chars for video, ≤ 20 chars for photo). `DouyinProvider` sets `extensionPublish = true` and uses the `douyin.user_id` stable identity namespace (`^[1-9]\d{5,19}$`); no OAuth write route or database schema migration is required.

`GET /extension/send-protocol` advertises `douyinLocalVideo`, `douyinPhotoPost`, and `douyinPrePublishStop`, and excludes `douyin` from `sessionBoundPlatforms` (matching `youtube` and `tiktok`). Claims require `authorizationMode: NATIVE_FLOW_V1`, owning-node match for `local_opfs` video, and `douyinPhotoPost: true` for photo posts. Pre-publish stops report `DOUYIN_PRE_PUBLISH_STOPPED` with `douyinStop: { fencingVersion }`. Confirmed outcomes validate canonical permalinks: `https://www.douyin.com/video/<id>` for video and `https://www.douyin.com/note/<id>` for photo (`^\d{18,20}$`). Deploy backend replicas before updating the extension and website.

Douyin title validation also runs when creating a draft or editing, and on enqueue. A blank or one-character title is valid. Reject overlong titles with `DOUYIN_TITLE_INVALID`. A verified pre-publish stop uses the existing stop endpoint, server-time estimate, permit hash, journal digest and current fence. Only an acknowledged pre-dispatch stop may settle as NOT_SUBMITTED.

For UNKNOWN outcomes, a saved URL, platform ID or `DOUYIN_RECEIPT_AMBIGUOUS` evidence requires publication review. `DOUYIN_POST_ROW_UNVERIFIED` alone is insufficient evidence, including on existing records. Both retry preview and mutation apply the same saved-evidence rule. Duplicate-risk consent does not override a clue. Otherwise, owner confirmation, pacing, account and execution checks still apply. No automatic replay, database migration or change to Reply admission. Upgrade all backend replicas before enabling updated clients so ambiguity is recognized by every retry endpoint.

## Douyin keyword scans and replies

When the catalog allows Douyin, `POST /engage/scan-tasks/ingest?douyinSearch=true`
can claim Douyin keyword units. Existing clients omit the flag. The extension
uses the normal lease, quota and completion checks. The first page uses
video scoring, a default 168-hour freshness window and a 14-day opportunity
TTL. Account and channel discovery and managed automatic replies are excluded.

`POST /sending/intents/reply` uses the saved opportunity's exact Douyin video
or note URL and ID. The node must advertise verified Reply capability.
A confirmed outcome requires a distinct comment ID in `platformId` and accepts an optional comment locator. Autonomous browser admission requires `douyinReply: true` for
a saved reply. Its `CONFIRMED` outcome supplies `commentId`. The original
`browserWriteId` on `PATCH /engage/sent/:id/publish-reply` must identify that
confirmed write. Both routes store the comment ID in `Post.releaseId`.
Published and settled filters include these receipts. Awaiting link and
manual counts exclude them. The original work URL remains the target.
For Douyin, `POST /engage/opportunities/:id/manual-reply` returns 400
`CONFIRMED_BROWSER_REPLY_RECEIPT_REQUIRED` with or without a link. The
server restores the claimed project state without creating a publication.
Older clients must use the extension flow. Existing records are unchanged.

Existing status, allowed actions, pacing, quotas, late outcomes and retry
admission apply. Deploy the backend first, followed by the extension and
website. No migration or historical replay is required.

## Controlled Xiaohongshu Posts

The send protocol and claim use xiaohongshuMedia with NATIVE_FLOW_V1. Bind xiaohongshu.account to the Creator account. Accept one local video or 1–18 photos up to 32 MiB each, a 20-character title and SELF_ONLY or PUBLIC_TO_EVERYONE. Confirm only a 24-hex note ID and matching https://www.xiaohongshu.com/explore/<id>. Uncertain submissions retain the original execution and review policy. Deploy backend, extension, then calendar. No database migration or quota change.

Set provider settings.article to true for a single plain-text article without attachments. Sending requires a title of 1–20 characters and body of 1–10,000 characters (product limit). Absent or false retains media validation and the 1000-character caption limit. The send protocol and claim must additionally advertise xiaohongshuArticle for article admission. Reuse the native renewable occupancy and the existing Post Now, scheduling, history and retry decisions. A platform draft does not confirm publication.

## Xiaohongshu Engage replies

The extension advertises xiaohongshuSearch=true on /engage/scan-tasks/ingest. Only capable clients receive keyword tasks. Existing request budgets, leases, relevance gates and opportunity expiry apply. The default lifetime is 30 days unless overridden. New scans retain the original HTTPS www.xiaohongshu.com explore URL with a matching 24-hex ID, one `xsec_token` and optional `xsec_source`, `source`, `type`, `app_platform`, `share_from_user`, `share_id`, `share_channel` and `share_source`. Preserve literal plus signs and reject duplicate or unrecognized keys. Existing exact keyword locators remain valid. The same validation applies at ingest, admission and receipt verification. A legacy rescan cannot downgrade an existing detail URL. Search terms are not copied into shared note metadata.

A partial Xiaohongshu scan reports verified notes with `exhausted: false` and no further selected units. Consume the matching organization lease once before ingesting those notes under the usual quota. Leave the cursor unchanged for a later scan. Deploy this handling before enabling partial reports in the extension. Other platforms retain their existing completion rules.

The extension uses the same authenticated organization as collection for both batch and on-demand repair. No administrator role is required.

GET /engage/xiaohongshu/targets lists non-deleted notes linked to that organization, even without replies. It accepts page (default 1), pageSize (default 25, maximum 100) and onlyBrokenUrls (default true for legacy search links, false to include signed links). It returns items, total, page and pageSize. No cross-organization reply or billing data is included. For an exact lookup pass noteId (24 lowercase hexadecimal characters) to the same GET. This overrides onlyBrokenUrls and omits postContent. The first page contains at most one item. A missing or inaccessible note returns an empty list. The extension opens signed links first and queries only after verification fails or for a legacy locator. Deploy the backend and extension together when replacing a client that used the removed single-note path.

PATCH /engage/xiaohongshu/targets accepts 1–100 items with id, previousUrl and externalPostUrl. The extension verifies the loaded note before submitting a replacement. The server checks all signed URL shapes before writing. Each update matches the organization link, platform, row ID, note ID, old URL and non-deleted row. Stale or inaccessible rows do not count toward updated. Only externalPostUrl changes on the shared opportunity, so other organizations with the same note see the new link. The extension does not fall back to administrator APIs. Repairs do not re-ingest content or generate replies. Repair preserves business IDs, execution snapshots, authorization and retry policy. Deploy the backend and update all writers before enabling signed-link scans.

The existing REPLY SendIntent, segment and native permit apply to a single top-level comment. Confirmation requires a distinct 24-hex comment ID. Both modes may also supply the signed detail URL for the same note with the exact fragment `#comment-<commentId>`. The coordinator checks both identifiers before publishing the link to releaseURL. Existing ID-only receipts remain valid. Check status can add a verified link to an unresolved ID-only receipt before explicit owner confirmation. Autonomous browser writes require xiaohongshuReply=true and a comment receipt. Sent counts these receipts as published. Manual link completion is unavailable. Keep unknown results for review without automatic replay. Deploy backend before extension and website. No migration is required.
