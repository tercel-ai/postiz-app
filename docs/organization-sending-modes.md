# Organization 发送模式

更新：2026-10-20。本文定义本次实现的模式、切换安全边界和 API。它取代旧设计中“环境变量开启后所有组织统一受控”的规则。两种模式均使用最新版插件。

## 产品行为

| 模式 | 用户体验 | 账号来源 |
| --- | --- | --- |
| AUTONOMOUS：插件自主发送 | 保留已有插件发送流程，不要求节点注册或受控许可 | 当前浏览器实际登录的账号；自主发送不核对社交账号 |
| CONTROLLED：多节点受控发送 | 后台冻结账号，由合格节点领取并验证，取得许可后提交 | 单条 Post/Reply 指定 → Project 默认 → 可选 Organization 全局默认 |
| PAUSED：受控发送暂停 | 停止新的受控发送，保留查询、结果上报和结算 | 保留已冻结账号和执行记录，不能退回自主流程重发 |

发送模式属于 **Organization**。同一组织的所有项目共用模式，Project 只管理平台/动作的默认账号。组织全局默认独立且可选，没有设置时解析结束于 Project。Post/Reply 不需要新增“继承默认”选项，未指定账号即由后台解析。

AUTONOMOUS 保留插件原有本地队列和业务租约，不使用 V1 的统一发送许可和受控提交日志。因此不能把自主模式宣传为具备与受控模式相同的多节点防重保证。已经领取或形成执行的受控任务不能转入自主队列重发；从未执行的任务只能通过明确交接转入。

默认未启用受控模式的组织使用 AUTONOMOUS。存在历史受控记录但没有显式模式的组织保守暂停，管理员需明确选择模式；不会因为本次升级自动释放历史保护。

REQUIRED / OPTIONAL 是 CONTROLLED 内部的账号预选政策：REQUIRED 要求入队前有账号；OPTIONAL 允许无账号任务入队等待，只有用户配置账号后，匹配的节点才能领取。两者都必须经过节点认证、身份验证、账号锁和配额结算，都不是自主发送的开关。

### 多账号模式的发送资格

以前的 OPTIONAL 规则允许第一个合格浏览器用自己的社交账号绑定未指定账号的任务。当前规则取代这一行为。POST 和 REPLY 按各自的平台与动作独立解析，优先使用逐条明确指定的账号，其次是项目默认账号、组织默认账号。没有设置时不发放执行任务。首次绑定必须与当前有效默认账号一致，并保留实际来源和版本。

继承的旧账号与当前默认账号不符或默认账号被清空且无上级默认时，保留原任务和账号，不切换账号发送。变更有效默认账号的保存事务会对受影响任务使用现有 PRESELECTION_REQUIRED 标记，恢复旧默认值也不能解除。首次领取、重放和授权会再次校验，需在原任务重新选择账号。已有历史交接记录但缺乏逐条选择证据时同样要求确认。内容修改或模式交接不能将继承的账号升级为逐条指定。已授权的提交、部分成功的线程、待确认结果和历史回执按原路径收尾。自主模式不变。

排队任务撤回为草稿时，如果没有明确选择另一个发送账号，会标记为待确认。草稿期间更改默认账号也会记录待确认。历史交接若无法证明用户逐条选过账号，需重新选择，无需依赖存在一份已完成交接回执。普通创建和回复入队回执只用于请求去重。显式账号需要与原任务匹配的选择证据。切换到自主模式前，后端会用领取时相同的规则重新检查原任务。即使尚未写入待确认标记，账号不符或选择证据缺失的旧任务也会保留在受控收尾，禁止自主发送。旧插件的领取租约到期不会清除发送结果的不确定性，没有经过验证的停发证据时不能重新执行。

旧版帖子和回复缺少逐条选择标记时，只有原帖和任务的组织、项目、账号、任务标识和内容版本一致，路由版本均为 0，账号选择与来源均为 EXPLICIT 且已解析，并且当前 CONTROLLED 配置最后更新时间早于原帖创建时间、原帖创建时间不晚于任务创建时间，才能按原始明确选择继续执行。已标记待确认的任务不适用该规则。历史交接或证据不足的任务需在原任务重新选定账号。编辑时沿用已核实的明确选择会保留其证据。

