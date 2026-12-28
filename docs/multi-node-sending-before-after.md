# Single-node and Multi-node Sending Upgrade Overview

Updated: 2026-10-23.

Based on the [account, content uniqueness, and extension node binding design](../../aisee-dev-workspace/architecture/project-account-extension-node-binding-design.md), this document compares the runtime models, call relationships, and code responsibilities before and after the upgrade across `postiz-app`, `aisee-browser-extension`, and `aisee-app`.

“Single-node” here means that the previous business flow treated the current browser extension as the executor for a send. It does not mean that only one extension could be installed. Multiple browser instances could exist, but they lacked unified account-level node coordination, one-shot submission permits, and content uniqueness protection across executors.

Repository-specific comparisons:

- `postiz-app`: Section 8 of this document.
- [`aisee-browser-extension` before-and-after comparison](../../aisee-browser-extension/docs/multi-node-sending-before-after.md).
- [`aisee-app` before-and-after comparison](../../aisee-app/docs/multi-node-sending-before-after.md).

## 1. Upgrade Summary

Before the upgrade, the Web app, current browser extension, and legacy backend Post/Reply queues formed a local-browser-oriented sending chain. The page or extension selected an account from the current session, the extension claimed organization-scoped tasks and called the platform directly, and the backend primarily recorded outcomes through Post/Reply states and legacy leases.

After the upgrade, the business account, execution node, and right to send content are separate objects:

- `Integration` represents a specific sending account on a platform.
- `ExtensionNode` / `ExtensionNodeSession` represent a browser profile and its currently verifiable account sessions.
- `SendIntent` represents the unique right to send a business content unit. Changing the account, node, or execution path does not create another sending opportunity.

`aisee-app` handles business choices and status display. `postiz-app` handles account resolution, queuing, node matching, permits, quotas, and settlement. `aisee-browser-extension` proves the current account identity and performs one authorized platform write.

## 2. Overall Before-and-After Comparison

| Dimension | Before: local extension / logical single node | After: account binding / multi-node coordination |
| --- | --- | --- |
| Executor selection | The extension in the current browser or the browser that polled the task | The backend atomically grants a claim to a verified node matching the account |
| Account source | Current extension session, page-local selection, and legacy Integration configuration | Explicit account → Project default → Organization default; OPTIONAL waits for a configured account before execution |
| Accounts and nodes | Closely coupled in the business flow | The account is the business identity; the node is the execution location. One account can have multiple nodes |
| Task uniqueness | Post/Reply states, legacy claims, and caller discipline | A SendIntent unique on `(organizationId, contentUnitId)`, shared across accounts, nodes, and channels |
| Claim and permission | Claiming from the legacy queue allowed an attempt to call the platform | Claim only reserves execution ownership; each segment still needs preflight and a one-shot start permit |
| Concurrency control | Legacy leases mainly protected individual records | SendIntent CAS, one active execution, AccountWriteState, and quota reservations work together |
| Outcome model | Success/failure callbacks update business state | CONFIRMED / NOT_SUBMITTED / UNKNOWN segment facts are separate from SUCCEEDED / FAILED_FINAL / RECONCILING execution states |
| Timeout meaning | Lease expiry could allow another claim | Lease expiry does not prove non-submission; authorized or uncertain work requires reconciliation rather than automatic resend |
| Post/Reply consistency | Separate claim and outcome paths evolved independently | Shared SendIntent, account locks, quotas, node protocol, and outcome services |
| Organization mode | No organization-level sending ownership state | Organizations configure AUTONOMOUS / CONTROLLED; the backend can derive an effective PAUSED state to govern new work |
| Mode changes | Starting and stopping legacy executors mainly depended on deployment procedures | Mode changes commit immediately; legacyDrain/controlledDrain independently settle prior work |
| Unstarted tasks | Could remain in the old pool or be recreated | Original IDs, content, accounts, and schedules are preserved during controlled allocation or safe handover |
| Autonomous browser writes | The browser could call the platform directly | New clients first register a browser-write receipt, execute once after admission, and settle the outcome |
| Frontend status | Pages interpreted Post.state, Reply status, and extension feedback independently | The backend returns a unified `sending` summary and `allowedActions` |
| Observability | Legacy API logs and business states were scattered | Requests, executions, segments, events, quotas, account locks, and node sessions form a traceable chain |

## 3. Runtime Model Before the Upgrade

```mermaid
flowchart LR
  subgraph Web[aisee-app]
    W1[Read local extension accounts]
    W2[Create Post / save Reply]
    W3[Wake local extension with window.postMessage]
  end
  subgraph Ext[aisee-browser-extension]
    E1[Poll publish-due / reply-due]
    E2[Read current browser session]
    E3[Write directly to platform]
  end
  subgraph API[postiz-app]
    P1[Legacy Post / Engage queues]
    P2[Legacy claim / releaseId / state updates]
  end
  W1 --> W2 --> P1
  W2 --> W3 --> E2
  E1 --> P1
  P1 --> P2 --> E1
  E2 --> E3 --> P2
```

The previous model centered on the current browser: the account displayed by the page, the account signed into the extension, and the task's execution location usually shared one context. With several browsers online, the backend lacked unified account-session facts for choosing a node. If a platform request had already been sent but its callback was lost, a legacy lease alone could not establish whether retrying was safe.

## 4. Runtime Model After the Upgrade

