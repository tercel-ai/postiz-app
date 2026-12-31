import { SendModeService } from '@gitroom/nestjs-libraries/extension/send-mode.service';
import { isAccountBoundSendingEnabled } from '@gitroom/nestjs-libraries/extension/account-bound-sending.config';
import { Headers } from '@nestjs/common';
import { SendExecutionService } from '@gitroom/nestjs-libraries/extension/send-execution.service';
import { AiUsageInfo } from '@gitroom/nestjs-libraries/openai/openai.service';
import { ExtensionExecutionReadyGuard } from '@gitroom/nestjs-libraries/extension/extension-execution.guard';
import { ExtensionNodeService } from '@gitroom/nestjs-libraries/extension/extension-node.service';
import {
  Body,
  Controller,
  Delete,
  BadRequestException,
  ForbiddenException,
  Get,
  Logger,
  NotFoundException,
  Param,
  ParseArrayPipe,
  Optional,
  UseGuards,
  Patch,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import {
  limitFor,
  RATE_LIMIT_TTL_MS,
} from '@gitroom/nestjs-libraries/throttler/rate-limit-settings';
import { EngageIngestQuotaService } from '@gitroom/nestjs-libraries/engage/engage-ingest-quota.service';
import { XhsTargetQueryDto, XhsTargetRepairDto } from '@gitroom/nestjs-libraries/dtos/engage/xiaohongshu-target.dto';
import { Organization, User } from '@prisma/client';
import { Request, Response } from 'express';
import { GetOrgFromRequest } from '@gitroom/nestjs-libraries/user/org.from.request';
import { GetUserFromRequest } from '@gitroom/nestjs-libraries/user/user.from.request';
import { CheckPolicies } from '@gitroom/backend/services/auth/permissions/permissions.ability';
import {
  AuthorizationActions,
  Sections,
} from '@gitroom/backend/services/auth/permissions/permission.exception.class';
import { EngageService } from '@gitroom/nestjs-libraries/engage/engage.service';
import { EngageScanTasksService } from '@gitroom/nestjs-libraries/engage/engage-scan-tasks.service';
import { RedditTargetResolutionService } from '@gitroom/nestjs-libraries/engage/reddit-target-resolution.service';
import { RedditTargetResolveDto } from '@gitroom/nestjs-libraries/dtos/engage/reddit-target-resolve.dto';
import {
  EngageScanSyncDto,
  EngageScanResumeDto,
  scanIngestPostToRawPost,
  EngageScanPostsIngestDto,
  ManualOpportunityImportDto,
} from '@gitroom/nestjs-libraries/dtos/engage/scan-ingest.dto';
import { EngageDraftService } from '@gitroom/nestjs-libraries/engage/engage-draft.service';
import { TooSimilarToReferenceError } from '@gitroom/nestjs-libraries/engage/engage-reference-post.service';
import {
  assertDraftWithinPlatformLimit,
  clampReplyOutputLength,
  engagePickerLengthRange,
  outputLengthForLength,
} from '@gitroom/nestjs-libraries/engage/engage-draft-length';
import { EngageAutoReplyService } from '@gitroom/nestjs-libraries/engage/engage-auto-reply.service';
import { PlatformPacingConfigService } from '@gitroom/nestjs-libraries/engage/platform-pacing-config.service';
import {
  AddKeywordDto,
  AddKeywordsBulkDto,
  AddMonitoredChannelDto,
  ReportRedditChannelCapabilityDto,
  AddTrackedAccountDto,
  ConfirmManualReplyDto,
  ReportRepliesDisabledDto,
  ReportTargetGoneDto,
  ReportReplyFailedDto,
  DashboardImpressionsDto,
  DashboardRepliesTrendDto,
  DashboardSummaryDto,
  DashboardTrafficsDto,
  GenerateDraftDto,
  GenerateReferencePostDto,
  ListOpportunitiesDto,
  ListSentDto,
  LocateOpportunityDto,
  LocateSentReplyDto,
  OpportunityCountsSummaryDto,
  SentCountsSummaryDto,
  RefreshMetricsDto,
  IngestReplyMetricsDto,
  SaveDraftDto,
  SaveEngageConfigDto,
  SetupEngageDto,
  BatchScheduleReplyDto,
  BatchSendReplyDto,
  ScheduleReplyDto,
  ScoreStatsDto,
  SearchChannelsDto,
  PublishExtensionReplyDto,
  MarkReplyRemovedDto,
  SendReplyDto,
  SubmitManualReplyUrlDto,
  UpdateKeywordDto,
  UpdateMonitoredChannelDto,
  UpdateReplyAccountDto,
  UpdateTrackedAccountDto,
  UpdateScheduledReplyDto,
} from '@gitroom/nestjs-libraries/engage/dtos/engage.dto';

/**
 * Flatten caller-supplied text before it reaches a single-line log statement.
 *
 * `reason` and `platform` come off the wire and are validated for type and
 * length only — nothing strips CR/LF. Spliced raw into these log lines, a value
 * containing a newline forges a second line in the shared backend log, and
 * these two lines exist precisely to be a reliable record of what each org
 * reported about a shared row.
 */
function logSafe(value: string | undefined): string {
  if (!value) return '?';
  return value.replace(/\s+/g, ' ').trim() || '?';
}

// Soft target the model aims for vs. the hard ceiling we actually reject above
@ApiTags('Engage')
@Controller('/engage')
export class EngageController {
  private readonly logger = new Logger(EngageController.name);

  constructor(
    private _engageService: EngageService,
    private _engageDraftService: EngageDraftService,
    private _scanTasksService: EngageScanTasksService,
    private _engageAutoReplyService: EngageAutoReplyService,
    private _platformPacing: PlatformPacingConfigService,
    private _ingestQuota: EngageIngestQuotaService,
    private _redditTargets: RedditTargetResolutionService,
    @Optional() private _extensionNodes?: ExtensionNodeService,
    @Optional() private _sendExecutions?: SendExecutionService,
    @Optional() private _sendModes?: SendModeService
  ) {}

  // ─── Extension scan loop ──────────────────────────────────────────────────

  @ApiOperation({
    summary:
      'Extension scan loop: ingest a completed unit (optional) and claim the next batch of due units',
  })
  @Throttle({ default: { limit: limitFor('engageIngest'), ttl: RATE_LIMIT_TTL_MS } })
  @Post('/scan-tasks/ingest')
  async scanTasksIngest(
    @GetOrgFromRequest() org: Organization,
    @Body() body: EngageScanSyncDto,
    @Query('youtubeSearch') youtubeSearch?: string,
    @Query('tiktokSearch') tiktokSearch?: string,
    @Query('douyinSearch') douyinSearch?: string,
    @Query('xiaohongshuSearch') xiaohongshuSearch?: string
  ) {
    console.log(
      '[ingest-ctrl] completed=',
      body.completed?.posts?.length ?? 0
    );
    // Ceiling first, before any parsing or persistence: an over-quota batch must
    // cost nothing. A call carrying no `completed` unit is a pure claim (the
    // bootstrap poll) and consumes no quota.
    await this._ingestQuota.assertWithinQuota(
      org.id,
      body.completed?.posts?.length ?? 0
    );
    const completed = body.completed
      ? {
          taskId: body.completed.taskId,
          posts: (body.completed.posts ?? []).map(scanIngestPostToRawPost),
          nextCursor: body.completed.nextCursor
            ? {
                lastSeenExternalId:
                  body.completed.nextCursor.lastSeenExternalId ?? null,
                lastSeenAt: body.completed.nextCursor.lastSeenAt
                  ? new Date(body.completed.nextCursor.lastSeenAt)
                  : null,
              }
            : undefined,
          exhausted: body.completed.exhausted,
        }
      : undefined;
    return this._scanTasksService.sync(org.id, {
      completed,
      want: body.want,
      force: body.force,
      selectedUnits: body.selectedUnits,
      youtubeSearch: youtubeSearch === 'true',
      tiktokSearch: tiktokSearch === 'true',
      douyinSearch: douyinSearch === 'true',
      xiaohongshuSearch: xiaohongshuSearch === 'true',
    });
  }

  @ApiOperation({
    summary:
      'Cheap probe (one Redis GET) telling the extension whether it is worth ' +
      'calling /scan-tasks/ingest right now. Fast lane only — the extension ' +
      'still polls ingest unconditionally on its slower backstop alarm.',
  })
  @Get('/scan-tasks/hint')
  async scanTasksHint(@GetOrgFromRequest() org: Organization) {
    return { work: await this._scanTasksService.hasPendingWork(org.id) };
  }

  @Get('/xiaohongshu/targets')
  listXhsNotes(@GetOrgFromRequest() org: Organization, @Query() query: XhsTargetQueryDto) {
    return this._engageService.listXhsNotes(org.id, query);
  }

  @Patch('/xiaohongshu/targets')
  repairXhsNotes(@GetOrgFromRequest() org: Organization, @Body() body: XhsTargetRepairDto) {
    return this._engageService.repairXhsNotes(org.id, body.items);
  }

  @ApiOperation({
    summary: 'Resume the current organization scan-task lease before a platform read.',
  })
  @Post('/scan-tasks/resume')
  async scanTasksResume(
    @GetOrgFromRequest() org: Organization,
    @Body() body: EngageScanResumeDto
  ) {
    const validForMs = await this._scanTasksService.resumeTask(org.id, body.taskId);
    return { validForMs };
  }

  @ApiOperation({
    summary:
      'Release a held scan-task lease so the unit can be re-claimed. ' +
      'Resets status → IDLE without advancing the cursor; select and claim the unit afterwards to bypass cadence.',
  })
  @Post('/scan-tasks/release')
  async scanTasksRelease(
    @GetOrgFromRequest() org: Organization,
    @Body() body: { taskId: string }
  ) {
    if (!body?.taskId) return { released: false };
    // Org-scoped: releasing a lease someone else holds would hand their unit to
    // the next claimant and throw away the pages they had already fetched.
    const released = await this._scanTasksService.releaseTask(
      org.id,
      body.taskId
    );
    return { released };
  }

  @ApiOperation({
    summary:
      'Ingest posts collected by the extension outside a claimed scan task.',
  })
  @Throttle({ default: { limit: limitFor('engageIngest'), ttl: RATE_LIMIT_TTL_MS } })
  @Post('/scan-posts/ingest')
  async ingestScanPosts(
    @GetOrgFromRequest() org: Organization,
    @Body() body: EngageScanPostsIngestDto
  ) {
    await this._ingestQuota.assertWithinQuota(org.id, body?.posts?.length ?? 0);
    const posts = (body?.posts ?? []).map(scanIngestPostToRawPost);
    const result = await this._scanTasksService.ingestCollectedPosts(
      org.id,
      posts
    );
    return result;
  }

  @ApiOperation({
    summary:
      'Manually import ONE post the user pasted a URL for, as an opportunity. ' +
      'Unlike /scan-posts/ingest, this ALWAYS saves the post — the keyword ' +
      'score gate and the opportunity TTL gate (both meant to filter ' +
      'unattended scan noise) are bypassed, since the user explicitly chose ' +
      'this post. Returns the opportunity id so the caller can immediately ' +
      'call POST /opportunities/:id/generate-post.',
  })
  @ApiResponse({ status: 201, description: '{ opportunityId: string }' })
  @Throttle({ default: { limit: limitFor('engageIngest'), ttl: RATE_LIMIT_TTL_MS } })
  @Post('/opportunities/manual-import')
  async manualImportOpportunity(
    @GetOrgFromRequest() org: Organization,
    @Body() body: ManualOpportunityImportDto
  ) {
    await this._ingestQuota.assertWithinQuota(org.id, 1);
    const post = scanIngestPostToRawPost(body);
    const opportunityId = await this._scanTasksService.ingestManualPost(
      org.id,
      body.projectId ?? null,
      post
    );
    return { opportunityId };
  }

  // ─── Config ───────────────────────────────────────────────────────────────

  @ApiOperation({
    summary: 'Get Engage config and keywords/channels/accounts for this org',
  })
  @Get('/config')
  getConfig(
    @GetOrgFromRequest() org: Organization,
    @Query('projectId') projectId?: string
  ) {
    return this._engageService.getConfig(org, projectId);
  }

  @ApiOperation({
    summary:
      "Update Engage config: enable/disable, and the project's unattended reply mode (off | review | auto)",
  })
  @ApiResponse({
    status: 400,
    description:
      'autoReplyEnabled was sent without a projectId — unattended replying is driven by a project\'s operation plan, so it cannot be set on the legacy null-project config',
  })
  @Post('/config')
  saveConfig(
    @GetOrgFromRequest() org: Organization,
    @Body() body: SaveEngageConfigDto
  ) {
    return this._engageService.saveConfig(org, body);
  }

  @ApiOperation({ summary: 'Reset Engage config to disabled state' })
  @Post('/config/reset')
  resetConfig(
    @GetOrgFromRequest() org: Organization,
    @Query('projectId') projectId?: string
  ) {
    return this._engageService.resetConfig(org, projectId);
  }

  @ApiOperation({
    summary:
      'Atomic bulk setup: create config + keywords + channels + tracked accounts',
  })
  @Post('/setup')
  setupEngage(
    @GetOrgFromRequest() org: Organization,
    @Body() body: SetupEngageDto
  ) {
    return this._engageService.setupEngage(org, body);
  }

  // ─── Keywords ─────────────────────────────────────────────────────────────

  @ApiOperation({ summary: 'Add a keyword to monitor' })
  @Post('/keywords')
  addKeyword(
    @GetOrgFromRequest() org: Organization,
    @Body() body: AddKeywordDto
  ) {
    return this._engageService.addKeyword(org, body);
  }

  @ApiOperation({
    summary: 'Bulk-add keywords (idempotent; duplicates skipped)',
  })
  @Post('/keywords/bulk')
  addKeywordsBulk(
    @GetOrgFromRequest() org: Organization,
    @Body() body: AddKeywordsBulkDto
  ) {
    return this._engageService.addKeywordsBulk(org, body);
  }

  @ApiOperation({ summary: 'Update keyword enabled state or type' })
  @ApiResponse({ status: 404, description: 'Keyword not found' })
  @Patch('/keywords/:id')
  updateKeyword(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @Body() body: UpdateKeywordDto
  ) {
    return this._engageService.updateKeyword(org, id, body);
  }

  @ApiOperation({ summary: 'Delete a keyword' })
  @ApiResponse({ status: 404, description: 'Keyword not found' })
  @Delete('/keywords/:id')
  deleteKeyword(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string
  ) {
    return this._engageService.deleteKeyword(org, id);
  }

  @ApiOperation({ summary: 'Preview recent posts matching a keyword' })
  @ApiResponse({ status: 404, description: 'Keyword not found' })
  @Get('/keywords/:id/posts')
  getKeywordPosts(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string
  ) {
    return this._engageService.getKeywordPosts(org, id);
  }

  // ─── Monitored Channels ───────────────────────────────────────────────────
  //
  // A THIN ALIAS since the scan-target merge: channels are EngageTrackedAccount
  // rows whose platform has a channel scope (reddit). These routes keep the old
  // paths and the old channelId/channelName response shape so the frontend and
  // the extension needed no coordinated release — the repository does the
  // translation. Retire them once every client reads /tracked-accounts.

  @ApiOperation({ summary: 'List monitored channels for this org' })
  @Get('/monitored-channels')
  listMonitoredChannels(
    @GetOrgFromRequest() org: Organization,
    @Query('projectId') projectId?: string
  ) {
    return this._engageService.listMonitoredChannels(org, projectId);
  }

  @ApiOperation({ summary: 'Add a subreddit to monitor' })
  @ApiResponse({
    status: 400,
    description:
      'Platform has no channel scope (only reddit does), or the community name is not a valid subreddit',
  })
  @ApiResponse({
    status: 409,
    description: 'Channel already monitored by this config',
  })
  @Post('/monitored-channels')
  addMonitoredChannel(
    @GetOrgFromRequest() org: Organization,
    @Body() body: AddMonitoredChannelDto
  ) {
    return this._engageService.addMonitoredChannel(org, body);
  }

  @ApiOperation({
    summary: 'Update a monitored channel (enable/disable, metadata)',
  })
  @ApiResponse({ status: 404, description: 'Channel not found' })
  @Patch('/monitored-channels/:id')
  updateMonitoredChannel(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @Body() body: UpdateMonitoredChannelDto
  ) {
    return this._engageService.updateMonitoredChannel(org, id, body);
  }

  @ApiOperation({ summary: 'Remove a monitored channel' })
  @ApiResponse({ status: 404, description: 'Channel not found' })
  @Delete('/monitored-channels/:id')
  removeMonitoredChannel(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string
  ) {
    return this._engageService.removeMonitoredChannel(org, id);
  }

  @ApiOperation({
    summary:
      "Report a subreddit's observed posting rules (flair options, flair/tag required)",
    description:
      "Reddit's flair endpoints answer USER_REQUIRED to unauthenticated callers and this deployment has no Reddit API credentials, so a flair list can only be read where Reddit renders it: the extension's submit tab. This is that observation coming back. Returns updated:0 when the org does not monitor the subreddit — no row is created for a cache.",
  })
  @Post('/monitored-channels/reddit/capability')
  reportRedditChannelCapability(
    @GetOrgFromRequest() org: Organization,
    @Body() body: ReportRedditChannelCapabilityDto,
    @GetUserFromRequest() user: User,
  ) {
    if ((body.expectedOrganizationId && body.expectedOrganizationId !== org.id) ||
        (body.expectedUserId && body.expectedUserId !== user.id)) throw new ForbiddenException('REDDIT_CAPABILITY_OWNER_CHANGED');
    return this._engageService.reportRedditChannelCapability(org, body);
  }

  // There is deliberately no GET counterpart. The capability record has exactly
  // one reader — the operation-plan resolver, which calls the repository
  // directly (operation-plan.service.ts -> getRedditChannelCapability) and never
  // crosses HTTP. A read route existed briefly with no caller anywhere in the
  // repo; add one back when a UI actually needs to show a subreddit's known
  // flair set, and validate `subreddit` at the boundary when you do.

  @ApiOperation({
    summary: 'Search for channels to add (e.g. Reddit subreddit search)',
    description:
      'Default: a bare ARRAY of channels (unchanged since this endpoint ' +
      'shipped). Send `version: "v2"` to get ' +
      '`{ results, needsExtension }` instead, where needsExtension:true means ' +
      'this server has no route to Reddit and the caller should re-run the ' +
      "search through the browser extension, which reads Reddit with the user's " +
      'own session. That is NOT the same as an empty result set, which means ' +
      'Reddit answered and matched nothing. The shape is opt-in so a client ' +
      'that has not been updated cannot be broken by this endpoint evolving.',
  })
  @Post('/monitored-channels/search')
  async searchChannels(
    @GetOrgFromRequest() org: Organization,
    @Body() body: SearchChannelsDto
  ) {
    const result = await this._engageService.searchChannels(
      org,
      body.platform,
      body.query
    );
    // The CALLER decides the shape. See SearchChannelsDto.version for why this
    // is opt-in rather than a header or a new default.
    return body.version === 'v2' ? result : result.results;
  }

  // ─── Parked Reddit targets (extension resolver) ───────────────────────────

  @ApiOperation({
    summary:
      'Operation-plan Reddit posts still waiting for a community, for the ' +
      'extension to resolve with the user\'s Reddit session',
    description:
      'Plan generation parks a Reddit post instead of dropping it whenever ' +
      'nothing server-side could pick a subreddit. A parked post is held out ' +
      'of the publish queue until it is resolved through /resolve below.',
  })
  @Get('/reddit-targets/pending')
  listPendingRedditTargets(
    @GetOrgFromRequest() org: Organization,
    @Query('limit') limit?: string
  ) {
    const parsed = Number(limit);
    return this._redditTargets.listPending(
      org.id,
      Number.isFinite(parsed) && parsed > 0 ? parsed : undefined
    );
  }

  @ApiOperation({
    summary: 'How many Reddit posts are parked — the extension\'s poll gate',
  })
  @Get('/reddit-targets/pending/count')
  async countPendingRedditTargets(@GetOrgFromRequest() org: Organization) {
    return { pending: await this._redditTargets.countPending(org.id) };
  }

  @ApiOperation({
    summary: 'Commit the communities the extension resolved (or retire a post)',
    description:
      'Each item either names a subreddit or sets unresolvable:true. The ' +
      'subreddit is re-validated server-side before it is written, and an item ' +
      'for a post that is no longer parked is skipped rather than applied — so ' +
      'a stale answer can never overwrite a community a human chose.',
  })
  @Post('/reddit-targets/resolve')
  resolveRedditTargets(
    @GetOrgFromRequest() org: Organization,
    @Body() body: RedditTargetResolveDto
  ) {
    return this._redditTargets.resolve(org.id, body.items);
  }

  // ─── Tracked Accounts ─────────────────────────────────────────────────────

  @ApiOperation({ summary: 'List external X accounts tracked by this org' })
  @Get('/tracked-accounts')
  listTrackedAccounts(
    @GetOrgFromRequest() org: Organization,
    @Query('projectId') projectId?: string
  ) {
    return this._engageService.listTrackedAccounts(org, projectId);
  }

  @ApiOperation({ summary: 'Add an external X account to track' })
  @Post('/tracked-accounts')
  addTrackedAccount(
    @GetOrgFromRequest() org: Organization,
    @Body() body: AddTrackedAccountDto
  ) {
    return this._engageService.addTrackedAccount(org, body);
  }

  @ApiOperation({ summary: 'Update a tracked account (enable/disable, label)' })
  @ApiResponse({ status: 404, description: 'Tracked account not found' })
  @Patch('/tracked-accounts/:id')
  updateTrackedAccount(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @Body() body: UpdateTrackedAccountDto
  ) {
    return this._engageService.updateTrackedAccount(org, id, body);
  }

  @ApiOperation({ summary: 'Remove a tracked account' })
  @ApiResponse({ status: 404, description: 'Tracked account not found' })
  @Delete('/tracked-accounts/:id')
  removeTrackedAccount(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string
  ) {
    return this._engageService.removeTrackedAccount(org, id);
  }

  // ─── Reply Accounts ───────────────────────────────────────────────────────

  @ApiOperation({
    summary: "List reply accounts with project permissions and action-specific availability",
  })
  @Get('/reply-accounts')
  async listReplyAccounts(
    @GetOrgFromRequest() org: Organization,
    @Query('projectId') projectId?: string,
    @GetUserFromRequest() user?: User
  ) {
    const accounts = await this._engageService.listReplyAccounts(org, projectId);
    if (!user || !(this._sendModes ? await this._sendModes.isControlled(org.id) : isAccountBoundSendingEnabled()) || !this._extensionNodes) return accounts;
    const views = await this._extensionNodes.accountViews(org.id, user.id, accounts.map(account => ({ id: account.id as string, disabled: account.disabled === true || account.engageEnabled === false || !!account.blockCode })), 'reply');
    return accounts.map(account => ({ ...account, ...views.get(account.id as string), ...(account.blockCode ? { sendAvailability: account.blockCode } : {}) }));
  }

  @ApiOperation({
    summary: 'Create or update reply account settings for a project',
  })
  @ApiResponse({ status: 400, description: 'projectId is required' })
  @ApiResponse({ status: 404, description: 'Integration not found' })
  @Post('/reply-accounts/:integrationId')
  upsertReplyAccountSettings(
    @GetOrgFromRequest() org: Organization,
    @Param('integrationId') integrationId: string,
    @Body() body: UpdateReplyAccountDto
  ) {
    return this._engageService.upsertReplyAccountSettings(
      org,
      integrationId,
      body
    );
  }

  // ─── Unattended reply driver ──────────────────────────────────────────────

  /**
   * Drafts due to be replied to right now, for the projects that opted into
   * unattended replying (`EngageConfig.metadata.autoReplyEnabled`).
   *
   * The mirror of `POST /posts/publish-due`: backend = scheduler, extension =
   * executor. This makes NO platform call — it reads the project's plan budget,
   * picks the opportunities, generates and PARKS the drafts, and hands back what
   * is ready. Each item is already a saved `DRAFT` row, so it also shows up in
   * Awaiting review; `mode: 'review'` means a human must send it, `mode: 'auto'`
   * means the extension may.
   *
   * Deliberately org-scoped with no `planId`: the plan decides HOW MUCH to reply,
   * which this endpoint reads server-side — the executor never needs to know
   * which plans exist (the same reason publish-due takes no planId).
   */
  @ApiOperation({
    summary:
      'Drafts due for unattended reply (extension pull; org-scoped, paced)',
  })
  @Post('/reply-due')
  @UseGuards(ExtensionExecutionReadyGuard)
  async getDueReplies(@GetOrgFromRequest() org: Organization, @Body() body?: { requestId?: string; authorizationMode?: 'NATIVE_FLOW_V1' }, @GetUserFromRequest() user?: User, @Headers() headers?: Record<string, string>) {
    if (headers?.['x-extension-node-id']) {
      if (!this._sendExecutions || !user) throw new Error('SEND_COORDINATOR_REQUIRED');
      if (this._extensionNodes) await this._extensionNodes.authenticate(org.id, user.id, headers['x-extension-node-id'], headers['x-extension-node-token']);
      if (this._sendModes ? await this._sendModes.isControlled(org.id) : isAccountBoundSendingEnabled()) await this._engageAutoReplyService.getDueReplies(org, new Date(), { coordinated: true });
      const [claimed, pacing] = await Promise.all([
        this._sendExecutions.claim({ org: org.id, user: user.id, nodeId: headers['x-extension-node-id'], token: headers['x-extension-node-token'] }, { requestId: body?.requestId!, action: 'REPLY', ...(body?.authorizationMode !== undefined ? { authorizationMode: body.authorizationMode } : {}) }),
        this._platformPacing.getPlatformPacing(),
      ]);
      return { due: claimed.items, pacing, executionProtocol: 'ACCOUNT_BOUND_V1',
        ...(claimed.reason ? { reason: claimed.reason } : {}),
        ...(claimed.executionId ? { executionId: claimed.executionId } : {}),
        ...(claimed.status ? { status: claimed.status } : {}),
      };
    }
    const [due, pacing] = await Promise.all([
      this._engageAutoReplyService.getDueReplies(org),
      this._platformPacing.getPlatformPacing(),
    ]);
    // `pacing` rides at the TOP LEVEL, not on each item, because it describes
    // the platform account rather than any one reply — the extension installs it
    // once and every track reads it. That is also why it is here at all: until
    // now this endpoint sent no pacing whatsoever, so the extension could only
    // ever enforce its own built-in floor and an operator had no way to tune it
    // without shipping a build.
    //
    // Sent on EVERY poll rather than on change: the extension has no way to ask,
    // the payload is a few hundred bytes, and a config that only arrives once is
    // one an evicted service worker never sees again.
    return { due, pacing };
  }

  /**
   * Read-only status of the unattended reply driver, per (project, platform):
   * how many replies are already queued, how many opportunities are still
   * eligible to be drafted, how much of the day's reply limit is spent, and
   * whether pacing (the project's active hours, the platform write window, the
   * derived spacing) currently allows a poll to hand any of it out.
   *
   * A GET, unlike `/reply-due`: it claims nothing, drafts nothing, and is safe
   * to poll as often as a debug panel wants — `/reply-due` cannot answer "is
   * there something queued that pacing is holding back" without side effects,
   * since claiming a queued row IS one.
   */
  @ApiOperation({
    summary:
      'Read-only queue/eligibility status for unattended reply (no side effects)',
  })
  @Get('/reply-queue-status')
  async getReplyQueueStatus(@GetOrgFromRequest() org: Organization) {
    const rows = await this._engageAutoReplyService.getReplyQueueStatus(org);
    return { rows };
  }

  // ─── Manual scan trigger ──────────────────────────────────────────────────

  // 5 manual triggers per org per hour — prevents API abuse while allowing
  // legitimate re-scans after adding new keywords.
  // Uses triggerDueScan (not force): newly added units (null cursor) are
  // always "due" so they scan immediately; units still in cooldown are
  // skipped. Force-scan is reserved for first-time setup (saveConfig /
  // setupEngage) where nothing has a cursor yet.
  @ApiOperation({
    summary:
      'Trigger a due-only keyword/channel scan (new units scan immediately, cooldown-respecting)',
  })
  @ApiResponse({ status: 429, description: 'Rate limit exceeded (5/hour)' })
  @Throttle({ default: { limit: limitFor('engageScan'), ttl: RATE_LIMIT_TTL_MS } })
  @Post('/scan')
  triggerScan(@GetOrgFromRequest() org: Organization) {
    return this._engageService.triggerDueScan(org);
  }

  @ApiOperation({
    summary:
      "Page-visit trigger: fire-and-forget kick of this org's DUE scan (keywords/tracked/channels). Returns { status, coldStart, nextRefreshAt }; the client caches nextRefreshAt and skips calling again until then. Metrics are NOT handled here — refresh them via POST /sent/metrics/refresh with the post ids on screen.",
  })
  @Post('/refresh-on-visit')
  refreshOnVisit(@GetOrgFromRequest() org: Organization) {
    return this._engageService.refreshOnVisit(org);
  }

  @ApiOperation({
    summary:
      'Event-driven metrics refresh: the client posts the exact post ids it is showing on /engage/sent (any sort/filter/page). The server refreshes only those PUBLISHED, in-window, and past their per-plan metrics interval — then fire-and-forgets the X/Reddit fetch. Returns { accepted, throttled, nextRefreshAt }. When `accepted` is non-empty a fetch was kicked; re-read GET /sent to surface the new impressions/trafficScore once it lands (NOT GET /sent/:id/status — that returns state/replyUrl only, no metrics).',
  })
  @Post('/sent/metrics/refresh')
  refreshSentMetrics(
    @GetOrgFromRequest() org: Organization,
    @Body() body: RefreshMetricsDto
  ) {
    return this._engageService.refreshMetricsForPosts(org, body.postIds);
  }

  // ─── Opportunities ────────────────────────────────────────────────────────

  @ApiOperation({
    summary: 'Score distribution and top-opportunity stats for this org',
  })
  @Get('/opportunities/score-stats')
  getScoreStats(
    @GetOrgFromRequest() org: Organization,
    @Query() query: ScoreStatsDto
  ) {
    return this._engageService.getScoreStats(org, query);
  }

  @ApiOperation({
    summary:
      'Rollup for tab/platform badges: total + byStatus + byPlatform in one call, all computed under the SAME conditions — the /opportunities filter contract minus status/platform (those are the breakdown axes here, not filters). Replaces doing N separate limit=1 list calls just to read totals.',
  })
  @Get(['/opportunities/counts', '/opportunities/counts/summary'])
  getOpportunityCountsSummary(
    @GetOrgFromRequest() org: Organization,
    @Query() query: OpportunityCountsSummaryDto
  ) {
    return this._engageService.getOpportunityCountsSummary(org, query);
  }

  @ApiOperation({
    summary:
      'Filtered counts under EXACTLY the same filters as GET /opportunities: `total` honors every filter (status/platform included, same number the list returns); `byStatus` honors every filter except `status` itself (the breakdown axis), so per-status badges stay complete while platform/keywords/date narrow them. Sort/pagination params are accepted and ignored, so clients can reuse the list query string verbatim.',
  })
  @Get('/opportunities/count')
  countOpportunities(
    @GetOrgFromRequest() org: Organization,
    @Query() query: ListOpportunitiesDto
  ) {
    return this._engageService.countOpportunities(org, query);
  }

  @ApiOperation({
    summary:
      'Locate the page of a given opportunityStateId within /opportunities using the same filters and sort. Returns null page when the opportunity does not match the filters.',
  })
  @Get('/opportunities/locate')
  locateOpportunity(
    @GetOrgFromRequest() org: Organization,
    @Query() query: LocateOpportunityDto
  ) {
    return this._engageService.locateOpportunity(org, query);
  }

  @ApiOperation({
    summary: 'Paginated list of signal-feed opportunities for this org',
  })
  @Get('/opportunities')
  listOpportunities(
    @GetOrgFromRequest() org: Organization,
    @Query() query: ListOpportunitiesDto
  ) {
    return this._engageService.listOpportunities(org, query);
  }

  @ApiOperation({
    summary:
      'Get a single signal-feed opportunity by id; response shape matches one item from /opportunities',
  })
  @ApiResponse({ status: 404, description: 'Opportunity not found' })
  @Get('/opportunities/:id')
  getOpportunityById(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @GetUserFromRequest() user: User,
    @Query('projectId') projectId?: string
  ) {
    return this._engageService.getOpportunityById(org, id, projectId, user?.id);
  }

  @ApiOperation({
    summary: 'Dismiss an opportunity (moves it to DISMISSED status)',
  })
  @ApiResponse({
    status: 404,
    description: 'Opportunity not found or no longer actionable',
  })
  @Patch('/opportunities/:id/dismiss')
  dismissOpportunity(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @Query('projectId') projectId?: string
  ) {
    return this._engageService.dismissOpportunity(org, id, projectId);
  }

  /**
   * The extension reporting that a reply target is GONE from the platform.
   *
   * Called by the unattended reply runner when a poster proves the post no
   * longer exists — not when it merely failed. Every other failure (a signed-out
   * session, a rate limit, markup that moved) is retryable and must stay in the
   * queue; this one never succeeds, and before this endpoint existed the same
   * dead post was re-offered on every poll for as long as its row lived.
   *
   * Retires the opportunity (`deletedAt`) and closes the caller's replies parked
   * against it. 404 when the caller has no queued reply waiting on it — which is
   * also the authorisation check, since EngageOpportunity is shared across orgs.
   */
  @ApiOperation({
    summary:
      'Report that an opportunity’s post no longer exists. `confirmed: true` (platform answered 404/410) retires the shared opportunity and closes the caller’s queued replies; anything else closes only the caller’s replies.',
  })
  @ApiResponse({
    status: 404,
    description: 'No queued reply of this org is waiting on that opportunity',
  })
  // 30/hour. The unattended driver hands out at most one reply per (project,
  // platform) per poll, so a healthy extension reports a handful a day — while
  // the confirmed branch writes a globally-shared row no code path can undo.
  // The neighbouring /generate-post carries a throttle for a smaller blast
  // radius (its own org's spend); this one had none.
  @Throttle({ default: { limit: limitFor('engageTargetGone'), ttl: RATE_LIMIT_TTL_MS } })
  @Post('/opportunities/:id/target-gone')
  reportTargetGone(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @Body() body: ReportTargetGoneDto
  ) {
    this.logger.log(
      `[engage] target gone reported org=${org.id} opportunity=${id} ` +
        `platform=${logSafe(body.platform)} confirmed=${body.confirmed === true} ` +
        `reason=${logSafe(body.reason)}`
    );
    return this._engageService.markOpportunityTargetGone(
      org,
      id,
      body.reason || 'the post could not be found on the platform',
      // Absent means UNCONFIRMED: an older extension sends no flag, and the safe
      // reading of silence is to close only this org's replies rather than
      // retire a row every tenant shares.
      body.confirmed === true
    );
  }

  /**
   * The extension reporting that the platform accepts NO replies on this post.
   *
   * A sibling of /target-gone, not a variant of it, because the claim is
   * different: that post is gone, this one is alive and simply closed to
   * replies (comments turned off, thread locked, responses closed). Both end
   * the retry loop; only this one leaves the post on the feed.
   *
   * Stamps `EngageOpportunity.repliesDisabledAt` — a GLOBAL write, deliberately
   * and unlike an unconfirmed target-gone report, because a closed reply box is
   * a property of the post that every org sees. 404 when the caller has no
   * queued reply waiting on it, which is also the authorisation check.
   */
  @ApiOperation({
    summary:
      'Report that a post accepts no replies (comments off / thread locked / responses closed). Stamps the shared opportunity so no org drafts against it again, and closes the caller’s queued replies. Does NOT hide the post from the feed — use /target-gone for a post that no longer exists.',
  })
  @ApiResponse({
    status: 404,
    description: 'No queued reply of this org is waiting on that opportunity',
  })
  // Shares target-gone's bucket rather than adding a knob: same caller, same
  // cadence (a handful a day from a healthy extension), and the same reason to
  // cap it — both write a row every tenant shares.
  @Throttle({ default: { limit: limitFor('engageTargetGone'), ttl: RATE_LIMIT_TTL_MS } })
  @Post('/opportunities/:id/replies-disabled')
  reportRepliesDisabled(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @Body() body: ReportRepliesDisabledDto
  ) {
    this.logger.log(
      `[engage] replies disabled reported org=${org.id} opportunity=${id} ` +
        `platform=${logSafe(body.platform)} reason=${logSafe(body.reason)}`
    );
    return this._engageService.markOpportunityRepliesDisabled(
      org,
      id,
      body.reason || 'the platform does not accept replies on this post'
    );
  }

  @ApiOperation({ summary: 'Toggle bookmark on an opportunity' })
  @ApiResponse({ status: 404, description: 'Opportunity not found' })
  @Patch('/opportunities/:id/bookmark')
  toggleBookmark(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @Query('projectId') projectId?: string
  ) {
    return this._engageService.toggleBookmark(org, id, projectId);
  }

  // ─── Draft Generation (SSE) ───────────────────────────────────────────────

  // Spec §11 (tech-design.md): 20 generations/user/hour. Each call opens a
  // Claude Sonnet streaming completion; without a cap an authenticated user
  // can replay the request and bleed Anthropic spend.
  @ApiOperation({
    summary: 'Stream an AI-generated reply draft via SSE (text/event-stream)',
  })
  @ApiResponse({
    status: 200,
    description:
      'SSE stream of text chunks; ends with [DONE]. Non-actionable statuses (expired/replied/scheduled/dismissed) end the stream with a typed error frame carrying a human-readable reason.',
  })
  @ApiResponse({ status: 404, description: 'Opportunity not found' })
  @ApiResponse({ status: 429, description: 'Rate limit exceeded (20/hour)' })
  @Throttle({ default: { limit: limitFor('engageDraft'), ttl: RATE_LIMIT_TTL_MS } })
  @Post('/opportunities/:id/draft')
  async generateDraft(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @Body() body: GenerateDraftDto,
    @Req() req: Request,
    @Res() res: Response
  ) {
    // Set SSE headers FIRST so a pre-stream failure (e.g. opportunity not found)
    // still surfaces as an SSE error frame instead of JSON over an EventSource
    // connection that expects text/event-stream.
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');

    const abortController = new AbortController();
    req.on('close', () => abortController.abort());

    // Length tier drives both the credit cost and (when outputLength is omitted)
    // the generation target. Defaults to 'medium' when the client omits it.
    const length = body.length ?? 'medium';

    // The reservation written at precheck. Held so we can release it (uncount it)
    // on any failure/abort after it was taken.
    let reservation: { cost: number; taskId: string } | null = null;
    // Filled by every LLM call this generation makes (retries included), then
    // recorded on the generation charge by settle — or by release if it fails.
    // Declared beside `reservation` so the catch below can hand it to release.
    const usages: AiUsageInfo[] = [];

    try {
      // Only generate drafts for actionable opportunities (not REPLIED/DISMISSED/EXPIRED).
      const opportunity = await this._engageService.getOpportunityForReply(
        org,
        id,
        body.projectId
      );

      // Pre-flight gate (spec §3.3): monthly cap + credit balance must clear
      // BEFORE any model call, and the cap-ledger row is written up front so the
      // cap holds against concurrent requests. A block ends the stream without
      // generating (no reservation is taken).
      reservation = await this._engageService.reserveReplyGeneration(
        org,
        length,
        opportunity.id
      );

      const outputLength = clampReplyOutputLength(
        opportunity.platform,
        body.outputLength ?? outputLengthForLength(opportunity.platform, length)
      );

      let draft = '';
      for await (const chunk of this._engageDraftService.generateDraft(
        opportunity,
        body.strategy,
        body.brandStrength,
        body.mentions,
        abortController.signal,
        outputLength,
        usages,
        body
      )) {
        if (abortController.signal.aborted) break;
        draft += chunk;
      }
      if (abortController.signal.aborted) {
        // Client gone mid-stream — uncount the reservation; nothing delivered.
        await this._engageService.releaseReplyGeneration(reservation.taskId, usages);
      } else {
        assertDraftWithinPlatformLimit(
          opportunity.platform,
          draft,
          undefined,
          engagePickerLengthRange(opportunity.platform, outputLength)?.max
        );
        // Settle only after a successful, non-aborted generation (spec §3.3).
        // Best-effort: a billing hiccup must not fail an already-produced draft —
        // the reservation stays counted (status reserved/unbilled) so the cap holds.
        try {
          await this._engageService.settleReplyGeneration(
            org,
            reservation.taskId,
            length,
            reservation.cost,
            usages
          );
        } catch (billErr) {
          this.logger.error(
            `Reply credit settle failed for opportunity ${id} (org ${org.id})`,
            billErr instanceof Error ? billErr.stack : billErr
          );
        }
        // Persist THIS generation to the opportunity's per-org version history so
        // a user who regenerates several times keeps every draft (linked to the
        // BillingRecord taskId charged for it). Best-effort: a generation that was
        // produced and charged must still be delivered even if the audit write
        // fails — never let it break the SSE response.
        try {
          await this._engageService.recordGeneration(
            org,
            opportunity.id,
            {
            source: 'ai',
            content: draft,
            length,
            cost: reservation.cost,
            strategy: body.strategy,
            brandStrength: body.brandStrength,
            mentions: body.mentions,
            billingTaskId: reservation.taskId,
            createdAt: new Date().toISOString(),
            },
            opportunity.projectId
          );
        } catch (histErr) {
          this.logger.error(
            `Reply generation history write failed for opportunity ${id} (org ${org.id})`,
            histErr instanceof Error ? histErr.stack : histErr
          );
        }
        res.write(`data: ${JSON.stringify({ text: draft })}\n\n`);
        res.write(`data: [DONE]\n\n`);
      }
    } catch (err) {
      // Generation failed/aborted after the reservation was taken — uncount it.
      if (reservation) {
        await this._engageService
          .releaseReplyGeneration(reservation.taskId, usages)
          .catch(() => undefined);
      }
      if ((err as Error)?.name === 'AbortError') {
        // Client disconnected — no-op; connection is already closed
        return;
      }
      // Gate blocks surface the precise reason (opportunity expired, monthly
      // cap reached, insufficient credits, …) so the UI can show why generation
      // was refused and prompt the right next step (upgrade / top-up).
      if (err instanceof ForbiddenException) {
        if (!res.writableEnded) {
          const response = err.getResponse();
          const payload =
            typeof response === 'object' && response !== null
              ? (response as Record<string, unknown>)
              : { message: response };
          res.write(
            `data: ${JSON.stringify({
              error: (payload.code as string) ?? 'forbidden',
              detail: payload,
            })}\n\n`
          );
          res.write(`data: [DONE]\n\n`);
        }
        if (!res.writableEnded) res.end();
        return;
      }
      this.logger.error(
        `generateDraft failed for opportunity ${id} (org ${org.id})`,
        err instanceof Error ? err.stack : err
      );
      if (!res.writableEnded) {
        const errorCode =
          err instanceof NotFoundException
            ? 'opportunity_unavailable'
            : 'generation_failed';
        res.write(`data: ${JSON.stringify({ error: errorCode })}\n\n`);
        res.write(`data: [DONE]\n\n`);
      }
    } finally {
      if (!res.writableEnded) res.end();
    }
  }

  // ─── Save Draft (unpublished working copy) ───────────────────────────────

  @ApiOperation({
    summary:
      'Save (upsert) an unpublished working draft reply for an opportunity — one DRAFT per opportunity. Content may be AI-generated, edited, or hand-typed. Surfaces in GET /sent?status=awaiting (Post.state=DRAFT). Does NOT claim the opportunity, charge credits, or sync metrics.',
  })
  @ApiResponse({ status: 404, description: 'Opportunity not found' })
  @ApiResponse({
    status: 403,
    description:
      'Opportunity is no longer actionable (expired / replied / scheduled / dismissed)',
  })
  @Post('/opportunities/:id/save-draft')
  saveDraft(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @Body() body: SaveDraftDto
  ) {
    return this._engageService.saveDraft(org, id, body);
  }

  // ─── Reference-Post Generation (docs/engage/reference-post-generation.md) ─
  // Generates AND saves an ORIGINAL post inspired by an opportunity — NOT a
  // reply, and since `targetPlatform` was added, not necessarily for the
  // opportunity's own platform either. One call: it always persists as an
  // account-less DRAFT Post for the TARGET platform (referenceOpportunityId
  // attached, still pointing at the source); there is no separate save endpoint —
  // further editing (content, picking an account, scheduling) goes through
  // the existing generic POST /api/posts/ edit flow, same as any other
  // draft. Uses getOpportunityById (no reply-eligibility status gate: an
  // already-replied-to or expired opportunity is still valid inspiration)
  // and the same Create+POSTS_PER_MONTH policy as creating a post normally,
  // since the output is a normal calendar Post, not an engage reply.

  @ApiOperation({
    summary:
      'Generate AND save an AI-written ORIGINAL post inspired by an opportunity, via SSE (text/event-stream) — not a reply. Always persists as an account-less DRAFT Post; `targetPlatform` (optional, one of the supported text-post platforms) names the platform the post is WRITTEN FOR — required for YouTube opportunities; otherwise, omitted, it is the opportunity\'s own platform, and supplied it makes this a cross-platform generation whose character budget, format rules and house style all come from the TARGET while the opportunity stays the reference; `targetChannel` (bare name, no `r/`) names the subreddit a `targetPlatform: \'reddit\'` post is submitted to, and is REQUIRED when the opportunity is not itself a reddit post — a reddit→reddit generation reuses the subreddit the scanner already recorded, but nothing in an X or LinkedIn opportunity implies one, so without it the request is refused rather than guessing a community; `sourceAdaptation` (PRESERVE_STRUCTURE | REFRAME | FRESH_ANGLE, default REFRAME) sets how closely it may follow the reference, and `thread: true` produces a native thread (anchor + parentPostId-chained follow-ups) where the TARGET platform supports one. `maxThreadParts` sets how many posts that chain has IN TOTAL, the anchor INCLUDED (1-5, default 3) — despite the name it is an EXACT count of POSTS, not a maximum and not a count of follow-ups.',
  })
  @ApiResponse({
    status: 200,
    description:
      'SSE stream ending with a data frame carrying {text, postId, parts, thread, title?, threadSkippedReason?} then [DONE]. `title` is present ONLY for a TARGET that submits its title through a field of its own (reddit/hackernews/medium/devto) — it is the headline actually saved on the draft, and it is deliberately absent from `text`/`parts`, which carry the BODY only so the platform does not display it twice. `parts` is one entry per post in the chain (a single-element array unless a thread was produced) and `thread` reports whether one actually was — a thread requested for a TARGET platform that cannot chain one (medium/quora/devto) degrades to a single post with threadSkippedReason=platform_unsupported. A thread whose tail overruns the platform character ceiling is delivered truncated to its valid prefix, with `droppedParts` counting what was discarded, rather than failing the whole generation. `requestedParts` appears whenever `parts` is shorter than the `maxThreadParts` asked for — either because a tail part was dropped for length, or because the model still wrote fewer posts after its corrective retry. Failures (opportunity not found, generation failed, too similar to the reference, engage_insufficient_credits) end the stream with a typed error frame instead; the untyped `generation_failed` frame also carries a diagnostic `reason` string.',
  })
  @ApiResponse({ status: 404, description: 'Opportunity not found' })
  @ApiResponse({ status: 429, description: 'Rate limit exceeded (20/hour)' })
  @CheckPolicies([AuthorizationActions.Create, Sections.POSTS_PER_MONTH])
  @Throttle({ default: { limit: limitFor('engageGeneratePost'), ttl: RATE_LIMIT_TTL_MS } })
  @Post('/opportunities/:id/generate-post')
  async generateReferencePost(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
    @Param('id') id: string,
    @Body() body: GenerateReferencePostDto,
    @Req() req: Request,
    @Res() res: Response
  ) {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');

    const abortController = new AbortController();
    req.on('close', () => abortController.abort());

    try {
      const result = await this._engageService.generateReferencePost(
        org,
        user?.id,
        id,
        body,
        abortController.signal
      );
      if (!abortController.signal.aborted) {
        // Fields picked explicitly rather than serializing the service result
        // wholesale: this frame is a public wire contract, and spreading the
        // return value would publish any field a future change adds to
        // ReferencePostResult without anyone deciding it should be public.
        res.write(
          `data: ${JSON.stringify({
            text: result.text,
            postId: result.postId,
            parts: result.parts,
            thread: result.thread,
            // Only on the platforms that submit a title separately
            // (reddit/hackernews/medium/devto). It is deliberately NOT inside
            // `text`/`parts` — the body must not repeat the headline — so this
            // is the only place a client can read it, and a platform without
            // one keeps the frame it always had.
            ...(result.title ? { title: result.title } : {}),
            // Absent unless a requested thread came back as one post, so a
            // plain single-post request keeps its original frame shape.
            ...(result.threadSkippedReason
              ? { threadSkippedReason: result.threadSkippedReason }
              : {}),
            // Absent on the normal path: a thread whose tail overran the
            // platform ceiling is delivered truncated rather than failed, and
            // the client has to be able to say so.
            ...(result.droppedParts
              ? { droppedParts: result.droppedParts }
              : {}),
            // Absent unless the chain came back shorter than
            // `maxThreadParts` asked for — an exact count the generator can
            // still undershoot.
            ...(result.requestedParts
              ? { requestedParts: result.requestedParts }
              : {}),
          })}\n\n`
        );
        res.write(`data: [DONE]\n\n`);
      }
    } catch (err) {
      if ((err as Error)?.name === 'AbortError') {
        return;
      }
      if (err instanceof BadRequestException) {
        const response = err.getResponse();
        if (typeof response === 'object' && 'code' in response &&
            response.code === 'reference_post_target_required' && !res.writableEnded) {
          res.status(400).type('application/json').json(response);
          return;
        }
      }
      if (err instanceof NotFoundException) {
        if (!res.writableEnded) {
          res.write(
            `data: ${JSON.stringify({ error: 'opportunity_unavailable' })}\n\n`
          );
          res.write(`data: [DONE]\n\n`);
        }
        if (!res.writableEnded) res.end();
        return;
      }
      if (err instanceof TooSimilarToReferenceError) {
        if (!res.writableEnded) {
          res.write(
            `data: ${JSON.stringify({ error: 'too_similar_to_reference' })}\n\n`
          );
          res.write(`data: [DONE]\n\n`);
        }
        if (!res.writableEnded) res.end();
        return;
      }
      // Gate blocks (insufficient credits, …) carry their own code so the UI can
      // prompt the right next step instead of showing a generic failure. Same
      // frame shape as /draft's, so a client handles both paths with one branch.
      if (err instanceof ForbiddenException) {
        if (!res.writableEnded) {
          const response = err.getResponse();
          const payload =
            typeof response === 'object' && response !== null
              ? (response as Record<string, unknown>)
              : { message: response };
          res.write(
            `data: ${JSON.stringify({
              error: (payload.code as string) ?? 'forbidden',
              detail: payload,
            })}\n\n`
          );
          res.write(`data: [DONE]\n\n`);
        }
        if (!res.writableEnded) res.end();
        return;
      }
      this.logger.error(
        `generateReferencePost failed for opportunity ${id} (org ${org.id})`,
        err instanceof Error ? err.stack : err
      );
      if (!res.writableEnded) {
        // `error` stays the stable, machine-readable contract the client
        // branches on; `reason` is the human-readable message of whatever
        // actually threw, carried so a failure is diagnosable from the
        // response instead of only from a server log the caller cannot see.
        // Message only — never the stack, and never on the typed frames
        // above, whose code already says everything there is to say.
        res.write(
          `data: ${JSON.stringify({
            error: 'generation_failed',
            reason: err instanceof Error ? err.message : String(err),
          })}\n\n`
        );
        res.write(`data: [DONE]\n\n`);
      }
    } finally {
      if (!res.writableEnded) res.end();
    }
  }

  // ─── Send / Schedule Reply (X via Post pipeline) ─────────────────────────

  @ApiOperation({ summary: 'Cancel a scheduled reply and immediately send it' })
  @ApiResponse({
    status: 400,
    description: 'No scheduled reply found, or post already published',
  })
  @Post('/opportunities/:id/send-now')
  cancelAndSendNow(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
    @Param('id') id: string,
    @Body() body: SendReplyDto
  ) {
    return this._engageService.cancelAndSendNow(org, user?.id, id, body);
  }

  @ApiOperation({
    summary: 'Schedule a reply to an opportunity for future publishing',
  })
  @ApiResponse({ status: 404, description: 'Opportunity not found' })
  @ApiResponse({
    status: 403,
    description:
      'Opportunity is no longer actionable (replied / scheduled / dismissed / expired) — carries a typed { code, message } reason',
  })
  @ApiResponse({
    status: 409,
    description: 'Opportunity was just claimed by another concurrent request',
  })
  @Post('/opportunities/:id/schedule')
  scheduleReply(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
    @Param('id') id: string,
    @Body() body: ScheduleReplyDto
  ) {
    return this._engageService.scheduleReply(org, user?.id, id, body);
  }

  @ApiOperation({
    summary:
      'Schedule replies from multiple integrations at different times in one request',
  })
  @ApiResponse({
    status: 400,
    description:
      'Any scheduledAt is not in the future, or items array is invalid',
  })
  @ApiResponse({ status: 404, description: 'Opportunity not found' })
  @ApiResponse({
    status: 403,
    description:
      'Opportunity is no longer actionable (replied / scheduled / dismissed / expired) — carries a typed { code, message } reason',
  })
  @ApiResponse({
    status: 409,
    description: 'Opportunity was just claimed by another concurrent request',
  })
  @Post('/opportunities/:id/batch-schedule')
  batchScheduleReply(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
    @Param('id') id: string,
    @Body() body: BatchScheduleReplyDto
  ) {
    return this._engageService.batchScheduleReply(org, user?.id, id, body);
  }

  @ApiOperation({
    summary:
      'Send replies from multiple integrations immediately in one request',
  })
  @ApiResponse({ status: 404, description: 'Opportunity not found' })
  @ApiResponse({
    status: 403,
    description:
      'Opportunity is no longer actionable (replied / scheduled / dismissed / expired) — carries a typed { code, message } reason',
  })
  @ApiResponse({
    status: 409,
    description: 'Opportunity was just claimed by another concurrent request',
  })
  @Post('/opportunities/:id/batch-send')
  batchSendReply(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
    @Param('id') id: string,
    @Body() body: BatchSendReplyDto
  ) {
    return this._engageService.batchSendReply(org, user?.id, id, body);
  }

  // ─── Manual reply (Reddit + X) ────────────────────────────────────────────

  @ApiOperation({
    summary:
      'Confirm a manual reply (Reddit or X) and record it in the system. X requires replyUrl + integrationId.',
  })
  @ApiResponse({ status: 404, description: 'Opportunity not found' })
  @ApiResponse({
    status: 403,
    description:
      'Opportunity is no longer actionable (replied / scheduled / dismissed / expired) — carries a typed { code, message } reason',
  })
  @ApiResponse({
    status: 409,
    description: 'Opportunity was just claimed by another concurrent request',
  })
  @Post('/opportunities/:id/manual-reply')
  confirmManualReply(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
    @Param('id') id: string,
    @Body() body: ConfirmManualReplyDto
  ) {
    return this._engageService.confirmManualReply(org, user?.id, id, body);
  }

  // ─── Sent Replies ─────────────────────────────────────────────────────────

  @ApiOperation({
    summary:
      'Locate the page of a given sentReplyId within /sent using the same filters (including startDate/endDate) and the same ordering. Returns null page when the reply does not match the filters.',
  })
  @Get('/sent/locate')
  locateSentReply(
    @GetOrgFromRequest() org: Organization,
    @Query() query: LocateSentReplyDto
  ) {
    return this._engageService.locateSentReply(org, query);
  }

  @ApiOperation({
    summary:
      "Paginated list of Engage replies, ordered by the reply's post.publishDate DESC (the real send time, re-stamped on every publish success) with id DESC as tiebreaker — so scheduled QUEUE replies, which carry a future publishDate, lead the list. Date search: `startDate`/`endDate` (ISO, `YYYY-MM-DD` or a full timestamp) bound publishDate exactly and override the rolling `date` preset; a bare `YYYY-MM-DD` endDate covers that whole UTC day, so one day is startDate=endDate=that day. Optional status filter: published | scheduled | manual | error | draft, plus rollups — settled (published + scheduled) and awaiting (draft + manual link-pending; a failed publish is NOT part of awaiting — use error) — and awaiting's own sub-filters for the Awaiting-review tabs: awaiting-draft (still-actionable draft), awaiting-expired (draft whose opportunity aged out), awaiting-link (link-pending)",
  })
  @Get('/sent')
  listSentReplies(
    @GetOrgFromRequest() org: Organization,
    @Query() query: ListSentDto,
    @GetUserFromRequest() user: User
  ) {
    return this._engageService.listSentReplies(org, query, user.id);
  }

  @ApiOperation({
    summary:
      'Aggregate stats for sent replies, scoped by the same date/startDate/endDate/platform/status filters as /sent (no date filter = all-time)',
  })
  @Get('/sent/stats')
  getSentStats(
    @GetOrgFromRequest() org: Organization,
    @Query() query: ListSentDto
  ) {
    return this._engageService.getSentStats(org, {
      date: query.date,
      // The exact bounds travel with the preset: the cards sit directly above
      // the list, so a window applied to one and not the other is a visible lie.
      startDate: query.startDate,
      endDate: query.endDate,
      platform: query.platform,
      status: query.status,
      projectId: query.projectId,
    });
  }

  @ApiOperation({
    summary:
      "Rollup for the sent tabs' badges: total + byPlatform + rollups (settled/awaiting) + awaitingBreakdown (drafts/link/expired) in one call, all computed under the SAME conditions — the /sent filter contract minus status/platform (those are the breakdown axes here, not filters). Replaces doing N separate limit=1 /sent calls just to read totals.",
  })
  @Get('/sent/counts/summary')
  getSentCountsSummary(
    @GetOrgFromRequest() org: Organization,
    @Query() query: SentCountsSummaryDto
  ) {
    return this._engageService.getSentCountsSummary(org, query);
  }

  @ApiOperation({
    summary:
      'Filtered counts under EXACTLY the same filters as GET /sent: `total` honors every filter (status/platform/date included, same number the list returns); each breakdown honors every filter except its own axis — byPlatform drops platform, rollups and awaitingBreakdown drop status — so badges stay complete while the other filters narrow them. Pagination params are accepted and ignored, so clients can reuse the list query string verbatim.',
  })
  @Get('/sent/count')
  countSentReplies(
    @GetOrgFromRequest() org: Organization,
    @Query() query: ListSentDto
  ) {
    return this._engageService.countSentReplies(org, query);
  }

  @ApiOperation({
    summary:
      'Lightweight status of one sent reply — for the frontends to poll while an in-browser extension reply posts and self-backfills. Returns { id, state, replyUrl }; replyUrl flips non-null on success.',
  })
  @ApiResponse({ status: 404, description: 'Sent reply not found' })
  @Get('/sent/:id/status')
  getSentReplyStatus(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @GetUserFromRequest() user?: User
  ) {
    return this._engageService.getSentReplyStatus(org, id, user?.id);
  }

  @ApiOperation({
    summary:
      'Get a single sent reply by id; response shape matches one item from /sent',
  })
  @ApiResponse({ status: 404, description: 'Sent reply not found' })
  @Get('/sent/:id')
  getSentReplyById(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @GetUserFromRequest() user: User
  ) {
    return this._engageService.getSentReplyItemById(org, id, user.id);
  }

  @ApiOperation({
    summary: 'Edit the original saved DRAFT or scheduled QUEUE engage reply',
    description: 'DRAFT content edits preserve the original reply and never claim or enqueue its opportunity. A DRAFT cannot be rescheduled through this route. Existing versioned coordinated edits and QUEUE scheduling protections remain authoritative.',
  })
  @ApiResponse({
    status: 400,
    description: 'Reply already sent, or scheduledAt is not in the future',
  })
  @ApiResponse({ status: 404, description: 'Sent reply not found' })
  @Patch('/sent/:id')
  updateScheduledReply(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @Body() body: UpdateScheduledReplyDto,
    @GetUserFromRequest() user?: User
  ) {
    return this._engageService.updateScheduledReply(org, id, body, user?.id);
  }

  @ApiOperation({
    summary:
      'Submit the reply URL (+ optional author) for a manual reply (X or Reddit)',
  })
  @ApiResponse({ status: 404, description: 'Sent reply not found' })
  @ApiResponse({
    status: 400,
    description:
      'Invalid URL format, not an X/Reddit reply, or the reply is not a posted reply awaiting its link (e.g. still a DRAFT)',
  })
  @Patch('/sent/:id/reply-url')
  submitManualReplyUrl(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @Body() body: SubmitManualReplyUrlDto
  ) {
    return this._engageService.submitManualReplyUrl(
      org,
      id,
      body.url,
      body.author
    );
  }

  @ApiOperation({
    summary:
      'Extension publish-on-success callback: backfill the reply URL, flip the saved DRAFT to PUBLISHED, claim the opportunity, and charge — the only place the extension reply path bills. Idempotent for an already-published reply.',
  })
  @ApiResponse({ status: 404, description: 'Sent reply not found' })
  @ApiResponse({
    status: 400,
    description: 'Only valid for X or Reddit replies',
  })
  @Patch('/sent/:id/publish-reply')
  publishExtensionReply(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
    @Param('id') id: string,
    @Body() body: PublishExtensionReplyDto
  ) {
    return this._engageService.publishExtensionReply(
      org,
      user?.id,
      id,
      body.url,
      body.author,
      body.browserWriteId
    );
  }

  @ApiOperation({
    summary:
      'Extension removal callback: the reply posted successfully and the platform removed it seconds later (verified from a logged-out view). Records the removal, keeps the Post PUBLISHED, dismisses the opportunity — and charges nothing, because publish-reply is never reached.',
  })
  @ApiResponse({ status: 404, description: 'Sent reply not found' })
  @Patch('/sent/:id/removed')
  markExtensionReplyRemoved(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @Body() body: MarkReplyRemovedDto
  ) {
    // `evidence` is diagnostic-only and not worth a stored column (it exists
    // to explain a WRONG verdict after the fact, not to be queried) — so it is
    // logged here, at the boundary, the same way target-gone's `reason` is
    // above, rather than threaded through the service/repository for a field
    // nothing downstream needs.
    this.logger.log(
      `[engage] reply removed reported org=${org.id} sentReplyId=${id} ` +
        `reason=${logSafe(body.reason)} evidence=${logSafe(body.evidence)}`
    );
    return this._engageService.markExtensionReplyRemoved(
      org,
      id,
      body.reason,
      body.url
    );
  }

  /**
   * The extension reporting a send that FIRED but was never confirmed — dev.to's
   * AJAX comment that never rendered, a Reddit comment that never joined the
   * tree.
   *
   * Closes this one record (QUEUE → ERROR) so the driver stops offering it. The
   * opportunity is untouched: unlike /target-gone, this makes no claim about the
   * post existing, only about one attempt whose result could not be read.
   *
   * Deliberately closes a reply that MIGHT be live. Leaving it queued is worse:
   * the lease expires, the reply is handed out again, and a second copy of the
   * same comment goes up. Losing an unsent reply is recoverable by hand;
   * a duplicate comment on someone else's post is not — and the extension's own
   * reply.unconfirmed pass looks these up on the platform and commits the ones
   * that did land.
   */
  @ApiOperation({
    summary:
      'Report a reply whose send fired but was never confirmed: closes that record (QUEUE→ERROR) so it is never re-sent. Does NOT touch the opportunity.',
  })
  @ApiResponse({ status: 404, description: 'Sent reply not found' })
  @Post('/sent/:id/unconfirmed')
  reportUnconfirmedReply(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @Body() body: ReportTargetGoneDto
  ) {
    this.logger.warn(
      `[engage] unconfirmed send reported org=${org.id} sentReply=${id} ` +
        `platform=${logSafe(body.platform)} reason=${logSafe(body.reason)}`
    );
    return this._engageService.closeUnconfirmedReply(
      org,
      id,
      body.reason || 'the platform never showed the reply'
    );
  }

  @ApiOperation({
    summary:
      'Report a reply-send failure. Ordinary reports stay retryable; terminal=true saves a manual failure and stops future retries.',
  })
  @ApiResponse({ status: 404, description: 'Sent reply not found' })
  @Post('/sent/:id/failed')
  reportReplyFailed(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @Body() body: ReportReplyFailedDto
  ) {
    if (body.terminal === true) {
      return this._engageService.closeManuallyFailedReply(org, id, body.reason || '');
    }
    return this._engageService.reportReplyFailed(
      org,
      id,
      body.platform,
      body.reason
    );
  }

  @ApiOperation({
    summary:
      "Persist extension-scraped metrics for one published reply. The browser extension reads the reply's own page (X TweetDetail / Reddit comment .json) and posts the raw public counters here; the server computes impressions/traffic and returns the normalized metrics so the page can update the card in place.",
  })
  @ApiResponse({ status: 404, description: 'Sent reply not found' })
  @ApiResponse({
    status: 400,
    description:
      'Not an X/Reddit reply, platform mismatch, or the reply has no published post to attach metrics to',
  })
  @Patch('/sent/:id/metrics')
  ingestReplyMetrics(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @Body() body: IngestReplyMetricsDto
  ) {
    return this._engageService.ingestReplyMetrics(org, id, body);
  }

  // ─── Dashboard Stats ──────────────────────────────────────────────────────

  // Panel ① "Engage Performance": weekly count, response rate, impressions,
  // traffic index, likes/upvotes, per-platform split, and this week's best reply.
  @ApiOperation({
    summary:
      'Engage Performance panel: headline stats, optional platform filter, platform split, best reply',
  })
  @Get('/dashboard/summary')
  getDashboardSummary(
    @GetOrgFromRequest() org: Organization,
    @Query() query: DashboardSummaryDto
  ) {
    return this._engageService.getDashboardSummary(org, {
      projectId: query.projectId,
      platform: query.platform,
      date: query.date,
    });
  }

  // Panel ② "Your Posts" overlay: Engage reply counts bucketed by publish day.
  @ApiOperation({
    summary:
      'Daily Engage reply counts over a trailing window (for the Your Posts chart overlay)',
  })
  @Get('/dashboard/replies-trend')
  getDashboardRepliesTrend(
    @GetOrgFromRequest() org: Organization,
    @Query() query: DashboardRepliesTrendDto
  ) {
    return this._engageService.getDashboardRepliesTrend(
      org,
      query.period as 'daily' | 'weekly' | 'monthly' | undefined,
      query.projectId
    );
  }

  // Panel ③ "Traffic from Engage": total traffic index + per-reply breakdown.
  @ApiOperation({
    summary:
      'Total Engage traffic index plus per-reply breakdown (Traffic from Engage panel)',
  })
  @Get('/dashboard/traffics')
  getDashboardTraffics(
    @GetOrgFromRequest() org: Organization,
    @Query() query: DashboardTrafficsDto
  ) {
    return this._engageService.getDashboardTraffics(org, {
      projectId: query.projectId,
      platform: query.platform,
      limit: query.limit,
    });
  }

  // Panel ④ "Engage Impressions Trend": impressions by publish date and
  // platform, bucketed by period. Response shape matches /dashboard/impressions.
  @ApiOperation({
    summary:
      'Engage impressions trend by period and platform (daily/weekly/monthly)',
  })
  @Get('/dashboard/impressions')
  getDashboardImpressions(
    @GetOrgFromRequest() org: Organization,
    @Query() query: DashboardImpressionsDto
  ) {
    return this._engageService.getDashboardImpressions(
      org,
      (query.period as 'daily' | 'weekly' | 'monthly') || 'daily',
      query.projectId
    );
  }

  // Panel ⑤ "Top engage sources": engage replies grouped by the original post
  // author (traffic source), ranked by traffic index. Reuses the traffics query
  // params (optional platform filter + limit).
  @ApiOperation({
    summary:
      'Top engage traffic sources grouped by original author (Top engage sources panel)',
  })
  @Get('/dashboard/top-sources')
  getDashboardTopSources(
    @GetOrgFromRequest() org: Organization,
    @Query() query: DashboardTrafficsDto
  ) {
    return this._engageService.getDashboardTopSources(org, {
      projectId: query.projectId,
      platform: query.platform,
      limit: query.limit,
    });
  }

  // ─── Admin: resync metrics ─────────────────────────────────────────────────

  @ApiOperation({
    summary:
      'Re-fetch Reddit/X metrics for published engage replies with missing stats',
  })
  // Org-admin only: this re-fetches external Reddit/X metrics and must not be
  // triggerable by an ordinary org member. Throttled like the other
  // external-API endpoints (/scan, /draft) to bound the upstream call volume.
  @CheckPolicies([AuthorizationActions.Create, Sections.ADMIN])
  @Throttle({ default: { limit: limitFor('engageAdminSync'), ttl: RATE_LIMIT_TTL_MS } })
  @Post('/admin/resync-metrics')
  resyncEngageMetrics(
    @GetOrgFromRequest() org: Organization,
    @Query('platform') platform?: string,
    @Query('dry_run') dryRun?: string
  ) {
    return this._engageService.resyncEngageMetrics({
      orgId: org.id,
      platform,
      dryRun: dryRun === 'true',
    });
  }

  // Org-admin only: one-shot "manual wake-up" — backfill missing X integrations,
  // resync metrics for replies with null impressions, and return before/after
  // per-platform stats. Same external-API call budget as /resync-metrics, so it
  // shares the 5/hour throttle. backfill defaults on; pass backfill=false to skip
  // and dry_run=true for a read-only preview.
  @ApiOperation({
    summary:
      'Manually wake up engage reply-metrics collection and return before/after stats.',
  })
  @CheckPolicies([AuthorizationActions.Create, Sections.ADMIN])
  @Throttle({ default: { limit: limitFor('engageAdminSync'), ttl: RATE_LIMIT_TTL_MS } })
  @Post('/admin/sync-metrics')
  syncEngageMetrics(
    @GetOrgFromRequest() org: Organization,
    @Query('platform') platform?: string,
    @Query('dry_run') dryRun?: string,
    @Query('backfill') backfill?: string
  ) {
    return this._engageService.syncEngageMetricsWithStats(org, {
      platform,
      dryRun: dryRun === 'true',
      backfill: backfill !== 'false',
    });
  }
}