手动指定账号的受控原帖如有 UNKNOWN 记录，切换模式后缺少逐条选择证据时，可在插件的发布记录中检查状态。服务端允许时，用户可通过重试明确确认原账号及重复发布风险。已入队但被拦截的重试只补充同一账号的选择证据，保留原执行、回执、发送时间和频控。同步账号、切换模式、轮询和升级均不会自动解除拦截。已有发布线索时，先由插件核实原执行对应的平台记录。账号一致只满足账号检查，发布线索仍由原执行的核实流程处理。参见[原帖重试协议](multi-node-sending-api-ownership.md#explicit-owner-requested-retry-of-an-uncertain-post)。

自主模式的显式重试也检查原浏览器执行回执。已存作品链接或 ID 的原帖需要先核实。迟到的发布回执继续保护原帖，其他帖子仍按自主模式的现有准入和频控执行。

## 用户实际操作

1. 只需要当前浏览器账号发送：未启用受控的新组织无需设置，保留 AUTONOMOUS。
2. 需要多节点：系统管理员先开放系统能力；组织管理员在最新版插件 Options 的 Organization sending mode 中选择 **Use controlled sending**。
3. 插件自动使用已有 Node ID 注册并上报当前平台账号。Options 的 **Check / retry node registration** 显示 HTTP 状态和错误码；失败时排查该错误，不自动转自主发送。
4. 设置 Project 默认账号，或在单条 Post/Reply 指定账号。Organization 全局默认可不设置。REQUIRED 下没有可解析账号会要求补选；OPTIONAL 下任务等待选定账号。仅有历史关联、项目分配或浏览器登录均不能授权发送。
5. 需要退回自主发送：由管理员点击 **Use autonomous sending**，再查看 `controlledDrain` 的收尾进度和问题。不能安全交接的任务继续保留保护；不通过关闭系统能力强行降级。

aisee-app 的 Organization 模式入口和业务页面接入仍需前端按文档实现；本次已提供后端 API 和插件 Options 入口。

## 系统能力与组织选择

系统设置 `sending.account_bound_enabled` 只控制是否开放受控能力：

1. 环境变量 `ACCOUNT_BOUND_SENDING_ENABLED=false` 是紧急停止覆盖，Settings 不能绕过。
2. 存在有效的系统 Settings 时采用其 `enabled`。
3. 没有该设置时，以环境变量 `ACCOUNT_BOUND_SENDING_ENABLED=true` 为兼容默认；未设置时为 false。

系统开启不代表所有组织启用。系统关闭时，自主组织仍走自主流程；已选择 CONTROLLED 的组织进入 PAUSED，不自动降级。环境变量修改需要重启相关进程；Settings 保存后由后台读取，不依赖进程内永久缓存。

```mermaid
flowchart TD
  A[已认证用户和组织] --> B{组织选择}
  B -->|AUTONOMOUS| C[插件自主发送]
  B -->|CONTROLLED| D{系统能力开放}
  B -->|未配置且存在受控历史| P[PAUSED]
  D -->|否| P
  D -->|是| E[单条指定 → Project 默认 → 可选 Organization 默认]
  E --> F{解析到账号}
  F -->|是| G[冻结账号和内容]
  F -->|否且 REQUIRED| H[要求配置账号]
  F -->|否且 OPTIONAL| I[等待用户指定账号或设置有效默认账号]
  G --> J[唯一领取 → 验证 → 许可 → 提交 → 幂等结算]
  I --> J
  P --> K[只保留恢复查询、结果上报和结算]
```

## 安全切换

模式切换是管理员操作，不由“项目没配置账号”、注册失败、网络错误或节点离线触发。

模式变更、任务入队、节点领取与提交授权共享组织模式事务锁，并使用现有 Serializable 重试机制。正常校验对系统和组织 Settings 行取得 `FOR SHARE`；组织配置修改按“系统 SHARE → 组织 UPDATE”顺序取得锁，系统能力修改取得系统 UPDATE。只读校验不再把原值写回作为锁；不同发送的共享锁可以共存，配置修改仍与读者互斥。事务快照早于真实配置修改时，PostgreSQL 拒绝过期行锁，整笔事务重新读取并校验。读取模式之后再在另一个事务无条件授权，不能满足并发保护要求。

模式修订也参与受控配额桶标识。自主期间可能产生新的 PUBLISHED 记录，重新开启受控时必须重新建立同一时间窗的配额基线，同时计入此前受控确认记录、自主发送记录和仍需保护的历史预留。切换模式、反复保存同一模式都不会重置当天额度；历史预留仍按原账本幂等结算。自主发送若没有可确认的账号归属，其已发送记录会保守计入相同平台的账号配额，不能把身份不明确当作零用量。

没有独立 Post 记录的线程补尾、自动评论/转发等自主写入，按一次性执行回执计入账号额度，以确认时间归属时间窗。只有已核实行为的提供方方法才记录确定的写入类型和数量；无法确认实际写入量的方法，或缺少可信确认时间的旧回执，会返回 `SEND_QUOTA_BASELINE_UNRESOLVED`，暂停该账号的新受控授权，避免将未知用量当作零。已有 PUBLISHED Post 的主帖和普通评论不重复计入回执用量。

| 方向 | 必须满足的条件 |
| --- | --- |
| 自主 → 受控 | 身份、修订和系统能力校验通过后立即生效；旧自主任务以 legacyDrain 独立收尾，未开始的队列按原账号和日期分配受控执行。 |
| 受控 → 自主 | 身份和修订校验通过后立即生效；从未执行且账号明确的队列转交自主，旧受控执行及未知结果通过 controlledDrain 独立收尾。 |
| 系统关闭 | 已受控组织暂停新工作；允许迟到结果继续结算，不清理未知结果或账号锁。 |

新模式与任务收尾独立提交。旧后台可能仍返回 HTTP 409 `SEND_MODE_SWITCH_UNSAFE`；新后台不再要求等完整组织队列结束才能反向切换。系统不取消已领取任务、不清锁、不退款、不复制任务，也不声称超时意味着平台没有提交。

### 队列和正在发送的帖子

- **AUTONOMOUS → CONTROLLED**：尚未开始的旧 `QUEUE` 帖子进入重新分配流程，按原账号和日期转入受控发送。已经开始的帖子、存在自主发送凭证的工作，以及已开始 thread 的相关段落保留原执行路径，通过 `legacyDrain` 收尾或等待结果核实。重新分配可能因账号、项目或绑定等问题受阻；通过 `GET /sending/mode` 的 `reallocation.remainingCount`、`blockedCount` 和 `issues` 查看进度及原因。
- **CONTROLLED → AUTONOMOUS**：没有执行历史、账号信息完整且满足安全交接条件的草稿和队列帖子转入自主路径；原 Intent 标记为 `HANDED_OVER`，Post 保留账号、内容和日期。已有执行历史的任务保留原受控路径。无法安全交接的任务继续受保护，原因见 `controlledDrain.issues`；例如插件发送的 LinkedIn 公司账号队列暂不支持交接。

插件的发送如果已取得后端许可，模式切换不会主动中断该次发送；插件继续执行并上报结果。反向切换后，插件会恢复本地保存的受控执行记录和待上报结果；收尾期间不领取全新的普通受控任务，未完成的领取请求可按原请求恢复。如果切换先于发送许可发生，新的发送可能被拒绝或延后，实际结果以准入和授权检查为准。

平台请求发出后若插件、网络或平台响应中断，结果可能为 `UNKNOWN`。不能仅凭异常或超时判断未发送，也不能直接重发；先停止原执行器并核查平台事实，再通过已有对账流程处理。

安全退回自主模式只影响后续自主业务。原受控内容的 Intent、提交日志、平台结果和配额流水永久保留；不能通过旧回调、变更账号、改写 Post 或重新排队绕过原内容保护。UNKNOWN 必须核查并走已有对账，不可当失败重发。

已经标记为 V1、尚未形成 Intent 的未提交草稿可交接到自主流程。队列只有能保留明确原账号且不存在领取/发送事实时才交接；其余保留原记录并在 controlledDrain.issues 说明原因，不能直接修改数据库抹掉保护。

自主流程中的历史 OAuth 自动转发、内部插件动作和线程补尾同样可能写入社交账号。它们在平台调用前使用现有 SendMutationReceipt 登记一次性执行权，与组织切换共享模式锁；平台调用在事务外执行，不放进会重试的数据库事务。确认结果回写回执，崩溃、异常或结果不明保留阻塞。相同业务动作的重试不会再次调用平台。此处复用回执表，不新增表。

插件接收到明确、匹配当前用户/组织的 AUTONOMOUS 授权后，才可进入自主流程。旧协议、请求失败或缺少字段不能解除本机的受控保护；本地尚有受控执行日志时，先恢复/上报，不能将其转入自主队列。

历史自主动作结果不明时，由组织管理员先停止原执行器、确认没有尚待提交的请求，再核查平台事实。专用查询/人工核查接口位于 `/sending/mode/autonomous-effects`；人工结论只解除切换阻塞，不重新授予同一动作发送权。NOT_SUBMITTED 也不自动重试。人工确认依赖操作人员提供真实证据，系统不能通过等待超时证明平台没有提交。

## 组织 API

沿用现有鉴权和 Organization 上下文，不能通过请求体指定其他组织。

```http
GET /sending/mode
```

返回模式状态、当前修订、系统能力和是否允许自主发送。`canManage` 用于前端显隐；服务端仍独立校验保存权限。最终字段以实现返回为准。

```json
{
  "organizationId": "organization-id",
  "userId": "current-user-id",
  "mode": "AUTONOMOUS",
  "configuredMode": null,
  "revision": 0,
  "systemEnabled": true,
  "systemRevision": 1,
  "autonomousAllowed": true,
  "canManage": true,
  "blockers": {
    "legacyQueuedPosts": 0, "legacyReplyDrafts": 0, "legacyClaims": 0,
    "controlledPendingPosts": 0, "nonterminalIntents": 0, "activeExecutions": 0,
    "uncertainSegments": 0, "heldQuotaReservations": 0, "accountLocks": 0,
    "autonomousEffects": 0
  }
}
```

```http
POST /sending/mode
Content-Type: application/json
```

```json
{
  "mode": "CONTROLLED",
  "expectedOrganizationId": "organization-id",
  "expectedUserId": "current-user-id",
  "expectedRevision": 0,
  "requestId": "one-stable-id-for-this-switch"
}
```

仅当前组织的有效 ADMIN/SUPERADMIN 可修改。一次操作固定 requestId 和请求体，网络重试复用；改变选择应新建 requestId。expectedRevision、expectedOrganizationId 和 expectedUserId 来自 GET；身份/组织变化返回 SEND_OWNER_CHANGED，版本过期则刷新并让用户重新决定，不能自动覆盖。这里版本保护的是整个组织的发送安全状态，不是普通默认账号表单。

相同 requestId 的重试读取已有回执；不同内容复用 requestId 被拒绝。模式版本冲突、权限不足、系统能力未开放和切换阻塞均应展示实际错误，不把失败展示为切换成功。

保存回执描述该次操作当时的结果。成功后必须重新 GET 当前模式，不能用旧回执覆盖后续修改。切换组织/用户后丢弃旧表单；不自动将旧操作重试到新身份。

### 历史自主平台写入的人工核查

```http
GET /sending/mode/autonomous-effects
POST /sending/mode/autonomous-effects/:id/resolve
```

仅当前组织 ADMIN/SUPERADMIN 可用。查询返回 `{ organizationId, userId, items }`，每项包含回执 id、动作、integrationId、状态、版本和创建时间及允许公开的业务资源标识；不返回凭据、请求原文或内部哈希。一次最多列出 100 项，处理后再次查询。

```json
{
  "decision": "NOT_SUBMITTED",
  "expectedRevision": 2,
  "expectedOrganizationId": "organization-id",
  "expectedUserId": "current-user-id",
  "requestId": "stable-resolution-id",
  "executorStopped": true,
  "noPendingSubmit": true,
  "evidence": "Stopped the original worker and checked the platform record."
}
```

decision 只允许 CONFIRMED / NOT_SUBMITTED。必须实际停止原执行器并核查平台事实，再提交真实证据（非空，最多 2000 字符）；这些字段是操作人员的确认，不是系统自动证明。处理使用版本 CAS 和幂等回执，不清除审计历史。NOT_SUBMITTED 不授权自动重试；人工 CONFIRMED 若没有原调用缓存结果，也不会重新调用平台“补结果”。业务 Post 状态和配额仍走各自既有结算入口，不由该接口猜测或直接修改。

历史服务端 OAuth 平台写入若抛出异常（包括 refresh_token 错误），保守进入 UNKNOWN。一次调用可能已完成部分提交，不能仅凭异常自动刷新令牌后重发整个动作；应先重新授权并核查结果。最新版插件的自主执行路径不经过这层 OAuth 包装。

## 系统管理 API

系统管理员使用专用类型校验接口，普通 Settings 写入不能绕过安全规则：

```http
GET /admin/settings/sending.account_bound_enabled
POST /admin/settings/sending.account_bound_enabled
```

```json
{
  "enabled": true,
  "expectedRevision": 0,
  "requestId": "one-stable-system-setting-id"
}
```

GET/保存返回 `{ key, value: { enabled, revision }, effectiveEnabled, environmentOverride }`，`environmentOverride="DISABLED"` 表示环境变量强制关闭。支持保留的 PUT 别名。环境变量强制 false 时返回的有效能力仍为关闭；不能仅凭存储值展示“受控已可用”。

## 插件和前端接入

`GET /extension/send-protocol` 保留原协议字段，增加组织模式投影：`sendingMode`、`modeRevision`、`autonomousAllowed`。自主模式返回 LEGACY 协议，表示调用现有自主执行路径，不表示使用旧版插件。暂停状态不能作为允许自主发送的信号。

Project/Post/Reply 继续使用 `GET /projects/:projectId/sending-context` 获取模式、默认账号与节点列表。读取失败必须显示错误。aisee-app 在 Organization 设置提供两个模式选择；无需新增个人开关或 Project 模式开关。默认账号、账号列表和 Reply 选择的详细改动见 [前端接入指南](../../aisee-app/docs/aisee-app-multi-node-integration.md)。

诊断按钮使用带 `x-extension-node-id`、`x-extension-node-token` 和 `x-extension-protocol-version: ACCOUNT_BOUND_V1` 的 `GET /extension/nodes/current` 核验当前凭据；返回仅含 `nodeId`、`organizationId`、`registeredByUserId`、`status`。该接口不重建或轮换凭据，不受注册回执十分钟恢复期限影响；撤销节点、错误凭据或身份归属不符不能显示注册成功。

插件 Options 显示当前组织模式及注册诊断。诊断仅包含 HTTP 状态和允许公开的错误码，不能展示 nodeToken、JWT、请求头或密钥。切换后重新读取后台模式，不能仅通过本地开关改变发送行为。

## 部署和验收

复用 Settings、SendMutationReceipt 和现有发送/配额记录，本次模式配置不新增表。已有受控发送依赖的迁移仍由用户或部署流水线应用；本次不连接数据库、不执行 SQL。

本版本的模式判定需要检查既有发送、执行、回执和配额表，因此部署前必须具备这些表，即使组织保留自主模式也一样。缺表或读取失败会报错，不推测为“从未受控”并放行发送。

部署后构建并重启 backend 和 orchestrator，更新独立插件。Settings 不会替代插件所需的稳定凭据密钥。先确认组织模式，再开启受控能力并清理切换阻塞。旧浏览器插件本地自主队列无法由服务器完全观测，升级前需停止旧执行并结清；不应混跑可绕过新授权的旧程序。

必须验证：默认自主、显式受控、系统暂停、权限和组织隔离、模式写入幂等、并发切换/领取/授权、迟到回调、UNKNOWN 不重发、配额只结算一次、本机日志恢复，以及注册失败不降级。

本次验证结果、逐项测试对应和未覆盖的真实环境边界见 [验收记录](../planning/organization-sending-modes/verification.md)。


### Single account browser dispatch

发帖和自动回复只领取没有未结清领取记录的任务。待重新选择账号的旧任务也会从派发结果中排除，旧版插件同样拿不到。领取时间仍保留用于节奏控制和排查。租约过期、浏览器退出或网络超时都不能证明原执行已停止或平台未收到请求。原领取记录保留到结果结算或现有恢复流程确认可释放。回复只有在匹配原领取记录的浏览器回执确定未提交、且没有其他未结清或已确认结果时才由现有结算流程释放。历史未结清任务需要沿原记录核查。

## Historical saved reply ownership recovery

`GET /sending/mode/autonomous-effects` lists only `AUTHORIZED` and `UNKNOWN`
effects. An empty list does not exclude a held historical claim, captured mode
ownership, or a terminal `CONFIRMED` receipt. Replaying an acknowledged
`NOT_SUBMITTED` browser outcome does not invent a missing historical claim binding.

Organization administrators can inspect one saved reply with:

```http
GET /sending/mode/replies/:sentReplyId/legacy-recovery
```

This organization-scoped diagnostic includes all related receipt statuses and
revisions, safe claim-binding classifications (`MISSING`, `MATCH`, `CHANGED`),
claim time, captured ownership, blocking Post IDs, eligibility reasons, and an
opaque `recoveryRevision`. It does not expose lease tokens, request hashes,
credentials, or reply content. It is an organization-level reconciliation read;
normal project access and activation checks still apply to any subsequent send.

Only after checking the actual platform and stopping all original executors may
an administrator submit:

```http
POST /sending/mode/replies/:sentReplyId/legacy-recovery
Content-Type: application/json

{
  "expectedOrganizationId": "authenticated-organization",
  "expectedUserId": "acting-administrator",
  "requestId": "new-unique-recovery-request",
  "expectedRecoveryRevision": "opaque-revision-from-the-diagnostic",
  "executorStopped": true,
  "noPendingSubmit": true,
  "replyAbsent": true,
  "evidence": "Actual executor-stop and platform-verification evidence"
}
```

These flags are human attestations, not conclusions inferred from an old error,
missing reply URL, elapsed time, or a local journal. The original browser owner
may differ from the acting organization administrator. Node credentials do not
grant administrator authority.

Recovery is restricted to one nonrecurring legacy Engage root in `DRAFT` or
`QUEUE`, with no children, publication evidence, removal, controlled intent, or
API publication method. At least one matching single-reply browser receipt is
required, and every related receipt must be `NOT_SUBMITTED`. Confirmed or
uncertain receipts remain blocked. The opportunity must still be `NEW` or
`AUTO_QUEUED`; expired, dismissed, replied, and separately scheduled opportunities
are not reopened by this operation.

The server rechecks the complete snapshot under the organization mode lock,
requires configured controlled mode, and uses compare-and-set for the current
claim and captured ownership. A change returns `LEGACY_REPLY_RECOVERY_CHANGED`.
Only the selected claim and matching captured ID/occurrence entry are cleared;
activity time, mode revision, unrelated tasks, opportunity status, content, and
original receipts remain intact. The existing mutation-receipt table records a
separate idempotent audit with administrator identity, evidence, proof receipt
IDs, and an opaque claim fingerprint. It never fabricates a historical binding.

Success returns `nextAction: CHECK_REPLY_STATUS`. Re-read the normal reply status
and use ordinary Retry only when its current actions allow sending. Recovery
does not enqueue, claim a controlled execution, reserve quota, or post a comment.

### Historical task quarantine versus writer occupancy

In configured `CONTROLLED` mode, an old standalone, nonrecurring Engage browser
reply does not occupy the platform writer once every associated browser COMMENT
receipt proves `NOT_SUBMITTED` for that same post, platform and single occurrence.
At least one proof must match the current lease binding; historical unbound
receipts must have been admitted at or after the current claim time. Missing
claim/admission timestamps or proof predating a newer claim do not qualify.
Threads, API work, publication evidence and any `AUTHORIZED`, `UNKNOWN` or
`CONFIRMED` receipt retain their existing guards. Elapsed time is never used as
proof of non-submission or to expire an unbounded legacy browser grant.

This is an occupancy decision only: the old claim, captured ownership, receipt
history and activity time remain unchanged. The old reply remains quarantined
and cannot be adopted into a new controlled intent without its existing recovery
checks. Fresh legacy browser admission is denied in controlled mode, and replay
of a terminal receipt returns `admitted: false`. Independent new controlled work
can proceed through discovery, reservation and final authorization without an
administrator clearing the historical reply first. The legacy-drain attention
count may therefore remain nonzero without blocking independent sends.

This correction uses the existing indexed receipt and Post facts, with one
batched child lookup to exclude threads. It adds no schema, backfill, endpoint,
status or client protocol field. Reverting the code restores conservative
occupancy without losing any historical records. It deliberately does not clear
claims or reopen old content, which would require the stronger administrator
attestations described above.

### Design decisions: historical recovery API

- Necessity: the historical incident has settled browser non-submissions but
  remains blocked after outcome replay. The existing pending-effect inventory
  omits the facts required to diagnose it and offers no audited historical-claim
  reconciliation. One scoped GET/POST resource provides inspection and a guarded
  administrator action without a separate retry queue or schema.
- Scale: this is an explicit, infrequent administrator action. It reuses the
  existing organization receipt scan and the exact legacy-blocker calculation;
  it is not added to periodic status polling. Reply lookup uses existing IDs and
  organization constraints. The existing legacy scan bound remains in force.
- Volatility: historical fields remain compatible. New proof and audit data use
  the existing JSON receipt representation, keeping schema and legacy outcomes
  unchanged.
- Migration and rollback: no schema migration, data backfill, or live database
  repair script is needed. Deploying code adds the resource; reverting code
  preserves audits and leaves unresolved ownership protected.
- External contract: both routes and their DTO are additive. Existing status,
  enqueue, settlement, and administrator-resolution contracts are unchanged.
  Snapshot revisions cover stable, sorted durable facts and reject stale repair.
- Cheaper alternative: replaying existing outcomes is already supported and was
  attempted successfully, but cannot release unbound or uncaptured historical
  ownership. Broadly clearing claims or reopening opportunities would discard
  required evidence; a dedicated guarded administrator action is the smaller
  safe repair.

## 反向交接执行边界（2026-10-23）

`controlledDrain` 是 Settings 内的版本化收尾快照，记录切换前非终态 Intent ID、请求者和核实问题。它只授权原执行续期、身份预检和最终发送；不授予新受控入队或新领取。回执、身份、租约、fencingVersion、策略、项目激活和配额校验仍有效。后台每 15 秒清理已完成收尾，清理不递增模式修订。

从未形成执行且符合交接条件的浏览器 Intent 转为终态 `HANDED_OVER` 并解除 Post 的 V1 执行绑定，保留审计、原内容、线程、来源和日期。浏览器交接使用 `accountSelectionMode=CURRENT_SESSION`，由当前浏览器实际登录账号发送，不再要求匹配原受控绑定；旧绑定证据保留供审计。`Post.sendTarget` 保留 `handoverMode=AUTONOMOUS` 及交接语义。再次切受控会经过原入队校验后复用该 Intent。CURRENT_SESSION 浏览器交接不要求账号验证声明；历史仍绑定账号的交接合同保留 `HANDOVER_EXTENSION_UPGRADE_REQUIRED`，新客户端不得绕过。API 任务和不支持的公司身份保持各自的交接边界。

LinkedIn 公司账号的 `EXTENSION` 队列和未绑定 Intent 的草稿暂不交接自主执行，保留原受控绑定并在 `controlledDrain.issues` 返回 `HANDOVER_LINKEDIN_COMPANY_UNSUPPORTED`，直到自主执行器支持公司身份；公司账号的 API 路径和个人 LinkedIn 交接保持原有行为。

新自主写入仍登记一次性回执。活跃受控执行及未到期提交许可按 canonical account 保护；浏览器写入按平台族保护。已经处于 RECONCILING、持有 UNKNOWN 且全部相关 AUTHORIZED/UNKNOWN 提交许可具有明确且已结束的 submitBefore 时，正常领取和授权链路可以按原 owner 与 revision 比较清除账号写入占用；原 Intent、UNKNOWN、HELD 配额及防重保护保持不变，迟到结果不能清除新 owner。没有有效到期证明、仍在 SENDING/RESERVED 或被隔离的账号保持保护。先前自主收尾的事实在再次反向切换后仍保留，不能借反复切换发送同一内容。无数据库结构变更，无直接数据库写入或部署操作。

## Automation continuity and recovery (2026-10-27)

Changing sending mode changes execution transport, not the existing automation settings. Entering CONTROLLED initializes missing POST/REPLY policy owners from the authenticated organization administrator in the same mode transaction. Existing owners, platform accounts, schedules, content, feature switches, and quota ledgers remain unchanged. No task is dispatched by initialization.

The mode reconciler repairs earlier CONTROLLED cutovers before reallocating old queues. It uses the original administrator from the persisted reallocation/legacy-drain marker, or a CONTROLLED mode receipt matching the current revision. It never picks an arbitrary organization member, overwrites an existing policy owner, or restores a revoked administrator's authority. Organizations lacking valid provenance remain blocked and require an explicit administrator configuration save.

`GET /engage/reply-queue-status` optionally includes `blockedReason` per row: `AUTOMATION_POLICY_OWNER_REQUIRED`, `SEND_POLICY_OWNER_UNAVAILABLE`, or `AUTOMATION_OWNER_CHECK_FAILED`. These are execution holds even when pacing permits sending. The extension names the hold; the driver logs it once per project instead of silently skipping every platform. Older clients may ignore the additive field.

Reallocation preserves structured project-validation codes (`PROJECT_NOT_FOUND`, `PROJECT_INACTIVE`, `PROJECT_VALIDATION_UNAVAILABLE`) rather than reducing them to `SEND_MODE_REALLOCATION_FAILED`. Failed roots remain saved with their original project, account, content, and date. A missing or inaccessible project needs an explicit ownership/content decision; a deactivated project needs reactivation to send again; a temporary lookup failure can retry. Other valid projects continue independently. Raw provider errors are never exposed as public issue codes.

### Withdrawing blocked legacy schedules

The existing `POST /posts` route with `type: "draft"` withdraws an unsubmitted legacy root and its full thread. It uses the normal post payload and acknowledgement array, including the original root/segment IDs, group, project, content, account, settings, media and date. Draft edits are saved normally; withdrawal clears recurrence and creates no send intent or execution. There is no separate cancellation route.

The route retains organization/project ownership validation. The post service requires an active project for new drafts and sending. An inactive project permits only existing saved legacy content: the repository checks active organization membership, the unchanged project/group/root and the complete ordered thread inside the shared sending-mode transaction. Missing or additional segments cannot turn withdrawal into new content creation. Unchanged inherited account selection is preserved without a route-clear mutation. The existing request ID and mutation-receipt storage make acknowledged/interrupted withdrawals and matching withdrawals from independent dialogs safe. Replays recheck membership, the whole chain, content and route revisions; they do not restore recurrence or clean up sibling roots. No new HTTP parameter or schema is introduced.

Coordinated intents, unknown execution protocols, published/failed/deleted roots, claimed work, publication evidence, and legacy drain/quarantine ownership reject withdrawal. Guarded writes compare every segment against claim/submission markers; a concurrent conflict rolls back the entire thread. Independent sibling roots in the same group are preserved. The existing Move to Drafts action submits the normal draft payload only for QUEUE summaries with an explicitly null sendIntentId and verifies the returned original root before showing success. Withdrawal removes the root from subsequent reallocation scans. Deploy the backend safeguards before the updated frontend; source verification does not cancel a live schedule.

## Historical calendar thread archival and platform administration

Controlled mode can coexist with legacyDrain. It preserves historical ownership,
not a lease timer. The October 2026 incident contained 14 captured calendar posts:
three deleted X continuations with publication evidence, ten X draft continuations,
and one deleted Reddit task with a claim, with no autonomous effect receipts.
The snapshot cannot identify the earlier callback, deletion, or migration that
created these inconsistencies. A missing calendar recovery workflow allowed them
to block new account/platform writes indefinitely. Age and deletion alone are
not proof that an executor stopped or that content was never published.

GET /sending/mode still supplies bounded legacyDrain.recoveryPosts, missingPostIds,
and recoveryPostsTruncated to existing organization clients. Calendar recovery is
exclusively a platform-administration operation. Its former organization routes
/sending/mode/legacy-posts/:id/recovery have been removed. Existing original-owner
and organization-admin Engage reply recovery endpoints remain unchanged.

Platform administrator routes:

```http
GET /admin/organizations/:organizationId/sending-mode
GET /admin/organizations/:organizationId/sending-mode/legacy-posts/:postId/recovery
POST /admin/organizations/:organizationId/sending-mode/legacy-posts/:postId/recovery
```

The controller uses @SuperAdmin(). The service independently verifies that the
acting User has isSuperAdmin=true and activated=true and that the target organization
exists. No membership in the target organization is required. The target comes
from the URL, not showorg or the administrator's personal organization. A plain
organization ADMIN/SUPERADMIN membership is not platform administrator authority.

Inspection walks the entire connected calendar thread within the target
organization, including deleted/published ancestors, bounded to 500 posts. It
returns safe post summaries, canResolve, reasons, and recoveryRevision. Tokens,
publication URLs, and content are not exposed. Missing parents, controlled thread
members, non-calendar content, unresolved receipts, and no legacy ownership all
prevent archival.

After stopping all original executors for the affected platform and confirming
there is no pending submission, the platform administrator can POST:

```json
{
  "expectedOrganizationId": "target-organization-from-the-URL",
  "expectedUserId": "authenticated-platform-administrator-id",
  "requestId": "new-unique-recovery-request",
  "expectedRecoveryRevision": "revision-from-the-current-inspection",
  "executorStopped": true,
  "noPendingSubmit": true,
  "evidence": "Actual executor-stop evidence and why this thread is being retired"
}
```

These flags are explicit attestations. Recovery soft-deletes non-published thread
members as DRAFT with executionProtocol=LEGACY_QUARANTINED, clears release IDs, and
removes reviewed captured ownership. Published members, publication URLs, claim
timestamps, and existing receipt evidence remain intact. The transaction records
the platform administrator, evidence, prior states, and claim fingerprints in
SendMutationReceipt. Identical request replay is idempotent; changed snapshots or
changed bodies using an existing request ID conflict.

Archived content is excluded from active legacy writer detection and blocked at
autonomous authorization and controlled enqueue, including after a later mode
switch or accidental restoration of a deletion flag. It is never scheduled again.
AUTHORIZED/UNKNOWN receipts require their existing resolution workflow first.
The reconciliation worker checks completion every 15 seconds. Mode completion
does not prove that a new reply was sent; verify a fresh claim separately.

### Token-free service recovery script

Use scripts/recover-legacy-calendar.ts from this repository. It creates only a
Prisma client and SendModeService, not a full Nest application, so background
workers/timers are not started. It calls the same service and transaction logic as
the admin routes. No HTTP token, deployed backend, raw SQL, or schema migration is
needed. It uses the local DATABASE_URL (environment overrides the repository .env)
and derives its database name from the validated DATABASE_URL. Before any invocation, verify
the actual connection target, then supply --database-verified.

The operator must be trusted to run maintenance using local database credentials.
The script automatically records the operating-system user and hostname as a
MAINTENANCE actor; it never selects, creates, or impersonates a business User.
No --admin-user-id parameter is required or accepted. Dedicated maintenance methods
are not exposed by any HTTP controller. HTTP recovery still checks an enabled
platform superadmin. Local maintenance receipts are stored atomically with archival
under the reserved sending.maintenance-recovery: Settings prefix, without a User
foreign key. Generic Settings writes and deletion cannot edit these receipts.

Preparation performs reads only:

```bash
pnpm exec ts-node --project scripts/tsconfig.json scripts/recover-legacy-calendar.ts \
  --database-verified
```

It saves legacy-calendar-maintenance-plan.json, fixed to the reported organization and
these five thread seeds:

- cmmx3xtrr0001qm9v1xe367c2
- cmtjwxswz0003qma4zktadhdr
- cmtjy4sff0001qmtwdqu3e98x
- cmtjy7l8s0005qmtwqgdmyfiv
- cmtl6v2ku000uqm38heofs35v

Review all members, including any ancestors outside the original 14-item inventory.
After confirming every thread is eligible and completing the actual executor-stop
checks, put the evidence in a local text file and run:

```bash
pnpm exec ts-node --project scripts/tsconfig.json scripts/recover-legacy-calendar.ts \
  --database-verified \
  --apply --executors-stopped --no-pending-submit --evidence-file evidence.txt
```

The version-3 plan binds the target database connection fingerprint and maintenance
actor key (operating-system user and host). Earlier API or user-based service plans
cannot be reused. Each thread is
inspected again immediately before mutation; only the organization snapshot revision
may differ after an earlier archival. Thread, content summary, or receipt changes
require a new review. The companion .journal.json persists the exact mutation
before calling the service. After an uncertain result, keep plan and journal and
rerun the same command to replay its original request ID. Never discard an uncertain
journal merely to bypass a conflict.

The old scripts/recover-legacy-calendar-api.ts name is a compatibility launcher for
the same token-free service runner. It no longer accepts --api-base or uses
POSTIZ_API_TOKEN. Read-only diagnose-engage-org.ts and diagnose-legacy-send-block.ts
share the same connection guard. Agents prepare these artifacts; recovery is run
by the user or through the project's own operational pipeline, never by an agent
writing directly to the database.

The maintenance runner checks `configuredMode=CONTROLLED`, not the effective
sending mode. `mode=PAUSED` with controlled configuration is eligible for review:
archiving retired work must not require enabling actual sending. The runner
prints only the database host/port/name/schema (no credentials) and reports the
actual organization, configured/effective mode, and system capability on a scope
or mode mismatch. If the organization is actually configured autonomous, stop and
check the connection/deployment rather than changing the mode automatically.
Before connecting for apply, it checks for both the prepared plan and evidence
file and reports the specific missing path. An unsuccessful preparation cannot
be followed by apply; review preparation output and create the evidence file only
from actual executor-stop/no-pending-submit checks.


## Bounded X draft occupancy (2026-11-11)

X text/media validation and asset downloads complete before draft exposure. The extension then persists local exposure and obtains the backend acknowledgment before opening the composer: X may restore an old draft before any injected script runs. Prevalidation failures can use structured non-submission proof; failures after exposure remain uncertain.

For an unpermitted exposed or UNKNOWN EXTENSION X attempt, account occupancy may expire only after both the browser lease and the original 30-minute preparation deadline have elapsed and no segment has a live permit. The fenced release keeps the original intent/execution RECONCILING and the original content UNKNOWN. It does not mark the original content unsent or requeue it. Independent controlled tasks or autonomous browser writes remain subject to the stored cooldown and their own admission checks. A controlled-to-autonomous handover does not convert the original uncertain content into a fresh autonomous task. The same rule applies when occupancy was already swept before the mode transition.

The extension displays waiting for an earlier attempt rather than implying that the entire social account requires administrator review. Original-content reconciliation and explicit retry retain their own eligibility checks; automatic release of occupancy does not grant either action.


## Front-loaded native sends (2026-11-12)

The user-approved NATIVE_FLOW_V1 contract in [API ownership](multi-node-sending-api-ownership.md#front-loaded-native-execution-contract-native_flow_v1-2026-11-12) moves backend preflight and authorization before native content mutation. CONTROLLED keeps its frozen actor, company composer proof and multi-node fencing; AUTONOMOUS keeps its current-browser actor. Already granted native work is bounded by the acknowledged execution deadline and is not interrupted by backend calls or lease renewals. Old client/API short permits remain unchanged when the opt-in mode is omitted. Implementation and permitted joint regression verification are complete. Live platform publication acceptance remains outstanding. New ordinary native permits are bounded to ten minutes and the applicable thirty-minute preparation and quota limits; already accepted work remains owned across mode handover and settles its original result.


## Explicit retry of uncertain controlled publications

The owner confirms duplicate risk before retrying an UNKNOWN result. An
uncertain Post or zero-confirmed thread whose writer has stopped
may be queued on the same business record through the scoped owner-retry API.
Every frozen segment, account, revision and deadline is rechecked; confirmed or
partially published content cannot be replayed. Medium follows the same action
with a live browser-account check. Original UNKNOWN evidence and HELD quotas stay
preserved, and late receipts can quarantine the replacement executor.

This recovery endpoint remains CONTROLLED-only. It does not change AUTONOMOUS
current-session account selection or make uncertain controlled content eligible
for automatic mode-handover replay. Mode changes, pauses, active writers, quota
and pacing continue to be checked through their existing admission paths.
See `multi-node-sending-api-ownership.md` for request and compatibility details.


## Missing-receipt legacy Engage claim quarantine

A historical standalone Engage browser reply can retain a claim and captured
legacyDrain ownership even when it predates autonomous receipts. Its age is not
proof of non-submission. The ordinary reply absence-recovery resource still
requires matching NOT_SUBMITTED receipts and remains unchanged.

The existing Post quarantine review/resolve service additionally accepts exactly
one captured, claimed, nonrecurring legacy Engage root in DRAFT/QUEUE, with a
matching saved reply/project/platform, unchanged captured occurrence, no parent
or children, no controlled intent (including an orphaned root intent), no API
method, removal/publication evidence, or related autonomous receipts. Other
Engage cases and existing calendar checks retain their previous restrictions.

The same archival transaction requires stopped original executors, no pending
submit, evidence, a current recovery revision and the existing privileged user
or local maintenance identity. It preserves content, claimedAt, historical
business rows and audit evidence, sets soft-deleted DRAFT/LEGACY_QUARANTINED,
clears only the private claim and captured ID/occurrence, and records an
idempotent receipt. It never records NOT_SUBMITTED, releases quota, creates a new
intent, or retries the old reply. Independent new sends retain ordinary actor,
project, frequency and quota checks. Both modes reject old-content replay.

Late legacy success, failure, target, draft and asynchronous author callbacks
recheck organization, live-row status and legacy protocol at the actual write.
Quarantine cannot be revived or overwritten, including when it races an earlier
read. A rejected publication write cannot proceed to opportunity or billing
side effects. Null and LEGACY live records remain compatible; controlled
automatic drafts retain their own protocol-specific edit path.

Deploy and restart the backend callback protections before applying quarantine.
No schema migration is needed. Older servers reject this Engage review rather
than weakening the ordinary absence proof. Extension status fixes deploy
independently and perform no recovery write.

### Operator workflow

Run on the correctly configured Postiz server. Preparation performs database
reads only and writes a local review plan:

```bash
pnpm exec ts-node --project scripts/tsconfig.json scripts/recover-legacy-calendar.ts \
  --organization-id ORG_ID --post-id POST_ID --database-verified \
  --plan legacy-reply-plan.json
```

The filename is retained for compatibility. Without an explicit Post scope the
original calendar targets remain unchanged. A different organization requires an
explicit Post; there is no implicit organization-wide cleanup. The plan binds
the database fingerprint, operator/host, exact Post and full-record fingerprints.
Content, claim, captured occurrence or receipt changes invalidate the reviewed operation.

Review the plan, stop every original executor and ensure no submit is pending.
Write the actual observations into an evidence file; do not infer them from age
or missing receipts. Only then apply the same scope:

```bash
pnpm exec ts-node --project scripts/tsconfig.json scripts/recover-legacy-calendar.ts \
  --organization-id ORG_ID --post-id POST_ID --database-verified \
  --plan legacy-reply-plan.json --apply \
  --executors-stopped --no-pending-submit --evidence-file recovery-evidence.txt
```

Keep the plan and journal. A lost response reuses the same apply command and
persisted request, never a new guessed update. After recovery inspect normal
mode/reply status; queued independent work is eligible for normal discovery,
not guaranteed immediate publication. Unknown old content stays quarantined.


## Account-only queued Post Now (2026-11-12)

A selected account can change before sending authorization, including an explicitly
opted-in native RESERVED preparation. The backend atomically cancels the old
preparation, fences its authority and updates the same chain/intent. Complete
PENDING evidence with no permit or exposed draft is required; two-minute lease
expiry alone grants nothing. Old claims lacking the native preparation contract
remain immutable. Canceled records/leases and late outcomes stay auditable;
positive/UNKNOWN late evidence requires reconciliation. No pacing/quota reset,
AUTONOMOUS identity change, Reply account change or mode-handover redesign occurs.
Deploy backend before extension/website; no schema migration or historical reset.
See [the API contract](multi-node-sending-api-ownership.md#account-only-post-now-before-sending-authorization-2026-11-12).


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

Post Now is priority metadata on the original Post, not another action or durable
cursor. Discovery continues to persist only POST/REPLY progress. CONTROLLED actor
verification, AUTONOMOUS current-session identity, handover, pacing and quota rules
are unchanged. Fix the incompatible POST_NOW cursor write by deploying corrected
backend code, without database changes or resetting old records. See the
[canonical discovery contract](multi-node-sending-api-ownership.md#unified-post-discovery-cursor-and-post-now-priority-2026-11-13).

## Original Post and Reply recovery corrections (2026-11-13)

CONTROLLED original Reply edits now share Post's complete native preauthorization
safety predicate and atomic preparation revocation. Same-account and changed-account
edits retain the original business record, intent, opportunity and external target.
A changed actor must still be freshly verified by the eventual browser executor.
Mode changes, disabled coordination or revoked membership cannot gain edit permission.
Old clients, authorized/exposed work, UNKNOWN and confirmed history retain protection.
Existing send origin, policy, quota reservations and pacing are not reset by editing.

AUTONOMOUS legacy Reply edits now lock the same organization mode row as claim and
browser admission. Captured, claimed, admitted, quarantined or deleted evidence
prevents mutation; content, inputs and scheduling commit together for safe work.
Due browser claims exclude future work and API-routed manual schedules while keeping
legacy null-method automatic replies. Existing API workflows retain their routing.

Post creation-response replay and full-editor replay retain their separate receipts.
OPTIONAL queued edits stay CURRENT_SESSION/AWAITING_CURRENT_ACTOR when unbound;
saved Post drafts remain non-dispatchable and do not block ordinary handover.
Occupancy expiry remains separate from original-content confirmation. Historical
unbounded browser grants do not expire by age, and UNKNOWN/confirmed work is never
automatically replayed. Additive due-response reasons expose waits without changing
these admission rules.

See [API ownership](multi-node-sending-api-ownership.md#original-post-and-reply-recovery-corrections-2026-11-13)
for the versioned existing Reply PATCH contract and backend-first deployment order.
No schema, status, endpoint, queue or cursor is added.


## Controlled quota admission (2026-11-13)

CONTROLLED checks existing applicable quota usage before admitting a new execution,
using the verified account for unbound OPTIONAL candidates. Exhausted originals stay
queued; no new account binding or quota reservation is created for them. This does
not change Automation/manual policy distinctions, Post/Reply budget dimensions,
UNKNOWN holds, mode handover, or AUTONOMOUS legacy discovery. Final authorization
continues to reserve quota atomically.

See [API ownership](multi-node-sending-api-ownership.md#quota-aware-controlled-claim-2026-11-13)
for empty-claim reasons, stable receipt recovery and backend-only deployment.


## Cached controlled identity and autonomous account responsibility (2026-11-13)

CONTROLLED account discovery and live verification belong to the extension account manager. Each send compares the frozen target with that manager's verified, session-bound cache and submits it through the existing report/preflight APIs. The backend validates continuity against its previous verified session; it does not trust a newly asserted actor merely because the extension labels it cached. Original live proof time and last verified identity remain unchanged. A fresh challenge advances the probe used by start, while existing expiry, owner, target, policy, revision and fencing checks still apply. LinkedIn company selection remains explicit in the native writer.

AUTONOMOUS Post and Reply send as the browser's current social account, without probing or matching an editor-selected social identity. `handoverAccountVerification: false` is valid for CURRENT_SESSION browser handovers under the existing backend contract. Aisee owner checks, backend admission, mode transitions, pacing, receipt recovery and UNKNOWN protection are unchanged. Historical bound-account grants cannot be silently treated as CURRENT_SESSION. Existing API sending and unsupported company-handover boundaries remain.

Deployment requires the backend advertising `cachedActorPreflight: true` before the updated extension. No website, schema or database migration is required; old clients remain compatible. These changes do not permit resending historical uncertain content.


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

## Uncertain content and reusable quota capacity (2026-11-16)

This policy supersedes earlier statements that all UNKNOWN quota holds remain
HELD until manual reconciliation. An uncertain task retains its original
RECONCILING intent, UNKNOWN segment, journal, account binding and content deduplication.
It is never automatically requeued or granted another send attempt.

Quota admission and reservation now reuse the existing writer-expiry proof.
Only an UNKNOWN segment in a RECONCILING execution with conclusively expired
write authority can return its HELD capacity as RELEASED. Live permits, missing
expiry evidence and exposed drafts outside the existing bounded X rule retain
protection. Account occupancy release and platform/project cooldown remain
separate checks; returning quota does not bypass them. This applies to account,
channel and project quota buckets for both Post and Reply. The configured limits
now bound confirmed writes plus still-protected reservations, rather than all
historical uncertain attempts. A confirmed late outcome can therefore push a
bucket above its configured limit; it is recorded once and blocks further
admission instead of being discarded.

Existing buckets release eligible holds during their next capacity check or
reservation. New/mode-revision buckets seed eligible uncertainty as RELEASED,
retaining ledger entries for late outcomes. Confirmation commits both remaining
HELD and previously RELEASED reservations exactly once. RELEASED is capacity
accounting, not evidence of non-submission or permission to resend. Autonomous
receipts retain their existing admission/recovery rules; this change only affects
the controlled quota ledger and preserves mode handover and actual-account rules.

Deploy the backend before the updated extension. No schema migration, database
cleanup or historical task replay is required. Old clients retain their original
send protections; independent controlled tasks can reuse expired capacity.

## Confirmed-success-only daily quota (2026-11-17)

User policy clarification supersedes earlier HELD-based admission and the
expiry-based quota-capacity release described above. Daily admission/reservation
uses `confirmedUnits + requestedUnits <= limit`. HELD reservations are audit and
outcome-settlement evidence, not consumed successful quota; FAILED/NOT_SUBMITTED
and UNKNOWN do not count as success. With a limit of five, four confirmations and
three failed/uncertain attempts leave one successful send available. No expiry
proof or manual cleanup is required to ignore uncertainty in daily usage.

The quota-only expiry sweeper is removed. Original intents, journals, UNKNOWN
segments, content deduplication, account identity checks and retry eligibility
remain protected. Account occupancy expiry, in-flight mutual exclusion, platform
cooldown and project cadence retain their existing independent rules. Ignoring
an UNKNOWN daily hold does not authorize replay of that original content.

Normal and late confirmations increment actual successful usage exactly once,
including historical RELEASED reservations and mode-revision baselines. Each new
authorization rechecks the current successful count. Already-authorized writes or
late confirmations may finish after the last slot was checked; record their real
successes even above the limit and stop subsequent authorizations. This policy
does not promise a hard bound on physically completed writes whose prior outcome
was unknowable, or cancel already-dispatched platform requests.

Existing APIs and response fields remain unchanged; heldUnits remains diagnostic.
Deploy the backend quota change. No schema migration, data deletion, new queue,
new API or bulk historical retry is required. Website and extension use the
existing server decisions; no new client capability is needed for this policy.

## Mode-lock concurrency verification (2026-11-17)

The mode guard no longer updates Settings just to lock it. Normal CONTROLLED
guards read locked mode/transition metadata without the dashboard's cross-account
blocker counts. Historical handovers and autonomous eligibility retain their full
checks. Transition/reallocation maintenance skips identical marker writes.
Raw-query SQLSTATE 40001/40P01 errors are normalized to the existing P2034
transaction retry path. Account, content and quota conflicts remain real safety
constraints, not a promise of unlimited concurrency.

Unit tests cover guard queries, metadata write intent, missing-row sentinels,
mode changes, maintenance idempotence and raw-query conflict handling. The opt-in
`send-mode-locks.postgres.spec.ts` additionally exercises actual PostgreSQL row
locks, simultaneous guards, cross-organization independence and a stale snapshot
after a system disable. A control test installs the exact former no-op update
algorithm and reproduces cross-organization P2034 contention on real PostgreSQL.
Lock waits are observed for the test connection through `pg_locks`, rather than
inferred solely from a timing delay. These opt-in tests skip without an
explicit `SEND_MODE_LOCK_TEST_URL` and reject ordinary application database names.

After explicit authorization to create/drop a separate localhost database (an
exception to AGENTS.md's direct-SQL/database-name restrictions), use Node 22:

```sh
node scripts/verify-send-mode-locks.cjs
```

The runner reads only server credentials from `.env`, requires loopback port
5432, connects to the `postgres` maintenance database, and creates a unique
`aisee_mode_lock_test_<uuid>` database. It passes only that generated database to
the tests and drops it in `finally`. It never opens `postiz_dev`, applies the
application schema/migrations, changes `.env`, or calls a social platform. A
separate container is unnecessary. The tests additionally verify their actual
database name and refuse existing test tables before writing.

On 2026-11-17 all eight tests passed against the user-authorized local PostgreSQL
server. The old algorithm reproduced P2034; the corrected guard allowed eight
independent transactions while another transaction remained open, preserved
organization-switch exclusion without blocking other organizations, and rejected
stale authorization after a system disable. Policy readers also coexisted without
rewriting audit timestamps; real policy saves waited behind readers; an old
binding snapshot retried after REQUIRED then OPTIONAL and retained the tightening
barrier. Two independent draft inserts both committed using the narrow mode
context. Every created test database was
removed. This verifies the targeted concurrency mechanism, not general capacity
under arbitrary load or live platform publication.

Deploy all backend/orchestrator processes to remove old no-op mode-lock writers.
No schema/client update or historical resend is required. Database lock tests do
not call X or any other platform; they do not prove platform publication.

### Policy lock and draft-context follow-up

The same shared/exclusive Settings row-lock helper is now used by account
preselection policy. `lockSystemInTransaction` takes SHARE and returns the
unchanged policy; `saveSystem` takes UPDATE before checking its revision. Missing
policy rows still mean REQUIRED revision zero and cannot authorize an unbound
actor. `lastRequiredRevision`, first-binding checks and immutable bound-account
rules remain unchanged. Raw serialization/deadlock errors retain the existing
transaction retry classification; no platform write is inside those retries.

`lockModeIn` provides the existing locked mode/transition metadata for plan
materialization and Post/Reply draft/content operations. In configured CONTROLLED
mode it avoids unrelated organization-wide blocker statistics, while preserving
PAUSED when system capability is off. Autonomous eligibility, unconfigured
organizations and historical handovers still use the original complete state
checks. Management/configuration mutations retain `lockIn` and full statistics.
Call-site content/claim checks, legacy active IDs, account occupancy, quotas and
uncertain-result protections are unchanged. No HTTP field, new state, table or
schema migration is introduced; deploy updated backend/orchestrator workers.

Follow-up verification: eight isolated PostgreSQL tests passed and the production
backend tsconfig passed. With database/Redis integration connections disabled and
the frozen `apps/extension` excluded, the complete permitted suite reported 5738
passed, 75 failed and 105 skipped. A pre-change staged-source comparison in the
same working tree reported 5735 passed, the same 75 failing test names and 101
skipped; no new failures were introduced. Four extra skipped cases belong to the
expanded PostgreSQL suite, which was executed separately against its disposable
database. The index remained unchanged; unrelated staged work was preserved.

### Fixture ownership and receipt races

The PostgreSQL fixture now checks every table and enum type it will create,
including pre-existing table row types, before any fixture writes. All fixture
DDL commits in one transaction; teardown owns the objects only after that commit
and drops all fixture tables/types in `afterAll`, including after a failed test.
Lifecycle regressions verify collision refusal without modifying existing data,
rollback before ownership, complete cleanup and repeat initialization. The runner
still removes the entire generated local database in `finally`.

`lockModeIn` explicitly returns `SendModeContext`: locked mode/revision fields
and common transition metadata, without dashboard counts, blockers or reallocation
projections. Full autonomous/history checks still run where required. Persisted
reallocation metadata is still validated, even when its result is not returned.

The expanded real PostgreSQL suite passes 15 tests. Four receipt races start from
AUTHORIZED or UNKNOWN and force both settlement and administrator recovery to
read the same revision before either writes. In both commit orders, the losing
transaction encounters real P2034, retries and rejects the conflicting terminal
decision. The original receipt, quota provenance, recovery evidence and
idempotent replay remain intact. These tests call the existing settlement/recovery
services with isolated records; they never admit or execute platform work. No
business schema, HTTP contract, deployment or historical resend is changed.

Final verification: 15/15 disposable PostgreSQL cases and 10/10 lock unit tests
passed; backend and orchestrator production type checks passed. With external
database/Redis connections disabled and `apps/extension` excluded, the full suite
reported 5739 passed, 75 failed and 112 skipped; the 75 failure names match the
previous run exactly. Explicitly including the changed test files in a separate
type check retained the staged baseline's 22 diagnostics with no additions. The
original staged diff was unchanged; only these lock/test/documentation follow-ups
were left unstaged. Every generated test database was removed.

# Global platform catalog

`providers.user_allowed_platforms` is the ONE global platform catalog, and the
only list read by everything that is NOT the operation-plan generator:

| Consumer | Resolution |
|---|---|
| User integration catalog (`GET /integrations`) | catalog ∩ registered providers; absent = every provider; stored `[]` hides every provider |
| Engage scan platform allowlist (`EngageScanConfigService.getSupportedScanPlatforms`) | catalog ∩ `SCANNABLE_PLATFORMS`; **absent** → `ENGAGE_SUPPORTED_PLATFORMS` → `x,reddit`; **explicitly stored `[]`** (or a list sharing nothing with the scannable set) → scan nothing |
| Per-platform draft caps multiplier (`PostPlanLimitsService.resolveDraftLimits`) | catalog size; empty/absent → `DEFAULT_DRAFT_PLATFORM_COUNT` (8), never zero (draft quota keeps a floor so existing drafts stay manageable) |

`operation_plan.allowed_platforms` scopes ONLY the platforms a generated plan may
target (create-time gate + the plan-creation picker). It is no longer read by the
catalog, scan or draft-quota paths, so narrowing plan platforms — e.g. removing a
video-only provider the generator cannot produce for — cannot hide providers from
users, stop scanning, or move a draft budget. The `aisee-app` non-plan surfaces
(Calendar channel filter, Automation publishing/reply pickers, Engage Signal Feed
and Sent Replies filters) read the same global catalog via `GET /integrations`
(`allowedProviderIds`). Management reads the effective catalog and its `source`
(`global` = explicitly saved, `default` = never saved) from the existing admin
settings endpoint; each setting is saved independently, and saving publishing
cadence writes the operation-plan allowlist only if the administrator edited that
control.

Existing global catalogs are retained as-is. The catalog gates new OAuth
connections, pending page selection and new extension-linked accounts (including
restores), not reports for active linked accounts or existing send executions.
OAuth reauthorization of a linked account uses the verified target in server-side
state and cannot create or restore an account. No settings migration is applied.
See [the Integration API contract](./multi-node-sending-api-ownership.md#integration-catalog-and-account-connection) for rollout details.

# Toutiao account discovery

Toutiao session reports can register or match an account in either sending
mode using `toutiao.user_id`. Toutiao micro-posts use the extension in both
sending modes, as do replies with verified native comment receipts. An unverified browser page does not prove logout. No schema
migration is required for the existing identity namespace fields.
If Toutiao channel creation fails in a legacy multi-platform report, the
response lists that failure and the other platforms still synchronize.

# Platform action capability

Controlled post and reply support are tracked separately. A platform's
presence in the sending list does not by itself authorize replies; reply
discovery, automatic replies and enqueue must also allow that platform in the
reply list. A response that only indicates submission or
review must not be recorded as a confirmed post. The new extension and backend
must be deployed together; account continuity and platform results still need
integrated verification after deployment.

Toutiao keyword scans use the extension and fetch full micro-post details;
tracked-author and channel scans are not supported. A confirmed reply stores its
real comment ID; no independent comment permalink was established. If the native
receipt cannot be matched to the post, actor and text, the result is unconfirmed.

### Attended recovery of older failed calendar posts

An operator can review an eligible unbound legacy extension failure before
queuing it from the original Post in CONTROLLED mode. The reviewed attempt
cannot be part of an active legacy drain or have unresolved or confirmed
publication evidence. Recovery preserves the original Post ID and failure audit
and enters ordinary controlled discovery with the explicitly selected account.
AUTONOMOUS continues to use the current browser session and its existing retry
and handover rules. Switching modes alone never retries a failed Post.

## Controlled X pacing between confirmed thread parts

The account remains owned by the original active native X thread during
the effective pacing wait and 30 minutes of open write-window time for its
next untouched segment, including daylight-saving transitions. The existing
controlled drain carries that ownership across mode changes. Autonomous admission continues to respect the account hold and
cooldown. The server checks the current policy and browser actor again before
issuing the next permit. An expired preparation window releases occupancy and
leaves the incomplete original in reconciliation. Already uncertain writes,
legacy draft exposure, standalone Reply and historical reconciliation retain
their original recovery and pacing rules.

### Attended X thread continuation

Reopening an expired partial X Post requires current CONTROLLED mode, the
original sending user in their authenticated browser, active organization
membership and an idle rollout-ready account. Controlled drain and AUTONOMOUS cannot reopen the
execution. The existing pacing and quota checks apply when each remaining part
is authorized. Uncertain submissions stay in reconciliation.


## Controlled local-video upload

YouTube local videos are scheduled as single-segment Posts in Controlled mode. The extension verifies the selected Studio channel and the browser's current account continuity, then consumes the original segment permit before attaching the file. The browser renews only while it observes upload progress. After 90 seconds without progress it ends the upload attempt and the account occupation expires on the last granted lease. The fixed permit and the original content's confirmation are independent of occupancy. A lost uploader leaves the original Post awaiting confirmation. The browser can use the journaled Studio video ID to verify and settle the original execution through its authenticated outcome.

Local video storage is shared per Chrome profile. In Controlled mode, the browser can reclaim bytes after an authenticated backend release checks live Post and frozen execution references. The original upload keeps its existing send permit, occupancy rules, and status reconciliation.

The switch to Autonomous is blocked while a local-video Post is queued or only reserved. Once the browser receives upload authorization, the original execution can finish through the controlled drain with its existing owner and frozen channel. Drafts may remain saved during the switch. Creating or scheduling local-video Posts in Autonomous is unavailable. Existing Autonomous browser sends still use the browser's current session.

An original browser can submit [YouTube pre-Save proof](multi-node-sending-api-ownership.md#controlled-youtube-local-video-execution). The backend locks the sending mode and settles the stop without queueing any work. In both modes confirmed Posts and Replies retain platform pacing. Other completed attempts use a three-minute minimum. Mode handover preserves active authority and previous confirmed cooldowns. A mode change never grants an automatic retry.

The same requeue delay applies to a [verified TikTok pre-Post stop](multi-node-sending-api-ownership.md#tiktok-native-local-video-posts-and-replies).
It uses the original Controlled intent and the existing queue.
UNKNOWN and Autonomous or OAuth publishing use their existing recovery paths.

An untouched legacy Reddit Plan post may pause at claim for Flair lookup. CONTROLLED keeps its queued intent until resolution and updates its content revision atomically; AUTONOMOUS keeps its original queue and validates the resolved settings revision at browser admission. Known required Flair without a match becomes a draft. A matching autonomous NOT_SUBMITTED claim can be released for lookup while retaining the claim time and receipt; missing or conflicting proof cannot be released. A prior controlled execution is eligible only when existing evidence proves it was not permitted to submit; uncertain or confirmed work continues through existing recovery.

An unbound historical Reddit browser receipt may be reviewed only by its original user after stopping old executors and checking the community for the original post, in AUTONOMOUS or CONTROLLED mode. CONTROLLED recovery removes only that Post from the captured legacy drain and resumes the existing reallocation path. The original NOT_SUBMITTED evidence and audit receipt are retained; UNKNOWN or CONFIRMED never permits this recovery. Switching modes is not a recovery shortcut.

An AUTONOMOUS retry of a legacy Reddit Plan Post in ERROR can reuse the existing Flair resolver when a same-user, same-content NOT_SUBMITTED browser receipt binds the current claim. Under the mode transaction, it stages that Post as a draft for Flair lookup and commits before returning REDDIT_FLAIR_PENDING. The existing scheduler reads it; no new browser admission is created. Without that exact proof, REDDIT_FLAIR_REVIEW_REQUIRED directs the user to the existing review flow. CONTROLLED, replies, other platforms and normal Reddit sends keep their existing paths.

## User-selected Reddit Flair during uncertain controlled retry

The controlled Post owner may explicitly confirm that an uncertain Reddit attempt was not seen on the platform and submit a selected current community Flair through the existing owner retry. The server validates the original frozen attempt and any monitored-channel observation in the same transaction that updates the original settings and queues it. An explicit choice for an unmonitored subreddit is frozen on the original Post and verified against Reddit by the controlled browser before authorization. The old uncertain receipt is preserved and late evidence still quarantines the newer writer. Live authorizations, changed content, unverified saved Flair changes, and confirmed results remain blocked. Autonomous UNKNOWN receipts do not acquire controlled retry semantics from this change. See [API ownership](multi-node-sending-api-ownership.md#reddit-flair-on-an-uncertain-controlled-post-retry).

Controlled Reddit Retry can preserve or select a current Flair by template ID even when labels are identical. It retains the existing owner review, permit expiry, account and duplicate-evidence checks. Other modes and platforms retain their existing paths.

If a controlled Reddit Retry loses its observed Flair template snapshot, the attempt remains unresolved while the extension refreshes the options and asks for a new choice. No retry is queued until the existing owner-retry checks succeed.

For an uncertain controlled Reddit Post, an ID-based Flair snapshot conflict records an execution-bound selection requirement in the existing intent context. Reopening the popup does not permit automatic retry; explicit selection must pass the same controlled Retry checks. AUTONOMOUS and other platforms retain their existing rules.


A controlled Reddit Post whose existing execution requires an explicit Flair selection is not superseded or requeued by Post Now or separate absence review. The original reconciliation remains available for the extension’s attended Flair retry. A requested account change is not applied until an allowed recovery path completes. No new claim or account lease is created while selection is pending.


Controlled Reddit owner retry advertises `supportsRedditFlairSelectionNotice`. A `selectionRequired` notice on the existing retry request records the execution-bound requirement after verifying the original saved Flair and stopped review scope; it returns `REDDIT_FLAIR_OPTIONS_CHANGED` without queuing or claiming. Post status projects `redditFlairSelectionRequired` while the requirement applies. An explicitly selected Flair can use the existing owner retry after a late structured stop has settled the exact original execution as NOT_SUBMITTED; confirmed or replaced executions remain protected. Edited Post Now also checks the existing requirement. Deploy the backend before the updated extension; older extensions keep their existing behavior. No schema migration is required.

A deferred Reddit Flair selection notice is scoped to the same organization, user, original Post and execution. In CONTROLLED mode it uses the owner-review transaction to record the existing selection requirement without claiming or scheduling; mode handover and stopped-attempt evidence remain authoritative. A delayed notice cannot alter a changed execution or confirmed Post.

A controlled Reddit Post stopped before authorization because a required Flair is missing or invalid retains the original NOT_SUBMITTED receipt and releases its write slot. The user selects a current Flair through the existing owner retry while Controlled mode is active. Unknown prior outcomes still require attended review. The original account, active project and current community observation remain part of retry admission.


## YouTube Reply

YouTube supports top-level video comments. Multi requires the existing verified project Reply channel and browser capability. Auto uses the browser's current channel and requires a YouTube Reply-capable extension before authorizing a write. Channel bindings, pacing, permits and recovery follow the applicable mode, and the existing Reply history shows the verified comment permalink. The Studio video-upload path is separate.


## TikTok browser and OAuth routes

CONTROLLED TikTok Posts require a verified browser actor. Video uses
owner-node OPFS media. Photos use the existing uploaded media store and a
photo-capable extension. AUTONOMOUS TikTok photos use the existing OAuth
Content Posting API and its media requirements. When TikTok returns a published
item ID for an album, its confirmation URL uses the photo route.
An existing OAuth credential on the same integration retains its app-scoped ID
and is available through the OAuth path in AUTONOMOUS. A TikTok channel
registered by the extension alone has no OAuth credential, so an AUTONOMOUS
Post is not admitted to the API queue on that account. This does not change
the handling of in-flight executions or their recorded outcomes during handover.
AUTONOMOUS browser comments continue to use the current session and settle
through their original confirmed browser-write receipt.

Attended UNKNOWN recovery requires the original execution ID on edited or account-selected Post Now requests. Autonomous browser recovery binds the reviewed receipt to its owner and content. A new receipt supersedes that attempt while preserving its UNKNOWN evidence.

Controlled X local video starts can request up to two hours within the current platform write window and quota limits. For clients requesting renewable occupancy, X uses the same 120-second lease as YouTube and TikTok. The browser renews every 30 seconds during the X upload wait. Existing fixed grants keep their original deadlines. Expiry permits writer recovery subject to pacing, while the original attempt remains unconfirmed and cannot replay automatically. The existing local video handover restriction also covers X. A queued or reserved local X post requires its owning browser in Controlled mode. Autonomous posts use the existing remote media path.

## Douyin queue handover

Douyin Posts use Controlled browser publishing only. A switch to AUTONOMOUS with a queued or reserved Douyin intent or an unbound queued Controlled Douyin post fails transactionally with `DOUYIN_QUEUE_REQUIRES_CONTROLLED`. Local videos may return the existing `LOCAL_VIDEO_QUEUE_REQUIRES_CONTROLLED`. Finish or withdraw queued work first. The organization revision, account assignment and original intent stay intact. Existing in-flight submissions use the normal Controlled drain and reconciliation rules.

### Douyin Engage replies during handover

Controlled clients check the public account against the selected account
before preflight and again at submission. Autonomous clients use the current
browser account. Neither mode accepts a manual Douyin publication assertion
in place of its browser receipt.

The Douyin queue restriction above applies to Posts. An unstarted browser
Reply follows the existing handover to the current session. An authorized
or uncertain Reply retains its original execution and evidence. Controlled
comments require the selected verified account. Autonomous comments use the
signed-in browser account. A confirmed comment ID settles the original reply with or without an extension locator. Missing evidence requires review under the
existing retry decision. No mode or quota configuration change is required.

## Controlled Xiaohongshu Posts

Queued or reserved Xiaohongshu Posts block handover to Autonomous. Withdraw or finish them first. Existing in-flight work follows the standard drain and reconciliation rules. Deploy backend, extension, then calendar. No database migration or quota change.

Long articles are Controlled-only Xiaohongshu Posts. They follow the same account selection, pacing, handover and recovery rules as video and photo Posts. A media-only client cannot claim an article.

## Reply links in both modes

Douyin, Toutiao and Xiaohongshu can attach a comment locator to a verified receipt. Controlled mode uses the original execution. Autonomous mode uses the original browser write. The URL supplements the ID and does not change account selection, retries or mode handover. Deploy the updated backend first.

## Controlled reply publication review

A saved comment ID on an unresolved Controlled reply blocks retry across all supported platforms. The original sending user can confirm a verified receipt through the shared reply verification API. Review uses the original execution and expired permit, including during handover. It does not claim work, start a new writer or change the selected account. Autonomous recovery continues to require its own browser-write receipt. Xiaohongshu readback checks the current note ID and exact text against the original owner and reply. It can also match a legacy hash using the original history URL for the same note after a signed link changes.

## Xiaohongshu Engage replies

Controlled replies use the bound account and the existing native authorization. Autonomous replies use the current signed-in browser account and the browser-write receipt. Standard handover, drain, pacing and unknown-result protections apply. Calendar Posts remain Controlled only. Keyword discovery and explicit top-level comments do not enable managed replies.