```mermaid
flowchart LR
  subgraph Web[aisee-app]
    W1[GET sending-context]
    W2[Explicit account or default preview]
    W3[Existing Post / Reply business submission]
    W4[Read sending summary]
  end
  subgraph API[postiz-app]
    A1[SendMode + SendBinding]
    A2[SendIntent: unique content unit]
    A3[SendCoordinator]
    A4[SendExecution + Segment]
    A5[AccountWriteState + Quota]
    A6[Outcome settlement / reconciliation]
  end
  subgraph Nodes[aisee-browser-extension node pool]
    N1[Node A<br/>Account X]
    N2[Node B<br/>Account X]
    N3[Node C<br/>Account Y]
  end
  W1 --> A1
  A1 --> W2 --> W3 --> A2
  A2 --> A3
  A3 -->|Account X: one active execution| N1
  A3 -. Claim not granted .-> N2
  A3 -. Account mismatch .-> N3
  N1 -->|preflight / start| A4
  A4 --> A5
  A5 -->|one-shot permit| N1
  N1 -->|outcome| A6
  A6 --> W4
```

### Core Invariants

1. Each business content unit has one SendIntent. The account, node, Project, and execution channel are excluded from its unique key.
2. The account must belong to the same Organization and have valid Project and POST/REPLY authorization.
3. Claim is not permission to write to the platform. Only the first PENDING → AUTHORIZED transition for each segment returns a short-lived permit.
4. Any CONFIRMED or UNKNOWN fact prevents resending the same content as a new task.
5. An offline node never causes fallback. The backend checks inherited targets against the effective default at claim, replay, first authorization and before transfer to Autonomous mode. A mismatch holds the original for account selection, including while a withdrawn original is an editable draft. Legacy browser reservations require a stop or review before any resend. Per-item explicit selections remain valid subject to the existing permissions and actor checks. See [claim and start](multi-node-sending-api-ownership.md#controlled-account-selection-at-claim-and-start).
6. Mode changes do not delete tasks, clear uncertain outcomes, reset quotas, or transfer old executions to new nodes.
7. A pre-upgrade explicit Post or Reply can keep its original route when its creation under the current Controlled configuration is verifiable. A held original stays blocked on prefill, text edits and draft saves. Explicitly confirming its original account in a scheduled or immediate edit preserves the same intent and increments both revisions. Normal claim, pacing, permission and result checks still apply.

## 5. Calls Across the Three Repositories

```mermaid
flowchart TB
  subgraph App[aisee-app: business flows and display]
    UI1[Project default accounts]
    UI2[Post editor / calendar / workspace]
    UI3[Engage Reply]
    UI4[Organization mode settings]
    SDK[sending-api + sending-context]
    UI1 --> SDK
    UI2 --> SDK
    UI3 --> SDK
    UI4 --> SDK
  end

  subgraph Postiz[postiz-app: authoritative state and coordination]
    CTX[SendingContextService]
    MODE[SendModeService]
    BIND[SendBindingService]
    COORD[SendCoordinatorService]
    EXEC[SendExecutionService]
    NODE[ExtensionNodeService]
    DB[(PostgreSQL<br/>Integration / NodeSession / SendIntent / Execution / Quota)]
    CTX --> BIND
    CTX --> MODE
    COORD --> BIND
    COORD --> MODE
    EXEC --> COORD
    NODE --> DB
    BIND --> DB
    MODE --> DB
    COORD --> DB
    EXEC --> DB
  end

  subgraph Extension[aisee-browser-extension: nodes and platform execution]
    PROTOCOL[Protocol / mode negotiation]
    SESSION[nodeId + NodeSession reporting]
    RUNTIME[Coordinated runtime]
    JOURNAL[SendJournal]
    ADAPTER[Seven platform adapters]
    PROTOCOL --> SESSION --> RUNTIME
    RUNTIME --> JOURNAL
    RUNTIME --> ADAPTER
  end

  SDK -->|sending-context / defaults / intents / mode| CTX
  SDK -->|Post / Reply business requests| COORD
  PROTOCOL -->|GET send-protocol| MODE
  SESSION -->|register / session / identity probes| NODE
  RUNTIME -->|claim / renew / preflight / start / outcome| EXEC
  MODE -->|Protocol, mode, handover state| PROTOCOL
  EXEC -->|Task, challenge, permit, receipt| RUNTIME
  ADAPTER -->|Actual platform write| Social[(X / Reddit / LinkedIn / Medium / Quora / HN / Dev.to)]
```

### Primary Call Ownership

| Call | Caller | Receiver | Purpose |
| --- | --- | --- | --- |
| `GET /projects/:projectId/sending-context` | aisee-app | postiz-app | Retrieve mode, accounts, defaults, node projections, and preselection requirements in one request |
| `POST /projects/:projectId/sending-accounts/save` | aisee-app | postiz-app | Save Project defaults for POST/REPLY |
| Existing `POST /posts`, schedule, and send-now | aisee-app | postiz-app | Create or schedule business content; controlled paths connect to SendIntent |
| `POST /sending/intents/reply` | aisee-app | postiz-app | Idempotently enqueue the original draft identified by `sentReplyId` |
| `GET/POST /sending/mode` | aisee-app and extension Options | postiz-app | Read or change the organization's sending mode |
| `GET /extension/send-protocol` | Extension | postiz-app | Negotiate mode, protocol, owner, and capabilities without granting write permission |
| `/extension/nodes/*` | Extension | postiz-app | Register nodes, verify credentials, read node status, and obtain identity-probe work |
| `POST /integrations/extension-session` | Extension | postiz-app | Report canonical account evidence for the current node and update NodeSession |
| `/extension/send-attempts/*` | Extension | postiz-app | Claim, renew, preflight, start, outcome, and stop-confirmation |
| `/sending/mode/browser-writes/*` | Extension autonomous path | postiz-app | One-shot admission and outcome receipts for autonomous writes |
| Business detail/status APIs | aisee-app | postiz-app | Return `sending` summaries and `allowedActions` without node credentials |

`aisee-app` does not call node execution APIs, and the extension does not replace Web flows for changing Project defaults. Both clients can read organization mode, but mutations remain subject to each interface's authorization scope.

## 6. Complete Controlled Sending Sequence

```mermaid
sequenceDiagram
  actor User as User
  participant Web as aisee-app
  participant API as postiz-app
  participant DB as PostgreSQL
  participant ExtA as Extension node A
  participant ExtB as Extension node B
  participant Platform as Social platform

  User->>Web: Create Post / send saved Reply
  Web->>API: GET sending-context
  API->>DB: Read mode, accounts, defaults, NodeSession
  API-->>Web: Candidate accounts and effective defaults
  Web->>API: Submit original business record / sentReplyId
  API->>DB: Resolve and freeze account; create or reuse SendIntent
  API-->>Web: QUEUED + sending summary

  par Competing nodes
    ExtA->>API: claim(node A, verified actor X)
    ExtB->>API: claim(node B, verified actor X)
  end
  API->>DB: CAS RESERVED + active execution
  API-->>ExtA: execution + lease
  API-->>ExtB: No task / claim not granted

  ExtA->>API: Segment preflight
  API->>DB: Revalidate mode, account, session, locks, quota
  API-->>ExtA: Identity challenge
  ExtA->>Platform: Read current actor without writing
  ExtA->>API: Report fresh account evidence
  ExtA->>API: Segment start
  API->>DB: AUTHORIZED + quota HELD
  API-->>ExtA: Short-lived one-shot permit
  ExtA->>ExtA: Persist AUTHORIZED and SUBMITTING
  ExtA->>Platform: Perform one platform write
  ExtA->>ExtA: Persist result / stop proof
  ExtA->>API: outcome(eventId, result/evidence)
  API->>DB: Idempotently settle segment, execution, quota, account lock
  API-->>ExtA: Receipt
  Web->>API: Read original business status
  API-->>Web: SUCCEEDED / RECONCILING / FAILED + allowedActions
```

## 7. Organization Modes and Transition Sequences

### Configured Modes and Effective State

Organization administrators can save only AUTONOMOUS or CONTROLLED. PAUSED is an effective runtime state derived from the configured mode, system capability, historical controlled facts, and safety conditions. Read APIs can return PAUSED; save APIs cannot accept it as a target mode.

| Mode | Ownership of new work | Prior work still allowed |
| --- | --- | --- |
| AUTONOMOUS | Existing autonomous business flows; actual browser writes first request browser-write admission | Original controlled executions in controlledDrain continue settlement under their existing execution ownership |
| CONTROLLED | Backend SendIntent and matching-node protocol | Original autonomous work in legacyDrain continues settlement and does not enter the new controlled claim pool |
| PAUSED | All new sends, controlled permits, and autonomous browser-write admissions are blocked | Reads, recovery, outcome reports, stop proofs, and late settlement remain available |

### Autonomous → Controlled

```mermaid
sequenceDiagram
  participant Admin as Organization administrator
  participant Client as aisee-app / extension Options
  participant API as postiz-app
  participant Old as Legacy autonomous executor
  participant Nodes as Controlled node pool
  Admin->>Client: Select CONTROLLED
  Client->>API: POST /sending/mode + expectedRevision + requestId
  API->>API: Validate, fence new autonomous production, and commit CONTROLLED under one organization lock
  API-->>Client: mode=CONTROLLED, transition=null, legacyDrain/reallocation
  Old->>API: Settle captured legacy executions / receipts only
  Nodes->>API: Claim reallocated and new controlled work
  Client->>API: Poll mode progress
  API-->>Client: Update legacyDrain and reallocation independently
```

### Controlled → Autonomous

The mode likewise commits AUTONOMOUS immediately. Executions already claimed, started, or UNKNOWN remain in `controlledDrain`. Only unstarted tasks with a definite account that can be preserved move to the autonomous path. New autonomous writes use independent browser-write receipts and cannot reuse controlled permits.

## 8. postiz-app Before-and-After Comparison

### 8.1 Responsibility Changes

| Area | Before | After |
| --- | --- | --- |
| Data model | Primarily Integration, IntegrationProject, Post, EngageSentReply, and legacy claim fields | Coordination facts include Node, NodeSession, Organization/ProjectSendBinding, SendIntent, SendExecution, Segment, AccountWriteState, Quota, and MutationReceipt |
| Account uniqueness | Integration relied on historical fields, with potential confusion between display data and execution identity | Canonical identity uses organization + provider + namespace + normalized platform ID; profile data is auxiliary |
| Default accounts | Automation/page-local configuration with scattered POST/REPLY semantics | Independent Organization and Project defaults per platform/action; unified EXPLICIT → PROJECT → ORGANIZATION resolution |
| Post/Reply enqueue | Business services wrote QUEUE directly or dispatched through legacy extension/API paths | All controlled entry points freeze business content and account selection, then create or reuse SendIntent |
| Nodes | The backend did not know which specific extension nodes could use an account | ExtensionNode registration and NodeSession record each node's actor, verification status, and revision |
| Scheduling | Legacy publish-due/reply-due claims | SendCoordinator allocates by account, schedule, mode, locks, and capabilities; legacy paths are isolated |
| Execution | releaseId/claimedAt and business state carried much of the execution meaning | Independent SendExecution moves RESERVED → SENDING → terminal state; each segment retains permit and platform facts |
| Account exclusion | No unified write lock across Post/Reply/Project | AccountWriteState serializes writes to the same account across Projects, Post/Reply, nodes, and execution channels |
| Quota | Business paths checked their own local limits | SendQuotaBucket/Reservation atomically track HELD/COMMITTED/RELEASED and incorporate historical facts |
| Uncertain outcomes | Legacy failure or lease expiry could lead back to business retry | UNKNOWN enters RECONCILING, retains content/account protection, and requires evidence-based settlement |
| Mode governance | Environment switches or deployment conventions | Separate system capability, Organization mode, and REQUIRED/OPTIONAL policy |
| Frontend aggregation | Pages combined several account/settings APIs | SendingContextService returns the mode, candidates, defaults, and node projections in one response |

### 8.2 Main Code Locations

| Layer | Main files/directories | Responsibility |
| --- | --- | --- |
| API | `apps/backend/src/api/routes/sending-context.controller.ts` | Aggregated Project sending-context entry point |
| API | `sending-accounts.controller.ts` | Read and save Organization/Project account defaults |
| API | `send-executions.controller.ts` | Intents, node execution protocol, reconciliation, and protocol negotiation |
| API | `send-mode.controller.ts` | Organization mode, browser-write admission, and historical investigation |
| Service | `libraries/nestjs-libraries/src/extension/send-binding.service.ts` | Two-level defaults, account permissions, and explicit/inherited resolution |
| Service | `send-coordinator.service.ts` | SendIntent, enqueue, claim coordination, and outcome state |
| Service | `send-execution.service.ts` | Node authentication, leases, and segment preflight/start/outcome |
| Service | `extension-node.service.ts` | Node registration, credentials, NodeSession, and account evidence |
| Service | `send-mode.service.ts`, `send-mode-handover.ts` | Mode state machine, immediate changes, drain, reallocation, and receipts |
| Service | `send-quota.service.ts`, `send-preflight.ts` | Account locks, quota reservations, and final submission authorization |
| Business | `posts.service.ts`, `engage.service.ts`, automatic producers | Existing business entry points connect to shared SendIntent coordination |
| Data | `schema.prisma`, `migrations/add-*send*.sql`, `add-extension-nodes.sql` | Persist nodes, bindings, intents, executions, quotas, and audit facts |

### 8.3 Data Relationships

```mermaid
erDiagram
  Integration ||--o{ ExtensionNodeSession : "verified actor"
  ExtensionNode ||--o{ ExtensionNodeSession : reports
  Integration ||--o{ ProjectSendBinding : selected_by
  Integration ||--o{ OrganizationSendBinding : selected_by
  SendIntent ||--o{ SendExecution : attempts
  SendExecution ||--|{ SendSegment : contains
  Integration ||--o| AccountWriteState : serializes
  SendSegment ||--o{ SendQuotaReservation : reserves
  ExtensionNode ||--o{ SendExecution : executes
```

`Post.state` remains a business compatibility projection, but is no longer the sole authority for controlled sending. Whether a task can be claimed, started, retried, or reconciled depends on the combined SendIntent, active execution, segments, account locks, quota, and mode state.

## 9. Deployment Order and Runtime Boundaries

```mermaid
flowchart TD
  A[Prepare and review database migrations] --> B[Deploy postiz-app backend / orchestrator]
  B --> C[Verify send-protocol, mode, and node APIs]
  C --> D[Update aisee-browser-extension]
  D --> E[Register nodes and report account sessions]
  E --> F[Deploy aisee-app multi-node frontend]
  F --> G[Confirm mode and account defaults per organization]
  G --> H[Enable system capability / accept controlled sending]
```

Boundaries and operational notes:

- Migration files in the repository do not mean they have been applied to the database. Only the user or deployment pipeline may apply them.
- Deploy the backend protocol before updating the extension. Missing capabilities in an older backend response do not authorize the extension to infer permission.
- `aisee-app` can retain AUTONOMOUS compatibility entry points, while actual browser writes remain protected by admission through the upgraded backend.
- Enabling the system capability does not automatically change an Organization to CONTROLLED; its mode must be explicitly saved.
- New controlled sends execute only through the standalone extension. OAuth connections retain identity/credential compatibility without gaining new platform-write capability in this release.
- Stop or upgrade old clients' local queues before switching when the server cannot fully observe them. The system cannot retrospectively guarantee that they stopped writing.
- Current code and test coverage do not constitute live-platform acceptance. All seven platforms still require validation against real accounts, page versions, and permissions.

## 10. Integration Checklist

| Check | Passing condition |
| --- | --- |
| Project context | aisee-app receives mode, accounts, defaults, and nodes in one request without assembling account sources itself |
| Node competition | Concurrent claims for the same content create only one active execution |
| Account matching | A node whose actual actor differs from the frozen integration cannot obtain a permit |
| Content uniqueness | Account, node, publishing-method changes, and retries reuse the original SendIntent |
| Crash recovery | Network loss or restart after a platform call preserves the journal; recovery replays the outcome without resubmitting to the platform |
| UNKNOWN | The original content remains quarantined for reconciliation and receives no automatic new authorization. Account occupancy has a bounded lifetime when all app authority expires, as described below. |
| Mode changes | The new mode takes effect immediately; drain and reallocation progress are independent, and historical tasks are preserved |
| Identity changes | Organization/user changes invalidate Web caches and extension node sessions; old credentials cannot cross scopes |
| System pause | New tasks and permits stop; late outcomes and recovery queries can still settle existing work |
| Quota | Each platform write settles once; autonomous, controlled, and historically confirmed facts contribute to the same effective baseline |


### Expired X draft account occupancy

An unpermitted X draft stops holding the entire account after both its browser lease and the existing 30-minute preparation deadline have elapsed, provided no segment still has a live submission permit. Recovery converts an exposed pending segment to UNKNOWN, retains the original execution and intent in RECONCILING, and clears only the account occupancy through a fenced update. It does not record non-submission or retry the original content.

The next independent Post or Reply still waits through the stored pacing interval measured from the latest lease, preparation, or permit boundary. Draft exposure captures that interval using the existing policy read. Historical executions whose stored interval is zero remain bounded; the next operation still performs its own policy and account checks. Late outcomes for the original attempt do not clear a newer account owner.

The expired application permissions prevent the original worker from renewing or obtaining a new permit. They cannot prevent a person from manually clicking an external composer left open in the browser; its original content therefore remains quarantined until its outcome is resolved.


## Explicit owner retry without backend human approval

A historical explicit account choice may need confirmation after a mode
change. The [scoped review and retry](multi-node-sending-api-ownership.md#explicit-owner-requested-retry-of-an-uncertain-post)
can confirm that same account before the initial owner retry or while its
original queue entry is blocked by `SEND_BINDING_RECONFIRMATION_REQUIRED`.
The operation never creates an execution. Subsequent discovery, actor checks,
pacing, authorization, settlement and late-receipt handling remain unchanged.
Reads and deployments leave held history untouched.

An expired uncertain extension Post can be retried by its owner through the
scoped execution retry API, including Medium and a thread with zero confirmed
segments. The extension initiates this user action; backend eligibility and
transaction checks are automatic. This does not change a confirmed fact to
unsent. The original Post/SendIntent and segment evidence remain, the old executor
becomes RETRY_REQUESTED, and a higher-fenced executor can later claim the same
intent. All current posts, frozen hashes, revisions, expired authority and any
historical confirmed segment are checked before admission. Held quota and pacing
are preserved. Late positive or uncertain outcomes quarantine the replacement.
Medium checks the original executor status before the native operation; it does
not add backend calls while filling or submitting. Legacy absence review remains
single-segment. See `multi-node-sending-api-ownership.md` for compatibility and
`organization-sending-modes.md` for CONTROLLED/AUTONOMOUS boundaries.


## Historical Engage claims without browser receipts

A new queued reply has a Post/SendIntent but may have no execution or local
journal yet. Extension Check status reads that business summary and keeps queued
or active work pending; it does not invoke original-send confirmation until the
state requires reconciliation.

For an old captured, claimed legacy Engage root without receipts, ordinary
absence recovery cannot invent NOT_SUBMITTED. The existing explicit quarantine
service can archive exactly that standalone record after executor-stop and
no-pending-submit evidence. The old record and audit remain, its protocol becomes
LEGACY_QUARANTINED, and only its captured ownership is removed. New independent
queued work then follows ordinary discovery/reservation/authorization. Atomic
legacy callback and draft guards prevent revival or evidence overwrite; mode
handover cannot restore the old send authority. No normal native operation,
platform pacing, account selection, quota or website business API changes.


## Account-only queued Post Now (2026-11-12)

Account selection is distinct from unsaved content/settings. The website can
submit an original queued Post's selected account through schedule when
selectAccount allows it, including a RESERVED native preparation that can be
safely revoked. Ordinary reschedule permission is unchanged. The backend checks
claim-time native opt-in, complete PENDING/no-exposure/no-authorization evidence,
then atomically cancels old preparations, advances fencing and updates the same
intent/chain. Old credentials retain historical reads but no sending authority;
late conflicting evidence quarantines the original content. Mutation receipts
protect retries; the response acknowledges the actual account/route. No two-minute
timeout, pacing reset, quota refund or record replacement is used. AUTONOMOUS,
Reply and handover rules remain. Deploy backend before extension/website, without
migration or historical reset. See [the API contract](multi-node-sending-api-ownership.md#account-only-post-now-before-sending-authorization-2026-11-12).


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
Expected Post revisions are nonnegative and may be zero; preserve the server's
exact value. See the [revision validation contract](multi-node-sending-api-ownership.md#full-original-post-editing-before-sending-authority-2026-11-13).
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

Post Now uses the existing immediate-dispatch marker to request priority within
the original Post queue. Only POST/REPLY discovery cursors are persisted. A bounded
priority prepass leaves the POST cursor untouched; FIFO discovery also includes
marked tasks so blocked priority prefixes cannot permanently hide later work.
The deployed POST_NOW cursor write caused PostgreSQL 23514 with the original
CHECK. Deploy the corrected backend; no schema migration, history reset, frontend
or extension update is required for this fix. See the
[canonical discovery contract](multi-node-sending-api-ownership.md#unified-post-discovery-cursor-and-post-now-priority-2026-11-13).

## Original Post and Reply recovery corrections (2026-11-13)

Exact retries of first CONTROLLED enqueue from an existing Post draft recover the
original creation receipt before edit classification, retaining the root, thread
group and intent. Later full edits continue using their separate durable receipts.
OPTIONAL unbound queued edits wait for an explicit account or a verified session matching the effective default.

Safe original Reply edits now follow the same transition as safe Post edits:
original queued or proven preauthorization failure -> atomic native preparation
revocation -> edited original root/intent QUEUED with both revisions advanced.
The opportunity and external reply target remain unchanged. Old journal payloads
and receipts remain auditable; late contradictory results quarantine the original
instead of silently replaying it. Versioned PATCH acknowledgements can be replayed
after response loss, including after an accepted scheduled time passes. The website
checks the accepted identity/revisions and wakes the existing Reply bridge.

Legacy autonomous Reply content, generation inputs and date now commit together
under the admission/claim mode lock. Protected work cannot be partially rescheduled.
Browser discovery rechecks due time and null/EXTENSION routing at the atomic claim,
so future manual API schedules stay on their chosen workflow. Existing due responses
also preserve safe claim disposition fields, making temporary waits diagnosable.

See [API ownership](multi-node-sending-api-ownership.md#original-post-and-reply-recovery-corrections-2026-11-13)
for PATCH fields, null-date immediate submission, acknowledgement and compatibility.
Deploy backend support before the updated clients. No schema or new sending path is
introduced; tests do not establish live platform publication.


## Quota admission before controlled execution (2026-11-13)

Previously a due Post/Reply could be claimed after its applicable quota was already
full, reaching the extension only to fail at `/start`. Controlled discovery now
uses existing quota policy and bucket-or-baseline accounting before creating the
execution. A full candidate stays queued without a new execution or quota hold;
other eligible accounts remain discoverable. OPTIONAL prechecks use the verified
actor without persisting a blocked original's binding.

The later atomic reservation remains mandatory for races and policy changes.
Original claim receipts, uncertain results, quota holds and client activity/history
remain intact. See [API ownership](multi-node-sending-api-ownership.md#quota-aware-controlled-claim-2026-11-13)
for scope, replay and deployment details.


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

### Queue capacity isolation from uncertain content (2026-11-16)

The quota service now returns expired UNKNOWN reservations at admission/reserve
and seeds new buckets consistently, reusing `uncertainWriterExpiredIn`. Prior
statements about retaining all historical HELD quota are superseded by the
policy in `organization-sending-modes.md`. Original content remains quarantined;
independent posts/replies still require account availability, actor verification,
mode admission and pacing. Late success records actual usage exactly once.

## Confirmed-success-only daily quota (2026-11-17)

The confirmed-success-only policy in postiz-app's `organization-sending-modes.md`
supersedes the earlier HELD/expiry-based quota admission notes above. Only
`confirmedUnits + requestedUnits` is checked against the daily limit; held/failed/
UNKNOWN attempts do not consume successful quota. Existing account occupancy,
pacing and content replay protection remain separate. Late successes are counted
once, including released historical reservations. No API, client capability or
schema changes; deploy the backend. Already-dispatched/late outcomes are recorded
truthfully and can exceed the limit before subsequent authorizations stop.


## Latest saved Reply draft consistency (2026-11-17)

Cross-entry verification exposed repeated creation without regeneration: SQL
`sendOrigin != AUTOMATION` does not match NULL, while human draft creation writes
NULL. Upsert now explicitly includes that legacy origin, preserving automation,
protocol and scope isolation. Its existing Serializable transaction/retry boundary
still covers lookup and writes. Human upsert and NEW detail select the last saved
working copy using the server-owned inputData._draftSavedAt key, with deterministic
creation/ID tie breaks. The Feed draft marker uses the identical selector,
independently from publication/link selection. Legacy records without save
provenance fall back to creation order. General metadata timestamps are ignored.
This fixes
new copies and supports pre-existing duplicates without deleting historical rows.

The website uses exact-ID PATCH for an existing original when saving/handing off
edited draft content, keeps the same root and enqueues only through the original
authorized path. The Awaiting review card defaults to saved content/settings;
old generated versions are available only by explicit history selection. Normal
generation, QUEUE editing, versioned coordinated editing, retries, account
identity, preflight, journal/permits and uncertain-result protections are retained.
Backend deployment is required for NULL upsert and latest-copy selection; the
website exact-ID path uses already-deployed PATCH support. No schema or historical
record rewrite/deletion is performed.

Verification: nullable-origin regression tests model SQL NULL comparison semantics
and require repeated edits to update the same record with no inserts. Read tests
cover last-save identity and unchanged publication links. The full permitted
backend suite reports 5828 passed, 4 existing scan-scoring failures, 112 skipped;
frozen apps/extension is excluded and external DB/Redis connections are disabled.
Production backend and frontend typechecks pass. Frontend draft/send focused
tests: 74 passed; full Node suite: 549 passed, 1 existing URL assertion failure.
Browser tests proved same Reply/Post IDs and four historical copies before/after
bidirectional edits, latest saved card/editor/Step 2 preview agreement, refresh
recovery, and original restoration. No platform send, regeneration, deletion or
direct database operation occurred. Live tests used exact-ID saves on the current
server; the new backend NULL lookup/latest-old-copy ordering remain pending deploy.

### Context review correction and deployment handoff

Review reproduced three problems in the superseded patch: Post.updatedAt could
promote an old draft after an error-only update; list/detail tie breaks differed;
and unconditional upsert ordering also changed automatic producers. The corrected
code separates content-save provenance from metadata by adding a server-owned key
to the existing inputData JSON. Only human DRAFT saves update it atomically with
the original content/settings; partial edits preserve omitted settings. The pure
latestDraft selector is reused for human upsert, NEW detail and the Feed marker.
Automatic QUEUE/coordinated DRAFT queries and payloads retain the pre-change
findFirst semantics. No general timestamp, mode, claim, authorization, quota,
audit evidence, UNKNOWN protection or automatic scheduling rule is repurposed.

Four context cases fail on the superseded source and pass on the corrected
isolated source. Tests additionally cover nullable origin reuse, pure selector
ties, malformed/legacy JSON, content-only saves, metadata-only failure updates,
automatic payload isolation and existing sending protections. Final working-tree
full suite: 5839 passed, 4 pre-existing scan-scoring failures, 112 skipped; frozen
apps/extension excluded and external DB/Redis disabled. Isolated selected-source
full suite: 5830 passed, the same 4 scoring failures, 112 skipped, plus the same
three pre-existing symlink-dependent frontend setup failures as the isolated
baseline. Production backend typecheck passed. Existing frontend draft/send
regressions: 74 passed. No migration, live database operation, platform send or
deployment was performed. Only the user deploys this revision; post-deployment
browser verification of the new save provenance remains outstanding.

## Signal Feed draft recovery (2026-11-17)

Previously saved human Reply drafts were excluded from the list's reply lookup,
and NEW opportunity details returned no reply. Reopening Generate Reply therefore
mounted an empty panel despite a saved DRAFT. The list now returns a separate
`draftReplyId` while preserving non-draft publication/link fields; NEW detail reads
return the original saved working copy. The website reuses Edit and loads detail
before mounting, awaits explicit-close saves and reports failures. Existing scoped
upsertDraft and all sending/account/UNKNOWN guards remain authoritative. This is a
read/display correction, not a release of queued account bindings or automatic
submission. Deploy backend before frontend; no migration or historical rewrite.

### Original draft editing and opportunity claim consistency

Live API diagnosis found a saved DRAFT and a different ERROR reply with a
FAILED_FINAL intent / NOT_SUBMITTED segment on one SCHEDULED opportunity. The
Awaiting review list correctly selected the DRAFT Post; opportunity detail
correctly selected the separate attempted reply. The website incorrectly mixed
that detail's settings with the DRAFT and called opportunity-level save-draft,
whose new-work gate correctly refused the already-claimed opportunity.

The correction reads and edits the clicked EngageSentReply by its original ID.
The existing PATCH route now permits safe original DRAFT content/settings edits
under its existing mode lock and conditional update, without enqueue, claim,
intent creation, state reset, sibling cleanup or workflow start. Original QUEUE
rescheduling and coordinated versioned editing remain unchanged; a DRAFT cannot
be rescheduled through the content-edit route. Claim/admission/UNKNOWN, deleted,
quarantined and confirmed-original protections remain enforced. The coarse
SCHEDULED claim is intentionally preserved, including when a sibling failed;
editing a private draft does not grant authority to send a second reply.

Deploy backend before the website's exact-ID draft-save callback. Old servers
reject the new DRAFT PATCH safely and the website keeps the editor open. No
database repair, deletion, cancellation, schema migration or historical replay
is required. Developer diagnostics attempted Prisma reads only after validating
the configured database name; connectivity was unavailable. Record-level live
evidence came from authenticated existing website GET responses, not a DB write.

Verification: 297 focused repository/safety cases passed (including 44 original
Reply safety cases). The updated safety suite against HEAD's original source in
an isolated source snapshot reproduced six failures; all 44 pass with the fix.
The final permitted full suite, with external DB/Redis connections disabled and
frozen apps/extension excluded, reported 5825 passed, 4 failed and 112 skipped.
The four failures remain the existing engage-scan-ingest scoring assertions.
Production backend typecheck and whitespace checks passed. Website checks report
25 draft regressions passed and 543 full-suite passes / 1 existing URL-assertion
failure; both typechecks passed. No production build, deployment or live business
mutation was performed. The website exact-ID GET was verified in Chrome; successful
DRAFT PATCH/reopen remains a post-deployment check.


### Review corrections for draft recovery (2026-11-17)

The opportunity route forwards its authenticated user to the existing sending
summary attachment used by normal Reply reads. Both summary locations are
returned unchanged, including queued, reserved, reconciling and confirmed
permissions and historical controlled work after handover. Legacy autonomous
records do not gain controlled account checks. Website close-save additionally
requires the original record to remain a DRAFT; autonomous queued records without
a summary cannot fall through to save-draft.

Platform removal remains a fact about a confirmed publication, not deletion of
the business record. Non-draft IDs and links are kept even when removedAt is set.
Only working-copy recovery excludes removed/deleted drafts; queued/published
detail excludes unrelated drafts. No state, claim, authorization, quota, retry,
account binding or audit evidence is mutated by these reads.

Review verification: 402 focused tests passed, with 0 failed/skipped. Eight
selected new regression cases fail against the original source and pass with
the patch. Full permitted tests (frozen apps/extension/** excluded; opt-in external
Redis/database/AI access disabled) reported 5795 passed, 4 failed and 97 skipped.
The same four unchanged scan-ingest failures reproduce with the original source.
Backend production tsconfig typecheck and frontend typecheck pass. Repository-wide
strict typecheck remains non-clean in unrelated tests. Deployment still requires
the confirmed environment/job and an isolated release scope; tests alone do not
prove live browser behavior or publication.

Isolated release verification: an original-HEAD source snapshot excluding the
frozen extension was tested before and after applying only the eight-file backend
patch. Baseline reported 5760 passed, 4 failed, 97 skipped; patched source reported
5776 passed, 4 failed, 97 skipped. The same three frontend setup suites also fail
to load dotenv through the shared dependency symlink in both snapshots; all failure
names match and no new failures were introduced. The isolated 402-test focused
suite, production backend tsconfig check and official `nest build` all passed.
No database migration, server restart or deployment has been executed; the target
environment/job still needs to be supplied.

## Preflight mode-lock contention (2026-11-17)

An observed X Reply stopped before opening its platform tab because segment
preflight exhausted immediate Serializable retries while rewriting the common
sending-mode Settings row as a lock (Prisma P2034). Claim and account verification had
succeeded; stop-confirmation correctly retained the original execution as
NOT_SUBMITTED/FAILED_FINAL. The browser's `tabs.create failed` label included the
preparation callback and did not mean Chrome rejected a tab creation request.

The root correction removes no-op Settings writes from normal guards, uses
compatible shared row locks for readers, and obtains exclusive write intent only
for the configuration row being mutated. The fixed system-before-organization
order remains. Normal CONTROLLED guards no longer read organization-wide blocker
statistics, which unnecessarily broadened Serializable read dependencies between
independent writes. Status and recovery still compute their full evidence.
Unchanged transition/reallocation maintenance markers do not create new row
versions. Preflight's existing bounded backoff handles residual real conflicts;
raw PostgreSQL serialization/deadlock errors use the same retry path.

Post/Reply, manual/automatic and autonomous admission reuse these guards. Actual
account occupancy, quota, identity, content CAS and mode-handover protections
remain. No platform call is inside a retried transaction, no uncertain content is
replayed, and historical failed records are unchanged. Deploy all backend and
orchestrator processes; old instances retain the conflicting no-op writes. No
schema or client change is required. Mock tests cover policy and query selection;
the opt-in disposable PostgreSQL suite verifies actual lock compatibility and
stale-snapshot retry. Neither test type proves live platform publication.

The follow-up review found the same no-op lock in account-preselection policy and
unnecessary full mode aggregates on plan/draft writes. Policy read/write locks now
reuse the shared/exclusive helper. Plan, Post and Reply writers consume locked
mode/transition metadata through `lockModeIn`; CONTROLLED avoids unrelated counts,
while autonomous/legacy safety checks and management projections remain complete.
Real PostgreSQL tests confirm independent policy readers/draft inserts proceed,
policy changes wait, and REQUIRED-to-OPTIONAL retains the tightening barrier for
old snapshots. These database-only changes do not retry historical platform sends.

Further verification uses 15 real PostgreSQL tests in a generated localhost
database, including same-receipt settlement/recovery races from AUTHORIZED and
UNKNOWN in both commit orders. The losing transaction retries after actual P2034
and rechecks the committed result; original receipt identity, quota metadata and
operator evidence remain preserved. Fixture creation is atomic, every fixture
table/type is checked before writing, and teardown owns only a successfully
created complete fixture. Failure cleanup and repeat initialization are tested.
The internal narrow `SendModeContext` type prevents admission callers from
depending on dashboard counts; reallocation validation remains in place. No
platform operation, state transition, public API or client behavior is changed.

## Paced X thread continuation

A controlled X Post thread retains its existing execution and account writer
while its untouched next segment waits for the current account pacing floor
and the next open write window. Only allowed write time after pacing counts
toward the segment's 30-minute preparation limit. Clock changes are handled in
UTC order. Starts with less than 30 seconds available stay pending. The next
write still obtains an independent permit after fresh account, revision, quota
and pacing checks. A valid confirmation advances the thread and the pacing
clock. A clean incomplete thread that misses its preparation window releases
the account and enters reconciliation. An expired permit still enters the
original UNKNOWN recovery path. AUTONOMOUS current-session sending, Engage
Reply, and older clients without native opt-in keep their existing paths.

### Attended review after upload lease expiry

When an authorized renewable upload loses its account lease, recovery retains the original UNKNOWN segment. After the cooldown, the review endpoint and attended confirmation recheck the same account, evidence, execution and lease conditions. A later upload deadline alone cannot block this confirmation. A verified absence records NOT_SUBMITTED on the original segment and FAILED_FINAL on the intent and execution. It never queues a retry. Fixed grants, ordinary stop receipts, autonomous sends and replies keep their existing checks.

### Attended continuation of an older X thread

The original browser can offer **Resume remaining parts** after the original
sender checks status and verifies the live thread on X. The backend reopens only an
old reconciled native X Post with confirmed receipts and an untouched suffix,
then reacquires the original account slot. The same manifest and segment loop
continue from the first pending part when its permit becomes eligible.


## Local video in the controlled queue

A YouTube local-video Post uses existing discovery, account admission, one segment and the original outcome journal. Discovery filters by the asset owner in the storage reference. A due post stays queued when that browser is offline. The execution has a bounded rolling occupancy lease during upload. When an updated extension verifies and reopens the original completed draft, it uses the same start route with `localVideoDraftResume: true`. Updated backends cap that new permit at three minutes, within the existing quota window. Existing permits keep their deadlines. A missing file stops before authorization, while an expired upload remains unconfirmed and can still receive an original-execution receipt.

An owner retry of a known YouTube video freezes its exact original execution and video ID in the existing intent and replacement execution context. Only clients that advertise the exact draft capability can claim this queued work, and start checks the source again. The original authenticated confirmation can cancel an untouched replacement reservation in the existing outcome transaction when Studio already saved the same video. The original quota and evidence are retained and settled once. See [the API contract](multi-node-sending-api-ownership.md#controlled-youtube-local-video-execution) for the request and rollout details.

A verified stop before final Save records the original draft or proof that attachment never started. Only an explicit user retry queues the same intent. An unconfirmed result requires acceptance of duplicate risk. Across platforms, confirmed Posts and Replies keep their platform intervals and other outcomes have a three-minute minimum. An active writer, existing confirmed cooldown, write window or quota can still delay admission. See [the API contract](multi-node-sending-api-ownership.md#explicit-owner-requested-retry-of-an-uncertain-post).

Moving a saved local-video draft to the queue requires Controlled mode, explicit visibility and an explicit made-for-kids choice. The configured mode stays Controlled while any local-video Post is queued or only reserved. Authorized uploads can finish through the original controlled drain.
