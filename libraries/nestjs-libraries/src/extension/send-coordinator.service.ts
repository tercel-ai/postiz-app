import { writeWindowPreparation } from '../engage/platform-pacing-policy';
import { NODE_ONLINE_MS } from './extension-node.protocol';
import { ACCOUNT_CHANGE_CANCELLATION, canChangePostAccount, canEditUnsentReply, isAccountChangeRevokedExecution } from './send-account-change';
import { preserveDispatchTarget, readPublishNowRequestedAt, withPublishNowRequestedAt } from './send-dispatch';
import { assertAutonomousAccountIn, controlledBlockedPlatformsIn } from './send-mode-handover';
import { SendModeService } from './send-mode.service';
import { redditPlanScheduleBlock } from '../engage/reddit-plan-readiness';
import { readRedditCapability } from '../engage/reddit-channel-capability';
import { isRuleObservationFresh, normalizeSubreddit } from '../database/prisma/operation-plan/reddit-target-resolver';
import { readRedditTargetPending } from '../engage/reddit-pending-target';
import { clearRedditPlanSchedulePending, hasLegacyRedditFlairResolution, hasRedditPlanSchedulePending } from '../engage/reddit-pending-target';
import { stableSocialIdentity } from './social-account-identity.service';
import { matchesCommentReceipt, usesCommentAnchor, matchesReviewedComment, CONTROLLED_SEND_PLATFORMS, CONTROLLED_REPLY_PLATFORMS, canonicalControlledPlatform, controlledReplySettings, hasControlledReplyTarget } from './controlled-platforms';
import { stripHtmlValidation } from '@gitroom/helpers/utils/strip.html.validation';
import { hashSecret } from './extension-node.protocol';
import { sendBusinessSummary, type SendActionDecision } from './send-business-summary';
import { isLegacyExecution, legacyPostLeaseCutoff } from './legacy-execution';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { AccountWriteState, Post, Prisma, SendExecution, SendIntent, SendSegment } from '@prisma/client';
import { randomBytes, randomUUID } from 'node:crypto';
import { PrismaService } from '../database/prisma/prisma.service';
import { ProjectValidationService } from '../projects/project-validation.service';
import {
  AiseeNotificationChannel,
  AiseeNotificationClient,
  AiseeNotificationEvent,
} from '@gitroom/nestjs-libraries/notifications/aisee-notification.client';
import { capitalize } from 'lodash';
import { controlledAccountSelectionBlockIn, requireControlledAccountSelectionIn, SendBindingService } from './send-binding.service';
import { SendPolicyService } from './send-policy.service';
import { SendQuotaService } from './send-quota.service';
import type { LegacyPostRetryReviewDto } from '../dtos/posts/schedule-posts.dto';
import {
  accountWriteNotBefore,
  canonicalSendAccount,
  confirmationCooldown,
  isNativeXThread,
  pacedXThreadContinuation,
  releaseExpiredAccountWriterIn,
  SEND_PREPARATION_LIMIT_MS,
  LOCAL_VIDEO_OCCUPANCY_MS,
  LOCAL_VIDEO_OPERATION_LIMIT_MS,
  LOCAL_VIDEO_DRAFT_RESUME_LIMIT_MS,
  SEND_RETRY_DELAY_MS,
  canSettleTikTokPrePublishStop,
  cooldownBeforeLocalVideoExpiry,
  sendRetryFloor,
  hasLocalOpfsMedia,
  isLongLocalVideoExecution,
  isNativeLocalVideoExecution,
  isLongNativeMediaExecution,
  isYouTubePreSaveStopped,
  localOpfsVideo,
  readYouTubeDraftRetry,
  recordedYouTubeDraft,
  hasPublicationEvidence,
  assertXiaohongshuPost,
  isXiaohongshuArticle,
  assertDouyinTitle,
  hasTikTokPhotoMedia,
  type YouTubeDraftRetry,
  type LocalVideoStopProof,
  X_THREAD_MIN_PERMIT_MS,
  matchesSendActor,
  postSendHash,
  sendHash,
  sendJson,
  sendTransaction,
} from './send-coordination.utils';

type RedditFlairReview = { subreddit: string; flairLabel: string | null; flairRequired: boolean; reviewedNotSent: true; selectionConfirmed?: true; selectionRequired?: true; flairId?: string; expectedFlair?: { id: string; name: string; label: string } };

export interface SendActor {
  id: string;
  idNamespace: string;
  credentialHash?: string;
  observedAt?: string;
}
export interface SendOutcome {
  failureCode?: 'LOCAL_MEDIA_MISSING' | 'CONTROLLED_REDDIT_FLAIR_SELECTION_REQUIRED' | 'YOUTUBE_PRE_SAVE_STOPPED' | 'TIKTOK_PRE_PUBLISH_STOPPED' | 'DOUYIN_PRE_PUBLISH_STOPPED';
  eventId: string;
  status: 'confirmed' | 'unknown' | 'definitely_not_submitted';
  platformId?: string;
  url?: string;
  stopped?: boolean;
  evidence?: string;
  removal?: 'removed' | 'gone';
}
export interface EnqueueSend {
  userId: string;
  origin: 'MANUAL' | 'AUTOMATION';
  action?: 'POST' | 'REPLY';
  context?: { channel?: string; matchedKeywords?: string[] };
  now?: Date;
  contentUnitId?: string;
  explicitIntegrationId?: string;
  publishMethod?: 'API' | 'EXTENSION';
  publishDate?: Date;
  publishNow?: boolean;
  sentReplyId?: string;
  requireRedditPlanSchedulePending?: true;
  legacyRetry?: LegacyPostRetryReviewDto;
  // Internal handover adds provenance checks; it never relaxes enqueue policy.
  modeHandover?: true;
  selection?: {
    integrationId?: string | null;
    expectedRouteRevision?: number;
    expectedContentRevision?: number;
    requestId?: string;
  };
}
const active = ['RESERVED', 'SENDING', 'RECONCILING'];
const reject = (message: string): never => {
  throw new ConflictException(message);
};

function parseTikTokPostSettings(value: string | null | undefined) {
  try {
    const settings = JSON.parse(value ?? '{}') as { privacy_level?: string; title?: string };
    return ['PUBLIC_TO_EVERYONE', 'MUTUAL_FOLLOW_FRIENDS', 'SELF_ONLY'].includes(settings?.privacy_level ?? '') ? settings : null;
  } catch { return null; }
}

function assertControlledNativeMediaPost(posts: Pick<Post, 'providerIdentifier' | 'image' | 'settings' | 'title' | 'content'>[]) {
  const root = posts[0];
  if (root?.providerIdentifier === 'x' && posts.some(post => hasLocalOpfsMedia(post.image))) {
    if (posts.length !== 1 || !localOpfsVideo(root.image)?.mimeType.startsWith('video/'))
      throw new BadRequestException('INVALID_LOCAL_VIDEO_REFERENCE');
  }
  if (root?.providerIdentifier === 'tiktok') {
    if (posts.length !== 1 || (!localOpfsVideo(root.image) && !hasTikTokPhotoMedia(root.image)))
      throw new BadRequestException('TIKTOK_POST_MEDIA_REQUIRED');
    const settings = parseTikTokPostSettings(root.settings);
    if (!settings) throw new BadRequestException('TIKTOK_VIDEO_SETTINGS_REQUIRED');
    return;
  }
  if (root?.providerIdentifier === 'xiaohongshu') {
    const settings = parseTikTokPostSettings(root.settings);
    if (posts.length !== 1 || !settings || settings.privacy_level === 'MUTUAL_FOLLOW_FRIENDS')
      throw new BadRequestException('XIAOHONGSHU_SETTINGS_INVALID');
    assertXiaohongshuPost(root.title || settings.title, root.image, false, isXiaohongshuArticle(root.settings),
      stripHtmlValidation('normal', root.content || '', true).trim());
    return;
  }
  if (root?.providerIdentifier === 'douyin') {
    if (posts.length !== 1 || (!localOpfsVideo(root.image) && !hasTikTokPhotoMedia(root.image)))
      throw new BadRequestException('DOUYIN_POST_MEDIA_REQUIRED');
    const settings = parseTikTokPostSettings(root.settings);
    if (!settings) throw new BadRequestException('DOUYIN_VIDEO_SETTINGS_REQUIRED');
    assertDouyinTitle(root.title || settings.title, hasTikTokPhotoMedia(root.image));
    return;
  }
  if (root?.providerIdentifier !== 'youtube') return;
  if (posts.length !== 1 || !localOpfsVideo(root.image))
    throw new BadRequestException('YOUTUBE_LOCAL_VIDEO_REQUIRED');
  let settings: { type?: string; selfDeclaredMadeForKids?: string } | null = null;
  try {
    settings = JSON.parse(root.settings ?? '{}');
  } catch {
    throw new BadRequestException('YOUTUBE_VIDEO_SETTINGS_REQUIRED');
  }
  if (!['public', 'unlisted', 'private'].some(value => value === settings?.type) ||
      !['yes', 'no'].some(value => value === settings?.selfDeclaredMadeForKids))
    throw new BadRequestException('YOUTUBE_VIDEO_SETTINGS_REQUIRED');
}

@Injectable()
export class SendCoordinatorService {
  private readonly logger = new Logger(SendCoordinatorService.name);
  private writerRecoveryAfter?: string;

  constructor(
    private readonly db: PrismaService,
    private readonly bindings: SendBindingService,
    private readonly policies: SendPolicyService,
    private readonly projects: ProjectValidationService,
    private readonly quotas: SendQuotaService,
    private readonly modes: SendModeService = new SendModeService(db),
    private readonly notifications?: AiseeNotificationClient
  ) {}

  async enabled(org: string) {
    const state = await this.modes.stateIn(this.db, org);
    if (state.mode !== 'CONTROLLED' && !(state.systemEnabled && state.controlledDrain?.remainingCount)) throw new ConflictException('SEND_MODE_CONTROLLED_REQUIRED');
  }

  isControlled(org: string, tx?: Prisma.TransactionClient) { return this.modes.isControlled(org, tx); }

  assertControlledIn(tx: Prisma.TransactionClient, org: string, reference: { rootPostId?: string; executionId?: string; drainDiscovery?: boolean } = {}) {
    return this.modes.assertControlledIn(tx, org, reference);
  }

  async autonomousTransaction<T>(org: string, work: (tx: Prisma.TransactionClient) => Promise<T>, existingPostIds?: string[]) {
    return sendTransaction(this.db, async tx => {
      await this.modes.assertAutonomousIn(tx, org, existingPostIds);
      return work(tx);
    });
  }

  private async assertMember(tx: Prisma.TransactionClient, org: string, user: string) {
    if (!user) throw new ForbiddenException('AUTHENTICATED_USER_REQUIRED');
    const member = await tx.userOrganization.findUnique({
      where: { userId_organizationId: { userId: user, organizationId: org } },
    });
    if (!member || member.disabled) throw new ForbiddenException('ORGANIZATION_MEMBERSHIP_REQUIRED');
  }

  private async legacyPostRetryRevision(tx: Prisma.TransactionClient, post: Post): Promise<string | null> {
    if (post.state !== 'ERROR' || !post.error || post.source !== 'calendar' ||
        post.publishMethod !== 'EXTENSION' || !post.providerIdentifier ||
        !(CONTROLLED_SEND_PLATFORMS as readonly string[]).includes(canonicalControlledPlatform(post.providerIdentifier)) ||
        !isLegacyExecution(post.executionProtocol) || !post.projectId || post.parentPostId ||
        post.intervalInDays || post.deletedAt || post.removedAt || post.sendIntentId || post.integrationId ||
        post.releaseId || post.releaseURL || (post.claimedAt && post.claimedAt >= legacyPostLeaseCutoff(new Date()))) return null;
    const [relatedPosts, priorIntents] = await Promise.all([
      tx.post.count({ where: { organizationId: post.organizationId, OR: [
        { parentPostId: post.id },
        { group: post.group, intervalInDays: { gt: 0 } },
      ] } }),
      tx.sendIntent.count({ where: { organizationId: post.organizationId, rootPostId: post.id } }),
    ]);
    if (relatedPosts || priorIntents) return null;
    return sendHash({ rootPostId: post.id, projectId: post.projectId, contentHash: postSendHash(post),
      routeRevision: post.routeRevision, contentRevision: post.contentRevision,
      error: post.error, claimedAt: post.claimedAt, publishDate: post.publishDate });
  }

  async businessSummary(org: string, user: string, postId: string) {
    await this.assertMember(this.db, org, user);
    const scope = await this.db.post.findFirst({ where: { id: postId, organizationId: org, deletedAt: null } });
    if (!scope) throw new NotFoundException('SEND_ROOT_NOT_FOUND');
    if (scope.projectId) await this.projects.assertProjectAccess(org, scope.projectId);
    const activation = scope.projectId ? await this.projects.getActivationVerdict(org, scope.projectId) : 'inactive';
    const operationBlockCode = !scope.projectId ? 'SEND_PROJECT_REQUIRED' : activation === 'active' ? null
      : activation === 'inactive' ? 'PROJECT_INACTIVE' : 'PROJECT_VALIDATION_UNAVAILABLE';
    return sendTransaction(this.db, async tx => {
      await this.assertMember(tx, org, user);
      const post = await tx.post.findFirst({ where: { id: postId, organizationId: org, projectId: scope.projectId, deletedAt: null } });
      if (!post) throw new NotFoundException('SEND_ROOT_NOT_FOUND');
      const intent = post.sendIntentId ? await tx.sendIntent.findFirst({
        where: { id: post.sendIntentId, organizationId: org, projectId: post.projectId! },
      }) : null;
      if (post.sendIntentId && !intent) reject('SEND_INTENT_SCOPE_MISMATCH');
      const root = intent && intent.rootPostId !== post.id ? await tx.post.findFirst({
        where: { id: intent.rootPostId, organizationId: org, projectId: post.projectId, sendIntentId: intent.id, parentPostId: null, deletedAt: null },
      }) : post;
      if (!root) reject('SEND_INTENT_SCOPE_MISMATCH');
      const executions = intent ? await tx.sendExecution.findMany({
        where: { organizationId: org, sendIntentId: intent.id }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      }) : [];
      const segments = executions.length ? await tx.sendSegment.findMany({
        where: { organizationId: org, executionId: { in: executions.map(e => e.id) } }, orderBy: { segmentIndex: 'asc' },
      }) : [];
      let blockCode = operationBlockCode;
      if (!blockCode) {
        const legacy = new Set(await this.modes.activeLegacyPostIdsIn(tx, org));
        if (legacy.size && (await this.chain(tx, org, root.id)).some(item => legacy.has(item.id)))
          blockCode = 'LEGACY_CONTENT_DRAIN_REQUIRED';
      }
      const modeState = await this.modes.stateIn(tx, org);
      const continuing = modeState.systemEnabled && Boolean(modeState.controlledDrain?.remainingCount) &&
        executions.some(execution => active.includes(execution.status));
      let queuedReplyEnqueue: SendActionDecision | undefined;
      if (!intent && !root.sendIntentId && root.projectId && root.source === 'engage' && root.state === 'QUEUE' &&
          isLegacyExecution(root.executionProtocol)) {
        const reply = await tx.engageSentReply.findFirst({ where: {
          organizationId: org, projectId: root.projectId, postId: root.id, removedAt: null,
        } });
        const opportunity = reply ? await tx.engageOpportunity.findUnique({ where: { id: reply.opportunityId } }) : null;
        const state = reply ? await tx.engageOpportunityState.findFirst({ where: {
          organizationId: org, projectId: root.projectId, opportunityId: reply.opportunityId,
        } }) : null;
        let reason = root.releaseId || root.releaseURL ? 'CONTENT_ALREADY_SUBMITTED'
          : root.parentPostId || (await this.chain(tx, org, root.id)).length !== 1 ? 'CONTENT_NOT_ENQUEUEABLE'
          : root.intervalInDays ? 'CONTROLLED_RECURRING_OCCURRENCE_REQUIRED'
          : !reply ? 'SAVED_REPLY_NOT_FOUND'
          : !opportunity || opportunity.deletedAt || opportunity.repliesDisabledAt ||
            !state || !['NEW', 'AUTO_QUEUED'].includes(state.status) ? 'REPLY_OPPORTUNITY_NOT_ACTIONABLE'
          : !opportunity.externalPostId ? 'REPLY_TARGET_REQUIRED'
          : !root.providerIdentifier || !(CONTROLLED_REPLY_PLATFORMS as readonly string[]).includes(canonicalControlledPlatform(root.providerIdentifier)) ? 'CONTROLLED_PLATFORM_UNSUPPORTED'
          : root.integrationId && root.accountSelectionMode == null ? 'SEND_BINDING_RECONFIRMATION_REQUIRED' : null;
        if (!reason) {
          try {
            const settings = JSON.parse(root.settings || '{}');
            if (!settings || typeof settings !== 'object' || Array.isArray(settings)) reason = 'CONTENT_NOT_ENQUEUEABLE';
            else if (!hasControlledReplyTarget(root.providerIdentifier!, {
              ...settings,
              ...controlledReplySettings(root.providerIdentifier!, opportunity!.externalPostId!, opportunity!.externalPostUrl),
            })) reason = 'REPLY_TARGET_REQUIRED';
          } catch {
            reason = 'CONTENT_NOT_ENQUEUEABLE';
          }
        }
        queuedReplyEnqueue = { allowed: reason === null, reason };
      }
      const accountBlock = intent && (intent.integrationId || root.accountResolution === 'PRESELECTION_REQUIRED') &&
          (['QUEUED', 'RESERVED'].includes(intent.status) ||
            (root.state === 'DRAFT' && canChangePostAccount(root, intent, executions, segments))) &&
          root.publishMethod === 'EXTENSION' && !intent.hasConfirmedSegments
        ? await controlledAccountSelectionBlockIn(tx, intent, root) : null;
      const heldRoot = accountBlock === 'SEND_BINDING_RECONFIRMATION_REQUIRED'
        ? { ...root, accountResolution: 'PRESELECTION_REQUIRED' } : root;
      const summary = sendBusinessSummary(heldRoot, intent, executions, segments, blockCode, modeState.mode === 'CONTROLLED', continuing, queuedReplyEnqueue);
      const legacyRetryRevision = !blockCode && modeState.mode === 'CONTROLLED'
        ? await this.legacyPostRetryRevision(tx, root) : null;
      if (legacyRetryRevision) summary.allowedActions.retry.reason = 'LEGACY_POST_RETRY_REVIEW_REQUIRED';
      const serverNow = new Date();
      let nextSendNotBefore: Date | null = null;
      let blockingExecutionId: string | null = null;
      let reason: string | null = blockCode ?? (summary.paused ? 'ACCOUNT_BINDINGS_NOT_ENABLED' : null);
      const reviewExecution = executions.find(execution => execution.id === intent?.activeExecutionId);
      const reviewSegment = segments.find(segment => segment.executionId === reviewExecution?.id && segment.segmentIndex === 0);
      const publicationReview = !summary.hasConfirmedSegments && hasPublicationEvidence(segments,
        readYouTubeDraftRetry(intent?.context) ?? (reviewExecution && reviewSegment ? recordedYouTubeDraft(reviewExecution, reviewSegment) : undefined));
      if (publicationReview) summary.allowedActions.retry = { allowed: false, reason: 'SEND_PUBLICATION_REVIEW_REQUIRED' };
      reason ??= publicationReview ? 'SEND_PUBLICATION_REVIEW_REQUIRED' : accountBlock;
      if (!reason && intent && ['QUEUED', 'RESERVED'].includes(intent.status) && await this.legacyStopRequiredIn(tx, intent, serverNow))
        reason = 'SEND_RECONCILIATION_REQUIRED';
      const localVideo = localOpfsVideo(root.image);
      if (!reason && localVideo && intent?.status === 'QUEUED' && (!root.publishDate || root.publishDate <= serverNow)) {
        const owner = await tx.extensionNode.findFirst({
          where: { organizationId: org, nodeId: localVideo.ownerNodeId, status: 'ACTIVE',
            lastSeenAt: { gt: new Date(serverNow.getTime() - NODE_ONLINE_MS) } },
          select: { id: true },
        });
        if (!owner) reason = 'LOCAL_VIDEO_OWNER_OFFLINE';
      }
      const activeUpload = intent?.activeExecutionId
        ? executions.find(execution => execution.id === intent.activeExecutionId && isLongNativeMediaExecution(execution))
        : undefined;
      if (!reason && activeUpload?.status === 'SENDING' && activeUpload.leaseExpiresAt <= serverNow &&
          segments.some(segment => segment.executionId === activeUpload.id && segment.status === 'AUTHORIZED')) {
        summary.status = 'RECONCILING';
      }
      if (!reason && root.error === 'LOCAL_MEDIA_MISSING' && summary.status === 'FAILED_FINAL') reason = root.error;
      if (!blockCode && !publicationReview && summary.status === 'RECONCILING' && activeUpload) {
        const localSegment = segments.find(row => row.executionId === activeUpload.id && row.segmentIndex === 0);
        if (readYouTubeDraftRetry(intent?.context) || (localSegment && recordedYouTubeDraft(activeUpload, localSegment)))
          summary.allowedActions.retry.reason = 'YOUTUBE_DRAFT_RETRY_REQUIRED';
      }
      const activeThread = summary.status === 'PARTIAL_SUCCESS' && intent?.status === 'SENDING'
        ? executions.find(execution => execution.id === intent.activeExecutionId) : undefined;
      if (!reason && activeThread && isNativeXThread(activeThread)) {
        const threadSegments = segments.filter(segment => segment.executionId === activeThread.id);
        const account = await tx.accountWriteState.findUnique({ where: { organizationId_canonicalAccountKey: {
          organizationId: org, canonicalAccountKey: activeThread.canonicalAccountKey,
        } } });
        if (account?.activeExecutionId === activeThread.id && account.rolloutReady) {
          const continuation = await pacedXThreadContinuation(tx, activeThread, threadSegments, account, serverNow);
          if ((continuation && continuation.deadline > serverNow.getTime()) ||
              threadSegments.some(segment => segment.status === 'AUTHORIZED' && segment.submitBefore && segment.submitBefore > serverNow)) {
            summary.status = 'SENDING';
            if (continuation && continuation.notBefore > serverNow) {
              nextSendNotBefore = continuation.notBefore;
              reason = continuation.reason;
            }
          }
        }
      }
      if (!reason && (summary.status === 'RECONCILING' || summary.status === 'PARTIAL_SUCCESS'))
        reason = 'SEND_RECONCILIATION_REQUIRED';
      if (!reason && ['RESERVED', 'SENDING'].includes(intent?.status ?? '')) reason = 'SEND_IN_PROGRESS';
      if (!reason && root.state === 'QUEUE' && intent?.status === 'QUEUED') {
        const account = intent.canonicalAccountKey ? await tx.accountWriteState.findUnique({
          where: { organizationId_canonicalAccountKey: { organizationId: org, canonicalAccountKey: intent.canonicalAccountKey } },
        }) : null;
        if (!account) reason = 'ACCOUNT_BINDING_REQUIRED';
        else if (!account.rolloutReady) reason = 'ACCOUNT_COORDINATION_AUDIT_REQUIRED';
        else if (account.activeExecutionId) {
          blockingExecutionId = await this.expiredXReviewExecutionIn(tx, account, serverNow);
          reason = blockingExecutionId ? 'ACCOUNT_REVIEW_REQUIRED' : 'ACCOUNT_WRITE_BUSY';
        }
        else {
          if (root.publishDate && root.publishDate > serverNow) {
            nextSendNotBefore = root.publishDate;
            reason = 'SEND_NOT_DUE';
          }
          try {
            const next = await this.accountWriteNotBeforeIn(tx, intent, account, 0, serverNow);
            if (next && next > serverNow && (!nextSendNotBefore || next > nextSendNotBefore)) {
              nextSendNotBefore = next;
              reason = 'ACCOUNT_WRITE_INTERVAL';
            }
          } catch (error) {
            if (!(error instanceof ForbiddenException || error instanceof BadRequestException)) throw error;
            reason = /^[A-Z][A-Z0-9_]*$/.test(error.message) ? error.message : 'SEND_POLICY_BLOCKED';
            nextSendNotBefore = null;
          }
        }
      }
      // This is a known lower bound, never a send permit or an exact execution estimate.
      return { ...summary, ...(legacyRetryRevision ? { legacyRetryRevision } : {}), timing: { serverNow, nextSendNotBefore, reason,
        ...(blockingExecutionId ? { blockingExecutionId } : {}),
      } };
    });
  }

  verifyPolicyIn(tx: Prisma.TransactionClient) {
    return this.policies.getSystem(tx);
  }

  // Recovery acquires the same account slot as a normal write. Validate its route first.
  async assertXThreadResumeAccountIn(tx: Prisma.TransactionClient, execution: SendExecution, intent: SendIntent) {
    const org = execution.organizationId;
    await this.verifyPolicyIn(tx);
    if (await this.modes.legacyAccountBlockedIn(tx, org, execution.integrationId))
      reject('LEGACY_ACCOUNT_DRAIN_REQUIRED');
    const owner = (intent.policySnapshot as { policyOwnerUserId?: string }).policyOwnerUserId;
    if (!owner) throw new ForbiddenException('SEND_POLICY_OWNER_UNAVAILABLE');
    await this.assertMember(tx, org, owner);
    const [integration, relation] = await Promise.all([
      tx.integration.findFirst({ where: { id: execution.integrationId, organizationId: org, disabled: false, deletedAt: null } }),
      tx.integrationProject.findFirst({ where: {
        organizationId: org, projectId: execution.projectId, integrationId: execution.integrationId, disabled: false,
      } }),
    ]);
    if (!integration || integration.inBetweenSteps || !relation ||
        !matchesSendActor(execution.target as unknown as SendActor, {
          id: integration.internalId, idNamespace: integration.identityNamespace!,
        }))
      throw new ForbiddenException('SEND_ACCOUNT_UNAVAILABLE');
  }

  async claimProjectActive(org: string, project: string) {
    try {
      await this.projects.assertProjectActive(org, project);
      return true;
    } catch {
      return false;
    }
  }

  private async enrollAccountIn(
    tx: Prisma.TransactionClient,
    organizationId: string,
    integrationId: string,
    canonicalAccountKey: string
  ) {
    const account = await tx.accountWriteState.upsert({
      where: { organizationId_canonicalAccountKey: { organizationId, canonicalAccountKey } },
      create: { id: canonicalAccountKey, organizationId, integrationId, canonicalAccountKey, rolloutReady: true },
      // Existing administrator switches, quarantine, clocks and ownership are authoritative.
      update: {},
    });
    console.log('[sending-account] enrollment result', { organizationId, integrationId,
      rolloutReady: account.rolloutReady, revision: account.revision });
    return account;
  }

  async recoverExpiredAccountWriters(now = new Date()): Promise<void> {
    const limit = 50;
    const candidates = await this.db.accountWriteState.findMany({
      where: { rolloutReady: true, activeExecutionId: { not: null },
        ...(this.writerRecoveryAfter ? { id: { gt: this.writerRecoveryAfter } } : {}) },
      orderBy: { id: 'asc' }, take: limit, select: { id: true },
    });
    this.writerRecoveryAfter = candidates.length === limit ? candidates[limit - 1].id : undefined;
    for (const candidate of candidates) {
      try {
        await sendTransaction(this.db, async tx => {
          const account = await tx.accountWriteState.findUnique({ where: { id: candidate.id } });
          if (account) await releaseExpiredAccountWriterIn(tx, account, now);
        }, { backoffOnConflict: true });
      } catch (error) {
        this.logger.warn(`Expired writer recovery failed for account ${candidate.id}: ${(error as { code?: string })?.code ?? 'UNKNOWN_ERROR'}`);
      }
    }
  }

  private xDraftRequiresReview(execution: SendExecution, segment: SendSegment): boolean {
    return execution.kind === 'EXTENSION' && execution.platform === 'x' &&
      ['SENDING', 'RECONCILING'].includes(execution.status) &&
      !segment.authorizedAt && !segment.submitBefore && !segment.permitHash &&
      (segment.status === 'UNKNOWN' || (segment.status === 'PENDING' &&
        (segment.result as { status?: string } | null)?.status === 'draft_exposed'));
  }

  private async expiredXReviewExecutionIn(tx: Prisma.TransactionClient, account: AccountWriteState, now: Date) {
    if (!account.activeExecutionId) return null;
    const execution = await tx.sendExecution.findFirst({
      where: { id: account.activeExecutionId, organizationId: account.organizationId,
        canonicalAccountKey: account.canonicalAccountKey, kind: 'EXTENSION', platform: 'x',
        leaseExpiresAt: { lte: now }, status: { in: ['SENDING', 'RECONCILING'] } },
    });
    if (!execution) return null;
    const segments = await tx.sendSegment.findMany({
      where: { organizationId: execution.organizationId, executionId: execution.id, status: { in: ['PENDING', 'UNKNOWN'] } },
    });
    return segments.some(segment => this.xDraftRequiresReview(execution, segment)) ? execution.id : null;
  }

  private manualReplyRetryContext(intent: SendIntent) {
    if (intent.action !== 'REPLY' || intent.sendOrigin !== 'AUTOMATION') return undefined;
    return sendJson({ ...(intent.context as Record<string, unknown> | null), manualReplyRetry: true });
  }

  private async admissionIntent(tx: Prisma.TransactionClient, intent: SendIntent): Promise<SendIntent> {
    if (intent.sendOrigin !== 'AUTOMATION') return intent;
    const context = intent.context as { manualReplyRetry?: boolean; manualPostNow?: boolean } | null;
    if (intent.action === 'POST') return context?.manualPostNow === true ? { ...intent, sendOrigin: 'MANUAL' } : intent;
    // Earlier owner retries recorded the decision by superseding the original execution.
    const manualRetry = context?.manualReplyRetry === true || await tx.sendExecution.findFirst({
      where: { organizationId: intent.organizationId, sendIntentId: intent.id, status: 'RETRY_REQUESTED' },
      select: { id: true },
    });
    return manualRetry ? { ...intent, sendOrigin: 'MANUAL' } : intent;
  }

  private async replyAlreadyPublishedIn(tx: Prisma.TransactionClient, post: import('@prisma/client').Post) {
    return post.state === 'PUBLISHED' || !!post.releaseId || !!post.releaseURL ||
      !!await tx.sendSegment.findFirst({
        where: { organizationId: post.organizationId, postId: post.id, status: 'CONFIRMED' },
        select: { id: true },
      });
  }

  async preparationTimingIn(tx: Prisma.TransactionClient, intent: SendIntent,
    account: AccountWriteState, index: number, now: Date) {
    const plan = await this.quotas.resolve(tx, await this.admissionIntent(tx, intent), account, index, now);
    return { notBefore: accountWriteNotBefore(account, plan.gapMs), gapMs: plan.gapMs };
  }

  async accountWriteNotBeforeIn(tx: Prisma.TransactionClient, intent: SendIntent,
    account: AccountWriteState, index: number, now: Date) {
    return (await this.preparationTimingIn(tx, intent, account, index, now)).notBefore;
  }

  private async legacyStopRequiredIn(tx: Prisma.TransactionClient, intent: SendIntent, now: Date) {
    const attempts = await tx.sendExecution.findMany({ where: {
      organizationId: intent.organizationId, sendIntentId: intent.id, kind: 'EXTENSION',
      OR: [
        { status: 'EXPIRED' },
        ...(intent.activeExecutionId ? [{ id: intent.activeExecutionId, status: 'RESERVED', leaseExpiresAt: { lte: now } }] : []),
      ],
    }, select: { context: true } });
    return attempts.some(attempt =>
      (attempt.context as { authorizationMode?: string } | null)?.authorizationMode !== 'NATIVE_FLOW_V1');
  }

  async claimabilityReasonIn(
    tx: Prisma.TransactionClient,
    org: string,
    post: import('@prisma/client').Post,
    session: import('@prisma/client').ExtensionNodeSession,
    action: 'POST' | 'REPLY',
    now: Date
  ) {
    const intent = post.sendIntentId
      ? await tx.sendIntent.findUnique({ where: { id: post.sendIntentId } }) : null;
    if (!intent) return 'SEND_INTENT_MISSING';
    if (intent.organizationId !== org || intent.rootPostId !== post.id || intent.projectId !== post.projectId || intent.action !== action || intent.platform !== canonicalControlledPlatform(post.providerIdentifier!)) return 'SEND_INTENT_MISMATCH';
    if (intent.routeRevision !== post.routeRevision || intent.contentRevision !== post.contentRevision) return 'SEND_INTENT_REVISION_MISMATCH';
    if (!['QUEUED', 'RESERVED'].includes(intent.status)) return 'SEND_INTENT_NOT_QUEUED';
    if (intent.hasConfirmedSegments) return 'SEND_INTENT_ALREADY_PARTIALLY_CONFIRMED';
    if (await this.publicationReviewRequiredIn(tx, intent)) return 'SEND_PUBLICATION_REVIEW_REQUIRED';
    const oldVideoRetry = await this.legacyAutomaticVideoRetryIn(tx, intent, post.image);
    if (oldVideoRetry) {
      if (intent.status === 'QUEUED' && !intent.activeExecutionId && !post.claimedAt && !post.releaseId && !post.releaseURL) {
        // The former automatic retry never had a replacement writer. Restore its proven stop
        // so the existing manual Retry can resume it while retaining the receipt and pacing.
        await tx.sendExecution.update({ where: { id: oldVideoRetry.id }, data: { status: 'FAILED_FINAL' } });
        await tx.sendIntent.update({ where: { id: intent.id }, data: { status: 'FAILED_FINAL', revision: { increment: 1 } } });
        await tx.post.update({ where: { id: post.id }, data: { state: 'ERROR', error: 'SEND_DEFINITELY_NOT_SUBMITTED' } });
      }
      return 'SEND_DEFINITELY_NOT_SUBMITTED';
    }
    if (await this.legacyStopRequiredIn(tx, intent, now)) return 'SEND_RECONCILIATION_REQUIRED';
    const planBlock = action === 'POST' && post.operationPlanId ? redditPlanScheduleBlock(post) : undefined;
    if (planBlock) return planBlock;
    if (action === 'REPLY' && await this.replyAlreadyPublishedIn(tx, post)) return 'CONTENT_ALREADY_SUBMITTED';
    if (!session.integrationId || session.verificationStatus !== 'VERIFIED') return 'SESSION_NOT_VERIFIED_OR_EXPIRED';
    const block = await controlledAccountSelectionBlockIn(tx, intent, post, session.integrationId);
    if (block === 'SEND_BINDING_RECONFIRMATION_REQUIRED' && post.accountResolution !== 'PRESELECTION_REQUIRED')
      await requireControlledAccountSelectionIn(tx, intent);
    if (block) return block;
    const owner = (intent.policySnapshot as { policyOwnerUserId?: string }).policyOwnerUserId;
    const member = owner ? await tx.userOrganization.findUnique({
      where: { userId_organizationId: { userId: owner, organizationId: org } },
    }) : null;
    if (!member || member.disabled) return 'POLICY_OWNER_UNAVAILABLE';
    const integration = await tx.integration.findFirst({ where: {
      id: session.integrationId, organizationId: org, disabled: false, deletedAt: null,
    } });
    const relation = await tx.integrationProject.findFirst({ where: {
      organizationId: org, projectId: intent.projectId, integrationId: session.integrationId, disabled: false,
    } });
    const actor = session.accountIdentity as { id?: string; namespace?: string } | null;
    if (await this.modes.legacyAccountBlockedIn(tx, org, session.integrationId)) return 'LEGACY_ACCOUNT_BLOCKED';
    if (!integration) return 'INTEGRATION_UNAVAILABLE';
    if (integration.inBetweenSteps) return 'INTEGRATION_SETUP_INCOMPLETE';
    if (!relation) return 'PROJECT_INTEGRATION_UNAVAILABLE';
    if (action === 'REPLY' && relation.engageEnabled !== true) return 'PROJECT_ENGAGE_DISABLED';
    if (canonicalControlledPlatform(integration.providerIdentifier) !== intent.platform) return 'INTEGRATION_PLATFORM_MISMATCH';
    if (!integration.identityNamespace || integration.identityNamespace === 'legacy') return 'INTEGRATION_IDENTITY_UNAVAILABLE';
    if (!actor?.id || !actor.namespace || !matchesSendActor({ id: integration.internalId, idNamespace: integration.identityNamespace }, { id: actor.id, idNamespace: actor.namespace })) return 'SESSION_ACCOUNT_MISMATCH';
    if (intent.integrationId && (intent.integrationId !== session.integrationId || post.integrationId !== intent.integrationId || !intent.target || !matchesSendActor(intent.target as unknown as SendActor, { id: actor.id, idNamespace: actor.namespace }))) return 'SEND_TARGET_ACCOUNT_MISMATCH';
    let account = await tx.accountWriteState.findFirst({ where: {
      organizationId: org, integrationId: session.integrationId,
      ...(intent.canonicalAccountKey ? { canonicalAccountKey: intent.canonicalAccountKey } : {}),
    } }) ?? await this.enrollAccountIn(tx, org, session.integrationId,
      intent.canonicalAccountKey ?? canonicalSendAccount(org, integration.providerIdentifier,
        integration.identityNamespace, integration.internalId));
    if (account) account = await releaseExpiredAccountWriterIn(tx, account, now);
    if (!account?.rolloutReady) return 'ACCOUNT_NOT_READY';
    if (account.activeExecutionId)
      return await this.expiredXReviewExecutionIn(tx, account, now) ? 'ACCOUNT_REVIEW_REQUIRED' : 'ACCOUNT_EXECUTION_ACTIVE';
    if (account.nextWriteNotBefore && account.nextWriteNotBefore > now) return 'ACCOUNT_COOLDOWN_ACTIVE';
    if (intent.activeExecutionId) {
      const previous = await tx.sendExecution.findUnique({ where: { id: intent.activeExecutionId } });
      if (!previous || previous.status !== 'RESERVED' || previous.leaseExpiresAt > now) return 'INTENT_EXECUTION_UNAVAILABLE';
    }
    try {
      // OPTIONAL work uses the verified candidate actor before first-claim binding.
      const candidate = { ...intent, canonicalAccountKey: account.canonicalAccountKey };
      const plan = await this.quotas.resolve(tx, await this.admissionIntent(tx, candidate), account, 0, now);
      const next = accountWriteNotBefore(account, plan.gapMs);
      if (next && next > now) return 'ACCOUNT_COOLDOWN_ACTIVE';
      await this.quotas.assertAvailable(tx, org, plan.budgets, now);
    } catch (error) {
      if (error instanceof ForbiddenException || error instanceof BadRequestException)
        return /^[A-Z][A-Z0-9_]*$/.test(error.message) ? error.message : 'SEND_POLICY_BLOCKED';
      throw error;
    }
    return null;
  }


  async claimableIn(tx: Prisma.TransactionClient, org: string, post: import('@prisma/client').Post, session: import('@prisma/client').ExtensionNodeSession, action: 'POST' | 'REPLY', now: Date) {
    return (await this.claimabilityReasonIn(tx, org, post, session, action, now)) === null;
  }

  private async chain(
    tx: Prisma.TransactionClient,
    org: string,
    rootId: string
  ) {
    const root = await tx.post.findFirst({
      where: { id: rootId, organizationId: org, deletedAt: null },
    });
    if (!root || root.parentPostId)
      throw new NotFoundException('SEND_ROOT_NOT_FOUND');
    const rows = await tx.post.findMany({
      where: { organizationId: org, group: root.group, deletedAt: null },
    });
    const chain = [root];
    for (;;) {
      const children = rows.filter(
        (p) => p.parentPostId === chain[chain.length - 1].id
      );
      if (!children.length) break;
      if (children.length !== 1 || chain.some((p) => p.id === children[0].id))
        reject('INVALID_SEND_CHAIN');
      if (
        children[0].projectId !== root.projectId ||
        children[0].providerIdentifier !== root.providerIdentifier
      )
        reject('INVALID_SEND_CHAIN');
      chain.push(children[0]);
    }
    return chain;
  }

  async reallocateUnsentLegacy(org: string, userId: string): Promise<Array<{ postId: string; code: string }>> {
    const roots = await sendTransaction(this.db, async tx => {
      await this.assertMember(tx, org, userId);
      await this.assertControlledIn(tx, org);
      return tx.post.findMany({
        where: {
          organizationId: org, deletedAt: null, state: 'QUEUE', parentPostId: null,
          sendIntentId: null, releaseId: null,
          OR: [{ executionProtocol: null }, { executionProtocol: { not: 'ACCOUNT_BOUND_V1' } }],
        },
        orderBy: { id: 'asc' }, take: 5001,
      });
    });
    if (roots.length > 5000)
      return [{ postId: roots[5000].id, code: 'SEND_MODE_REALLOCATION_TOO_LARGE' }];
    const active = new Set(await sendTransaction(this.db, tx => this.modes.activeLegacyPostIdsIn(tx, org)));
    const issues: Array<{ postId: string; code: string }> = [];
    for (const root of roots) {
      if (active.has(root.id)) continue;
      try {
        const origin = root.sendOrigin === 'MANUAL' || root.sendOrigin === 'AUTOMATION'
          ? root.sendOrigin
          : root.source === 'engage' || root.operationPlanId || (root.source && root.source !== 'calendar')
          ? 'AUTOMATION' : 'MANUAL';
        await this.enqueue(org, root.id, {
          userId, origin, modeHandover: true,
          ...(root.integrationId ? { explicitIntegrationId: root.integrationId } : {}),
        });
      } catch (error) {
        const response = error instanceof HttpException ? error.getResponse() : null;
        const responseCode = response && typeof response === 'object'
          ? (response as { code?: unknown }).code : undefined;
        const code = [responseCode, error instanceof Error ? error.message : undefined].find(
          (value): value is string => typeof value === 'string' && value === value.trim() && /^[A-Z][A-Z0-9_]{2,100}$/.test(value)
        );
        issues.push({ postId: root.id, code: code ?? 'SEND_MODE_REALLOCATION_FAILED' });
      }
    }
    return issues;
  }

  /** Explicit scheduling is separate from idempotent enqueue; an idle intent keeps its identity. */
  async rescheduleQueuedPost(org: string, rootId: string, user: string, publishDate: Date,
    expectedRouteRevision?: number, expectedContentRevision?: number, publishNow = false, selection?: { integrationId: string; requestId: string; reviewedExecutionId?: string }) {
    if (!Number.isFinite(publishDate.getTime())) throw new BadRequestException('INVALID_PUBLISH_DATE');
    if (selection && (!publishNow || typeof selection.integrationId !== 'string' || !selection.integrationId.trim() || selection.integrationId.length > 128 || typeof selection.requestId !== 'string' || !selection.requestId.trim() || selection.requestId.length > 128)) throw new BadRequestException('INVALID_ACCOUNT_CHANGE_REQUEST');
    const requestedAt = publishNow ? new Date() : null;
    await this.enabled(org);
    await this.assertMember(this.db, org, user);
    const scope = await this.db.post.findFirst({ where: { id: rootId, organizationId: org, deletedAt: null, parentPostId: null } });
    if (!scope?.projectId) reject('SEND_PROJECT_REQUIRED');
    await this.projects.assertProjectActive(org, scope.projectId!);
    return sendTransaction(this.db, async tx => {
      await this.assertControlledIn(tx, org);
      await this.assertMember(tx, org, user);
      const posts = await this.chain(tx, org, rootId), root = posts[0];
      const receiptKey = { organizationId: org, userId: user, operation: `post-now-account:${rootId}`, requestId: selection?.requestId ?? '' };
      // The client date is irrelevant for immediate sends; retries retain the same account request.
      const fingerprint = selection ? sendHash({ rootId, expectedRouteRevision, expectedContentRevision, integrationId: selection.integrationId, ...(selection.reviewedExecutionId ? { reviewedExecutionId: selection.reviewedExecutionId } : {}) }) : '';
      if (selection) {
        const prior = await tx.sendMutationReceipt.findUnique({ where: { organizationId_userId_operation_requestId: receiptKey } });
        if (prior) {
          if (prior.requestHash !== fingerprint) reject('REQUEST_ID_CONFLICT');
          const accepted = prior.result as { sendIntentId?: string; routeRevision?: number };
          if (root.projectId !== scope.projectId || root.sendIntentId !== accepted.sendIntentId || root.integrationId !== selection.integrationId || root.routeRevision !== accepted.routeRevision || root.contentRevision !== expectedContentRevision) reject('SEND_CONTENT_REVISION_CONFLICT');
          return root;
        }
      }
      const intent = root.sendIntentId ? await tx.sendIntent.findFirst({ where: { id: root.sendIntentId, organizationId: org, rootPostId: rootId, projectId: scope.projectId! } }) : null;
      if (readYouTubeDraftRetry(intent?.context)) reject('YOUTUBE_DRAFT_RETRY_REQUIRED');
      const recovering = selection && intent?.status === 'RECONCILING';
      if (!intent || (selection ? !['QUEUE', 'ERROR'].includes(root.state) : root.state !== 'QUEUE') || root.publishMethod !== 'EXTENSION' || intent.action !== 'POST' ||
          root.projectId !== scope.projectId || root.integrationId !== intent.integrationId ||
          (intent.status === 'FAILED_FINAL' && root.state !== 'ERROR') ||
          canonicalControlledPlatform(root.providerIdentifier!) !== intent.platform ||
          (selection ? (!recovering && !['QUEUED', 'RESERVED', 'FAILED_FINAL'].includes(intent.status)) || (intent.status === 'RESERVED' && !intent.activeExecutionId) : intent.status !== 'QUEUED' || !!intent.activeExecutionId) || intent.hasConfirmedSegments ||
          posts.some(post => (selection ? !['QUEUE', 'ERROR'].includes(post.state) : post.state !== 'QUEUE') || post.sendIntentId !== intent.id || post.releaseId || post.releaseURL || post.claimedAt))
        reject('SEND_RESCHEDULE_UNSAFE');
      if (!Number.isSafeInteger(expectedRouteRevision) || !Number.isSafeInteger(expectedContentRevision) ||
          root.routeRevision !== expectedRouteRevision || root.contentRevision !== expectedContentRevision ||
          intent.routeRevision !== expectedRouteRevision || intent.contentRevision !== expectedContentRevision)
        reject('SEND_CONTENT_REVISION_CONFLICT');
      assertControlledNativeMediaPost(posts);
      if (!recovering && await this.publicationReviewRequiredIn(tx, intent)) reject('SEND_PUBLICATION_REVIEW_REQUIRED');
      if (!selection && publishNow && await controlledAccountSelectionBlockIn(tx, intent, root) === 'SEND_BINDING_RECONFIRMATION_REQUIRED')
        reject('SEND_BINDING_RECONFIRMATION_REQUIRED');
      if (!selection && (await tx.sendExecution.count({ where: { organizationId: org, sendIntentId: intent.id,
        status: { notIn: ['FAILED_FINAL', 'CANCELLED', 'EXPIRED'] } } }) ||
          await tx.sendSegment.count({ where: { organizationId: org, execution: { sendIntentId: intent.id }, status: { not: 'NOT_SUBMITTED' } } })))
        reject('SEND_RESCHEDULE_UNSAFE');
      const protectedIds = new Set(await this.modes.activeLegacyPostIdsIn(tx, org));
      if (posts.some(post => protectedIds.has(post.id))) reject('LEGACY_CONTENT_DRAIN_REQUIRED');
      let route: Awaited<ReturnType<SendBindingService['resolveForEnqueueInTransaction']>> = null;
      let revocable: SendExecution[] = [];
      let supersededExecutionId: string | undefined;
      if (selection) {
        if (await controlledAccountSelectionBlockIn(tx, intent, root) === 'SEND_BINDING_RECONFIRMATION_REQUIRED')
          root.accountResolution = 'PRESELECTION_REQUIRED';
        if (intent.platform === 'reddit' &&
            typeof (intent.context as any)?.redditFlairSelectionExecutionId === 'string')
          reject('REDDIT_FLAIR_OPTIONS_CHANGED');
        if (recovering) {
          supersededExecutionId = await this.supersedePostNowAttemptIn(tx, org, rootId, intent, requestedAt!, selection.reviewedExecutionId);
        } else {
          const executions = await tx.sendExecution.findMany({ where: { organizationId: org, sendIntentId: intent.id } });
          const segments = await tx.sendSegment.findMany({ where: { organizationId: org, execution: { sendIntentId: intent.id } } });
          if (canChangePostAccount(root, intent, executions, segments)) {
            revocable = executions.filter(execution => !isAccountChangeRevokedExecution(execution));
            if (revocable.some(execution => {
              const payload = execution.payload as Array<{ id?: string; contentHash?: string }>;
              return payload.length !== posts.length || posts.some((post,index) => payload[index]?.id !== post.id || payload[index]?.contentHash !== postSendHash(post));
            }) || (revocable.length && await tx.sendQuotaReservation.count({ where: { organizationId: org, executionId: { in: revocable.map(execution => execution.id) } } })))
              reject('SEND_ACCOUNT_CHANGE_UNSAFE');
          } else if (!sendBusinessSummary(root, intent, executions, segments, null, true).allowedActions.retry.allowed) {
            reject('SEND_ACCOUNT_CHANGE_UNSAFE');
          }
        }
        route = await this.bindings.resolveForEnqueueInTransaction(tx, org, root.projectId!, intent.platform, 'POST', selection.integrationId, false);
        if (!route || route.integrationId !== selection.integrationId) reject('SEND_BINDING_REQUIRED');
        if (root.providerIdentifier === 'linkedin-page' && route.providerIdentifier !== 'linkedin-page') throw new BadRequestException('LINKEDIN_COMPANY_ACCOUNT_REQUIRED');
        await this.enrollAccountIn(tx, org, route.integrationId, route.canonicalAccountKey);
      }
      const scheduledAt = sendRetryFloor(await tx.sendSegment.findMany({
          where: { organizationId: org, execution: { sendIntentId: intent.id }, status: 'NOT_SUBMITTED' },
          select: { status: true, result: true },
        }), requestedAt ?? publishDate);
      const revision = root.routeRevision + (route ? 1 : 0);
      await this.revokePreparationsIn(tx, org, revocable, requestedAt!, selection?.requestId ?? '', revision);
      const saved = await tx.sendIntent.updateMany({ where: { id: intent.id, organizationId: org, revision: intent.revision, activeExecutionId: intent.activeExecutionId, status: intent.status, fencingVersion: intent.fencingVersion },
        data: { ...(selection ? { activeExecutionId: null, status: 'QUEUED', ...(revocable.length || supersededExecutionId ? { fencingVersion: { increment: 1 } } : {}) } : {}), revision: { increment: 1 }, context: sendJson({ ...(intent.context as Record<string, unknown> | null), manualPostNow: publishNow, ...(route ? { explicitAccountSelection: route!.integrationId } : {}) }),
          ...(route ? { integrationId: route.integrationId, canonicalAccountKey: route.canonicalAccountKey, target: sendJson(route.targetAccount), routeRevision: revision,
            policySnapshot: sendJson(await this.policies.snapshotInTransaction(tx, user)) } : {}) } });
      if (saved.count !== 1) reject('SEND_INTENT_CHANGED');
      for (const post of posts) {
        const updated = await tx.post.updateMany({ where: { organizationId: org, id: post.id, state: post.state, sendIntentId: intent.id, releaseId: null, releaseURL: null, claimedAt: null, routeRevision: post.routeRevision, contentRevision: post.contentRevision },
          data: { ...(selection ? { state: 'QUEUE', error: null } : {}), publishDate: scheduledAt, sendTarget: withPublishNowRequestedAt(route?.targetAccount ?? post.sendTarget, post.parentPostId ? null : requestedAt),
            ...(route ? { integrationId: route.integrationId, routeRevision: revision, accountSelectionMode: 'EXPLICIT', accountResolution: 'RESOLVED', bindingSource: route.bindingSource, bindingSourceRevision: route.bindingRevision } : {}) } });
        if (updated.count !== 1) reject('SEND_RESCHEDULE_UNSAFE');
      }
      if (selection) await tx.sendMutationReceipt.create({ data: { ...receiptKey, requestHash: fingerprint,
        result: { rootPostId: rootId, sendIntentId: intent.id, integrationId: selection.integrationId, routeRevision: revision,
          previousIntegrationId: intent.integrationId, previousRouteRevision: intent.routeRevision, previousTarget: intent.target, revokedExecutionIds: revocable.map(execution => execution.id),
          ...(supersededExecutionId ? { supersededExecutionId } : {}) } } });
      console.log('[post-now] original queued post updated', { rootPostId: rootId, sendIntentId: intent.id, requestId: selection?.requestId, integrationId: route?.integrationId ?? intent.integrationId, routeRevision: revision, publishNow });
      return tx.post.findUniqueOrThrow({ where: { id: rootId } });
    });
  }

  /** Shared atomic revocation; immutable attempt payload and positive/unknown receipt handling remain unchanged. */
  private async revokePreparationsIn(
    tx: Prisma.TransactionClient,
    org: string,
    revocable: SendExecution[],
    now: Date,
    requestId: string,
    revision: number
  ) {
    for (const execution of revocable.sort((a, b) =>
      a.canonicalAccountKey.localeCompare(b.canonicalAccountKey)
    )) {
      const account = await tx.accountWriteState.findUniqueOrThrow({
        where: {
          organizationId_canonicalAccountKey: {
            organizationId: org,
            canonicalAccountKey: execution.canonicalAccountKey,
          },
        },
      });
      const locked = await tx.accountWriteState.updateMany({
        where: { id: account.id, revision: account.revision },
        data: {
          revision: { increment: 1 },
          ...(account.activeExecutionId === execution.id
            ? { activeExecutionId: null }
            : {}),
        },
      });
      if (locked.count !== 1) reject('ACCOUNT_WRITE_STATE_CHANGED');
      const canceled = await tx.sendExecution.updateMany({
        where: {
          id: execution.id,
          organizationId: org,
          status: execution.status,
          startedAt: null,
          routeRevision: execution.routeRevision,
          contentRevision: execution.contentRevision,
        },
        data: {
          status: 'CANCELLED',
          resolutionRevision: { increment: 1 },
          lastProgressAt: now,
          context: sendJson({
            ...(execution.context as Record<string, unknown> | null),
            accountChangeRevocation: {
              reason: ACCOUNT_CHANGE_CANCELLATION,
              requestId: requestId,
              at: now.toISOString(),
              routeRevision: revision,
            },
          }),
        },
      });
      if (canceled.count !== 1) reject('SEND_INTENT_CHANGED');
      const segments = await tx.sendSegment.findMany({
        where: { organizationId: org, executionId: execution.id },
      });
      for (const segment of segments) {
        // Preserve the original authenticated no-permit stop receipt.
        if (segment.status === 'NOT_SUBMITTED') continue;
        const changed = await tx.sendSegment.updateMany({
          where: {
            id: segment.id,
            status: 'PENDING',
            authorizedAt: null,
            permitHash: null,
            submitBefore: null,
            confirmedAt: null,
            result: { equals: Prisma.AnyNull },
          },
          data: {
            status: 'NOT_SUBMITTED',
            result: {
              status: ACCOUNT_CHANGE_CANCELLATION,
              requestId: requestId,
            },
          },
        });
        if (changed.count !== 1) reject('SEND_ACCOUNT_CHANGE_UNSAFE');
      }
    }
  }

  /** Edit the original saved Reply before any browser authority or draft exposure. */
  async editUnsentReply(org: string, user: string, sentReplyId: string,
    body: import('../engage/dtos/engage.dto').UpdateScheduledReplyDto) {
    if (!body.requestId?.trim() || body.requestId.length > 128 ||
        !Number.isSafeInteger(body.expectedRouteRevision) || !Number.isSafeInteger(body.expectedContentRevision) ||
        body.integrationId !== undefined && body.integrationId !== null && !body.integrationId.trim())
      reject('INVALID_SEND_EDIT_REQUEST');
    const requestedAt = new Date();
    const publishDate = body.scheduledAt === null ? requestedAt : body.scheduledAt === undefined ? undefined : new Date(body.scheduledAt);
    await this.enabled(org);
    await this.assertMember(this.db, org, user);
    const scope = await this.db.engageSentReply.findFirst({ where: { id: sentReplyId, organizationId: org, removedAt: null } });
    if (!scope?.projectId) throw new NotFoundException('SAVED_REPLY_NOT_FOUND');
    await this.projects.assertProjectAccess(org, scope.projectId);
    await this.projects.assertProjectActive(org, scope.projectId);
    return sendTransaction(this.db, async tx => {
      await this.assertControlledIn(tx, org);
      await this.assertMember(tx, org, user);
      const reply = await tx.engageSentReply.findFirst({ where: { id: sentReplyId, organizationId: org, projectId: scope.projectId, postId: scope.postId, removedAt: null } });
      if (!reply) throw new NotFoundException('SAVED_REPLY_NOT_FOUND');
      const posts = await this.chain(tx, org, reply.postId), root = posts[0];
      const key = { organizationId: org, userId: user, operation: `reply-edit:${sentReplyId}`, requestId: body.requestId! };
      const fingerprint = sendHash(body);
      const prior = await tx.sendMutationReceipt.findUnique({ where: { organizationId_userId_operation_requestId: key } });
      if (prior) {
        if (prior.requestHash !== fingerprint) reject('REQUEST_ID_CONFLICT');
        return prior.result as any;
      }
      if (publishDate && (!Number.isFinite(publishDate.getTime()) || body.scheduledAt !== null && publishDate <= requestedAt))
        throw new BadRequestException('scheduledAt must be a future date');
      const intent = root.sendIntentId ? await tx.sendIntent.findFirst({ where: { id: root.sendIntentId, organizationId: org, rootPostId: root.id, projectId: scope.projectId } }) : null;
      const executions = intent ? await tx.sendExecution.findMany({ where: { organizationId: org, sendIntentId: intent.id } }) : [];
      const segments = executions.length ? await tx.sendSegment.findMany({ where: { organizationId: org, executionId: { in: executions.map(e => e.id) } } }) : [];
      if (root && intent && await controlledAccountSelectionBlockIn(tx, intent, root) === 'SEND_BINDING_RECONFIRMATION_REQUIRED')
        root.accountResolution = 'PRESELECTION_REQUIRED';
      if (posts.length !== 1 || root.source !== 'engage' || root.projectId !== scope.projectId || !intent ||
          !canEditUnsentReply(root, intent, executions, segments) ||
          root.routeRevision !== body.expectedRouteRevision || root.contentRevision !== body.expectedContentRevision)
        reject('SEND_EDIT_UNSAFE');
      if ((await this.modes.activeLegacyPostIdsIn(tx, org)).includes(root.id)) reject('LEGACY_CONTENT_DRAIN_REQUIRED');
      const revocable = executions.filter(e => !isAccountChangeRevokedExecution(e));
      if (revocable.some(e => {
        const payload = e.payload as Array<{ id?: string; contentHash?: string }>;
        return payload.length !== 1 || payload[0]?.id !== root.id || payload[0]?.contentHash !== postSendHash(root);
      }) || revocable.length && await tx.sendQuotaReservation.count({ where: { organizationId: org, executionId: { in: revocable.map(e => e.id) } } }))
        reject('SEND_EDIT_UNSAFE');
      const keepHeldAccount = root.accountResolution === 'PRESELECTION_REQUIRED' && body.integrationId == null;
      if (keepHeldAccount && !root.integrationId) reject('SEND_BINDING_RECONFIRMATION_REQUIRED');
      const selected = body.integrationId === null && !keepHeldAccount ? undefined : body.integrationId ?? root.integrationId ?? undefined;
      const allowUnbound = !this.policies.requiresPreselection(intent.policySnapshot as any, await this.policies.lockSystemInTransaction(tx));
      const route = await this.bindings.resolveForEnqueueInTransaction(tx, org, root.projectId!, intent.platform, 'REPLY', selected, allowUnbound);
      if ((!route && !allowUnbound) || selected && route?.integrationId !== selected) reject('SEND_BINDING_REQUIRED');
      if (root.providerIdentifier === 'linkedin-page' && route?.providerIdentifier !== 'linkedin-page') reject('LINKEDIN_COMPANY_ACCOUNT_REQUIRED');
      if (route) await this.enrollAccountIn(tx, org, route.integrationId, route.canonicalAccountKey);
      const retainSelection = (body.integrationId === undefined || keepHeldAccount) &&
        (route?.integrationId ?? null) === root.integrationId;
      const selectionHold = retainSelection && root.integrationId && await controlledAccountSelectionBlockIn(tx, intent, root);
      const explicitAccount = !selectionHold && selected && (!retainSelection || root.accountSelectionMode === 'EXPLICIT');
      const routeRevision = root.routeRevision + 1, contentRevision = root.contentRevision + 1;
      await this.revokePreparationsIn(tx, org, revocable, requestedAt, body.requestId!, routeRevision);
      const target = body.scheduledAt === undefined ? preserveDispatchTarget(root.sendTarget, route?.targetAccount) : withPublishNowRequestedAt(route?.targetAccount, null);
      const changed = await tx.post.updateMany({ where: { id: root.id, organizationId: org, projectId: scope.projectId,
        state: root.state, sendIntentId: intent.id, routeRevision: root.routeRevision, contentRevision: root.contentRevision,
        deletedAt: null, releaseId: null, releaseURL: null, claimedAt: null }, data: {
        ...(body.content !== undefined ? { content: body.content } : {}), ...(publishDate ? { publishDate } : {}),
        state: 'QUEUE', error: null, routeRevision, contentRevision,
        integrationId: route?.integrationId ?? null, sendTarget: target,
        accountSelectionMode: !route ? 'CURRENT_SESSION' : retainSelection ? root.accountSelectionMode : selected ? 'EXPLICIT' : 'INHERIT',
        accountResolution: selectionHold === 'SEND_BINDING_RECONFIRMATION_REQUIRED' ? 'PRESELECTION_REQUIRED'
          : retainSelection ? root.accountResolution : route ? 'RESOLVED' : 'AWAITING_CURRENT_ACTOR',
        bindingSource: retainSelection ? root.bindingSource : route?.bindingSource ?? 'CURRENT_SESSION',
        bindingSourceRevision: retainSelection ? root.bindingSourceRevision : route?.bindingRevision ?? null,
      } });
      if (changed.count !== 1) reject('SEND_CONTENT_CHANGED');
      if (body.strategy !== undefined || body.brandStrength !== undefined || body.mentions !== undefined)
        await tx.engageSentReply.update({ where: { id: sentReplyId, organizationId: org, postId: root.id }, data: { inputData: sendJson({
          ...(reply.inputData as Record<string, unknown> | null),
          ...(body.strategy !== undefined ? { strategy: body.strategy } : {}),
          ...(body.brandStrength !== undefined ? { brandStrength: body.brandStrength } : {}),
          ...(body.mentions !== undefined ? { mentions: body.mentions } : {}),
        }) } });
      const saved = await tx.sendIntent.updateMany({ where: { id: intent.id, revision: intent.revision, status: intent.status,
        activeExecutionId: intent.activeExecutionId, fencingVersion: intent.fencingVersion }, data: {
        status: 'QUEUED', activeExecutionId: null, revision: { increment: 1 },
        fencingVersion: { increment: revocable.length ? 1 : 0 }, routeRevision, contentRevision,
        integrationId: route?.integrationId ?? null, canonicalAccountKey: route?.canonicalAccountKey ?? null,
        target: route ? sendJson(route.targetAccount) : Prisma.DbNull,
        ...(explicitAccount ? { context: sendJson({ ...(intent.context as Prisma.JsonObject | null), explicitAccountSelection: route!.integrationId }) } : {}),
      } });
      if (saved.count !== 1) reject('SEND_INTENT_CHANGED');
      const updated = await tx.post.findUniqueOrThrow({ where: { id: root.id } });
      const updatedIntent = await tx.sendIntent.findUniqueOrThrow({ where: { id: intent.id } });
      const result = { id: sentReplyId, postId: root.id, post: { id: root.id, content: updated.content, state: updated.state,
        publishDate: updated.publishDate.toISOString(), routeRevision, contentRevision, integrationId: updated.integrationId },
        sending: sendBusinessSummary(updated, updatedIntent,
          await tx.sendExecution.findMany({ where: { organizationId: org, sendIntentId: intent.id } }),
          await tx.sendSegment.findMany({ where: { organizationId: org, execution: { sendIntentId: intent.id } } }), null, true),
      };
      await tx.sendMutationReceipt.create({ data: { ...key, requestHash: fingerprint, result: sendJson(result) } });
      console.log('[reply-edit] original saved', { requestId: body.requestId, sentReplyId, rootPostId: root.id, sendIntentId: intent.id, routeRevision, contentRevision });
      return result;
    });
  }

  /** Full original editor submission, using the repository's existing field mapping in this transaction. */
  async editUnsentPost(
    org: string,
    user: string,
    body: import('../dtos/posts/create.post.dto').CreatePostDto,
    write: (
      tx: Prisma.TransactionClient,
      root: import('@prisma/client').Post
    ) => Promise<import('@prisma/client').Post[]>
  ) {
    const item = body.posts[0],
      rootId = item?.value[0]?.id;
    if (
      body.posts.length !== 1 ||
      !rootId ||
      !body.requestId?.trim() ||
      body.requestId.length > 128 ||
      !Number.isSafeInteger(item.expectedRouteRevision) ||
      !Number.isSafeInteger(item.expectedContentRevision)
    )
      reject('INVALID_SEND_EDIT_REQUEST');
    if (body.inter) reject('CONTROLLED_RECURRING_OCCURRENCE_REQUIRED');
    await this.enabled(org);
    await this.assertMember(this.db, org, user);
    const scope = await this.db.post.findFirst({
      where: {
        id: rootId,
        organizationId: org,
        deletedAt: null,
        parentPostId: null,
      },
    });
    if (!scope?.projectId || body.projectId !== scope.projectId)
      reject('POST_PROJECT_MISMATCH');
    await this.projects.assertProjectActive(org, scope.projectId);
    return sendTransaction(this.db, async (tx) => {
      await this.assertControlledIn(tx, org);
      await this.assertMember(tx, org, user);
      const posts = await this.chain(tx, org, rootId),
        root = posts[0];
      const key = {
        organizationId: org,
        userId: user,
        operation: `post-edit:${rootId}`,
        requestId: body.requestId!,
      };
      const fingerprint = sendHash(body);
      const prior = await tx.sendMutationReceipt.findUnique({
        where: { organizationId_userId_operation_requestId: key },
      });
      if (prior) {
        if (prior.requestHash !== fingerprint) reject('REQUEST_ID_CONFLICT');
        return prior.result as any;
      }
      const intent = root.sendIntentId
        ? await tx.sendIntent.findFirst({
            where: {
              id: root.sendIntentId,
              organizationId: org,
              rootPostId: rootId,
              projectId: scope.projectId,
            },
          })
        : null;
      const executions = intent
        ? await tx.sendExecution.findMany({
            where: { organizationId: org, sendIntentId: intent.id },
          })
        : [];
      const segments = executions.length
        ? await tx.sendSegment.findMany({
            where: {
              organizationId: org,
              executionId: { in: executions.map((e) => e.id) },
            },
          })
        : [];
      const recovering = body.type === 'now' && intent?.status === 'RECONCILING';
      if (readYouTubeDraftRetry(intent?.context)) reject('YOUTUBE_DRAFT_RETRY_REQUIRED');
      if (intent && body.type !== 'draft' && !recovering && hasPublicationEvidence(segments))
        reject('SEND_PUBLICATION_REVIEW_REQUIRED');
      if (intent && await controlledAccountSelectionBlockIn(tx, intent, root) === 'SEND_BINDING_RECONFIRMATION_REQUIRED')
        root.accountResolution = 'PRESELECTION_REQUIRED';
      const canEditBeforeSend = canChangePostAccount(root, intent, executions, segments);
      const retryingUnsent = body.type === 'now' && !canEditBeforeSend &&
        sendBusinessSummary(root, intent, executions, segments, null, true).allowedActions.retry.allowed;
      if (
        !intent ||
        (!canEditBeforeSend && !recovering && !retryingUnsent) ||
        root.routeRevision !== item.expectedRouteRevision ||
        root.contentRevision !== item.expectedContentRevision ||
        (item.group && item.group !== root.group) ||
        canonicalControlledPlatform(
          item.providerIdentifier ??
            (item.settings as any)?.__type ??
            root.providerIdentifier!
        ) !== intent.platform
      )
        reject('SEND_EDIT_UNSAFE');
      if (body.type !== 'draft' && intent.platform === 'reddit' &&
          typeof (intent.context as any)?.redditFlairSelectionExecutionId === 'string')
        reject('REDDIT_FLAIR_OPTIONS_CHANGED');
      if (
        body.type !== 'draft' &&
        (item.publishMethod === 'api' ||
          (!item.publishMethod && root.publishMethod === 'API'))
      )
        reject('API_PUBLISHING_UNSUPPORTED_USE_EXTENSION');
      const protectedIds = new Set(
        await this.modes.activeLegacyPostIdsIn(tx, org)
      );
      if (
        posts.some(
          (p) =>
            p.state === 'PUBLISHED' || p.releaseId || p.releaseURL || p.claimedAt || protectedIds.has(p.id)
        )
      )
        reject('SEND_EDIT_UNSAFE');
      for (const value of item.value)
        if (
          value.id &&
          !posts.some((p) => p.id === value.id) &&
          (await tx.post.findUnique({ where: { id: value.id } }))
        )
          reject('SEND_EDIT_SEGMENT_SCOPE_MISMATCH');
      if (
        new Set(item.value.map((v) => v.id).filter(Boolean)).size !==
        item.value.filter((v) => v.id).length
      )
        reject('INVALID_SEND_CHAIN');
      const revocable = recovering || retryingUnsent ? [] : executions.filter(e => !isAccountChangeRevokedExecution(e));
      if (
        revocable.some((e) => {
            const payload = e.payload as Array<{
              id?: string;
              contentHash?: string;
            }>;
            return (
              payload.length !== posts.length ||
              posts.some(
                (p, i) =>
                  payload[i]?.id !== p.id ||
                  payload[i]?.contentHash !== postSendHash(p)
              )
            );
          })
      )
        reject('SEND_EDIT_UNSAFE');
      if (
        revocable.length &&
        (await tx.sendQuotaReservation.count({
          where: {
            organizationId: org,
            executionId: { in: revocable.map((e) => e.id) },
          },
        }))
      )
        reject('SEND_EDIT_UNSAFE');
      const reconfirming = item.confirmedIntegrationId !== undefined;
      if (reconfirming && (
        !['schedule', 'now'].includes(body.type) || !canEditBeforeSend ||
        root.accountResolution !== 'PRESELECTION_REQUIRED' || !root.integrationId ||
        item.accountSelectionMode !== 'EXPLICIT' || item.integration?.id !== root.integrationId ||
        item.confirmedIntegrationId !== root.integrationId
      )) reject('SEND_BINDING_RECONFIRMATION_REQUIRED');
      const withdrawnOriginal = body.type === 'draft' && root.state === 'QUEUE' &&
        (!item.integration?.id || item.integration.id === root.integrationId);
      if (root.accountResolution === 'PRESELECTION_REQUIRED' && !root.integrationId && !item.integration?.id)
        reject('SEND_BINDING_RECONFIRMATION_REQUIRED');
      const retainSelection = !reconfirming && !!root.integrationId &&
        (withdrawnOriginal || !item.integration?.id && (item.accountSelectionMode === undefined || root.accountSelectionMode !== 'EXPLICIT') ||
          root.accountResolution === 'PRESELECTION_REQUIRED' && (!item.integration?.id || item.integration.id === root.integrationId));
      const selectionHold = withdrawnOriginal ||
        (retainSelection && await controlledAccountSelectionBlockIn(tx, intent, root) === 'SEND_BINDING_RECONFIRMATION_REQUIRED');
      const selected = retainSelection ? root.integrationId!
        : item.accountSelectionMode === 'INHERIT' ? undefined : item.integration?.id;

      const allowUnbound =
        body.type === 'draft' ||
        !this.policies.requiresPreselection(
          intent.policySnapshot as any,
          await this.policies.lockSystemInTransaction(tx)
        );
      const route = await this.bindings.resolveForEnqueueInTransaction(
        tx,
        org,
        root.projectId!,
        intent.platform,
        'POST',
        selected,
        allowUnbound
      );
      if (!route && !allowUnbound) reject('SEND_BINDING_REQUIRED');
      if (
        root.providerIdentifier === 'linkedin-page' &&
        route &&
        route.providerIdentifier !== 'linkedin-page'
      )
        reject('LINKEDIN_COMPANY_ACCOUNT_REQUIRED');
      if (route)
        await this.enrollAccountIn(
          tx,
          org,
          route.integrationId,
          route.canonicalAccountKey
        );
      const now = new Date(),
        routeRevision = root.routeRevision + 1,
        contentRevision = root.contentRevision + 1;
      const supersededExecutionId = recovering
        ? await this.supersedePostNowAttemptIn(tx, org, rootId, intent, now, item.reviewedExecutionId) : undefined;
      await this.revokePreparationsIn(
        tx,
        org,
        revocable,
        now,
        body.requestId!,
        routeRevision
      );
      const written = await write(tx, root);
      if (!written.length || written[0].id !== rootId)
        reject('INVALID_SEND_CHAIN');
      if (body.type !== 'draft') assertControlledNativeMediaPost(written);
      if (recovering && (written.length !== posts.length || written.some((post, index) => post.id !== posts[index].id)))
        reject('SEND_EDIT_SEGMENT_SCOPE_MISMATCH');
      const removed = posts.filter((p) => !written.some((w) => w.id === p.id));
      for (const post of removed)
        await tx.post.update({
          where: { id: post.id },
          data: { deletedAt: now },
        });
      const state = body.type === 'draft' ? 'DRAFT' : 'QUEUE';
      for (const post of written)
        await tx.post.update({
          where: { id: post.id },
          data: {
            sendIntentId: intent.id,
            state,
            ...(recovering || retryingUnsent ? { error: null } : {}),
            ...(state === 'QUEUE'
              ? { publishDate: sendRetryFloor(segments, post.publishDate) } : {}),
            routeRevision,
            contentRevision,
            integrationId: route?.integrationId ?? null,
            sendTarget: withPublishNowRequestedAt(
              route?.targetAccount ?? null,
              body.type === 'now' && post.id === rootId ? now : null
            ),
            accountSelectionMode: retainSelection ? root.accountSelectionMode
              : !route && state !== 'DRAFT' ? 'CURRENT_SESSION' : selected ? 'EXPLICIT' : 'INHERIT',
            accountResolution: selectionHold ? 'PRESELECTION_REQUIRED'
              : retainSelection ? root.accountResolution : route ? 'RESOLVED' : state === 'DRAFT' ? 'DRAFT' : 'AWAITING_CURRENT_ACTOR',
            bindingSource: retainSelection ? root.bindingSource : route?.bindingSource ?? (state === 'DRAFT' ? null : 'CURRENT_SESSION'),
            bindingSourceRevision: retainSelection ? root.bindingSourceRevision : route?.bindingRevision ?? null,
          },
        });
      const saved = await tx.sendIntent.updateMany({
        where: {
          id: intent.id,
          revision: intent.revision,
          status: intent.status,
          activeExecutionId: intent.activeExecutionId,
          fencingVersion: intent.fencingVersion,
        },
        data: {
          status: state === 'DRAFT' ? 'CANCELLED' : 'QUEUED',
          activeExecutionId: null,
          revision: { increment: 1 },
          fencingVersion: { increment: revocable.length || supersededExecutionId ? 1 : 0 },
          ...(body.type === 'now' ? { policySnapshot: sendJson(await this.policies.snapshotInTransaction(tx, user)) } : {}),
          routeRevision,
          contentRevision,
          integrationId: route?.integrationId ?? null,
          canonicalAccountKey: route?.canonicalAccountKey ?? null,
          target: route ? sendJson(route.targetAccount) : Prisma.DbNull,
          context: sendJson({
            ...(intent.context as any),
            editableDraft: state === 'DRAFT',
            ...(!selectionHold && selected && (!retainSelection || root.accountSelectionMode === 'EXPLICIT')
              ? { explicitAccountSelection: route!.integrationId } : {}),
            manualPostNow: body.type === 'now',
          }),
        },
      });
      if (saved.count !== 1) reject('SEND_INTENT_CHANGED');
      const updated = await tx.post.findUniqueOrThrow({
          where: { id: rootId },
        }),
        updatedIntent = await tx.sendIntent.findUniqueOrThrow({
          where: { id: intent.id },
        });
      const result = {
        postId: rootId,
        integration: updated.integrationId,
        ...(reconfirming ? { confirmedIntegrationId: updated.integrationId } : {}),
        state,
        publishMethod: updated.publishMethod,
        sending: {
          ...sendBusinessSummary(
            updated,
            updatedIntent,
            await tx.sendExecution.findMany({
              where: { sendIntentId: intent.id },
            }),
            await tx.sendSegment.findMany({
              where: {
                organizationId: org,
                execution: { sendIntentId: intent.id },
              },
            }),
            null,
            true
          ),
          ...(selectionHold && state === 'QUEUE' ? {
            timing: { serverNow: now, nextSendNotBefore: null, reason: 'SEND_BINDING_RECONFIRMATION_REQUIRED' },
          } : {}),
        },
      };
      await tx.sendMutationReceipt.create({
        data: { ...key, requestHash: fingerprint, result: sendJson({ ...result, ...(supersededExecutionId ? { supersededExecutionId } : {}) }) },
      });
      console.log('[post-edit] original saved', {
        rootPostId: rootId,
        sendIntentId: intent.id,
        requestId: body.requestId,
        routeRevision,
        contentRevision,
        state,
      });
      return result;
    });
  }

  async enqueue(org: string, rootId: string, options: EnqueueSend) {
    await this.enabled(org);
    const now = options.now ?? new Date();
    const requestedAt = options.publishNow ? new Date() : null;
    const legacyRetry = options.legacyRetry;
    if (legacyRetry && (options.origin !== 'MANUAL' || !requestedAt || options.selection ||
        options.sentReplyId || options.modeHandover || (options.action && options.action !== 'POST') ||
        typeof legacyRetry.requestId !== 'string' || !legacyRetry.requestId.trim() || legacyRetry.requestId.length > 128 ||
        typeof legacyRetry.integrationId !== 'string' || !legacyRetry.integrationId.trim() || legacyRetry.integrationId.length > 128 ||
        typeof legacyRetry.expectedRecoveryRevision !== 'string' || !/^[a-f0-9]{64}$/.test(legacyRetry.expectedRecoveryRevision) ||
        legacyRetry.reviewedNotSent !== true || legacyRetry.draftsClosed !== true))
      reject('INVALID_LEGACY_POST_RETRY');
    const root = await this.db.post.findFirst({
      where: { id: rootId, organizationId: org, deletedAt: null },
    });
    if (!root?.projectId)
      throw new BadRequestException('SEND_PROJECT_REQUIRED');
    await this.projects.assertProjectActive(org, root.projectId);
    return sendTransaction(this.db, async (tx) => {
      await this.assertControlledIn(tx, org);
      const posts = await this.chain(tx, org, rootId);
      const first = posts[0];
      if (options.requireRedditPlanSchedulePending &&
          (first.providerIdentifier !== 'reddit' || first.state !== 'DRAFT' ||
            !hasRedditPlanSchedulePending(first.settings))) reject('SEND_DRAFT_CHANGED');
      const legacyKey = legacyRetry ? {
        organizationId: org, userId: options.userId, operation: `legacy-post-retry:${rootId}`, requestId: legacyRetry.requestId,
      } : null;
      const legacyFingerprint = legacyRetry ? sendHash(legacyRetry) : null;
      if (legacyKey) {
        await this.assertMember(tx, org, options.userId);
        const prior = await tx.sendMutationReceipt.findUnique({ where: { organizationId_userId_operation_requestId: legacyKey } });
        if (prior) {
          if (prior.requestHash !== legacyFingerprint) reject('REQUEST_ID_CONFLICT');
          if (first.sendIntentId !== (prior.result as { sendIntentId?: string })?.sendIntentId) reject('SEND_CONTENT_CHANGED');
          return first;
        }
      }
      if (posts.some(post => post.executionProtocol === 'LEGACY_QUARANTINED')) reject('LEGACY_CONTENT_QUARANTINED');
      const activeLegacy = new Set(await this.modes.activeLegacyPostIdsIn(tx, org));
      if (posts.some(post => activeLegacy.has(post.id))) reject('LEGACY_CONTENT_DRAIN_REQUIRED');
      if (legacyRetry && (posts.length !== 1 || first.projectId !== root.projectId ||
          await this.legacyPostRetryRevision(tx, first) !== legacyRetry.expectedRecoveryRevision))
        reject('SEND_RETRY_UNSAFE');
      if (options.modeHandover) {
        if (!first.sendIntentId) {
          if (first.state !== 'QUEUE') reject('CONTENT_NOT_ENQUEUEABLE');
          if (first.projectId !== root.projectId ||
              (first.integrationId ?? undefined) !== options.explicitIntegrationId)
            reject('SEND_CONTENT_CHANGED');
        }
        if (posts.some(post => post.releaseURL)) reject('CONTENT_ALREADY_SUBMITTED');
        const receipts = await tx.sendMutationReceipt.findMany({
          where: { organizationId: org, operation: 'autonomous-side-effect' },
          select: { result: true },
        });
        const postIds = new Set(posts.map(post => post.id));
        if (receipts.some(receipt => {
          const result = receipt.result as { status?: string; postIds?: unknown } | null;
          return result && result.status !== 'NOT_SUBMITTED' && Array.isArray(result.postIds) &&
            result.postIds.some(id => postIds.has(id));
        })) reject('AUTONOMOUS_EFFECT_RECONCILIATION_REQUIRED');
      }
      // A reviewed legacy Reddit claim is an audit/pacing fact, not a claim
      // on the new controlled intent. Clear it only with durable non-submission
      // evidence while holding the same mode lock as the transition.
      let clearReviewedRedditClaim = false;
      if ((options.modeHandover || options.requireRedditPlanSchedulePending) && posts.length === 1 &&
          first.claimedAt && !first.releaseId && !first.releaseURL && first.providerIdentifier === 'reddit' &&
          hasLegacyRedditFlairResolution(first.settings)) {
        const all = await tx.sendMutationReceipt.findMany({ where: { organizationId: org, operation: 'autonomous-side-effect' }, select: { result: true } });
        const related = all.map(row => row.result as { status?: string; postIds?: string[]; postClaim?: { claimedAt?: string } } | null)
          .filter(value => value?.postIds?.includes(first.id));
        const reviews = await tx.sendMutationReceipt.findMany({ where: { organizationId: org, operation: 'browser-reddit-flair-recovery' }, select: { result: true } });
        const reviewed = reviews.some(row => {
          const result = row.result as { postId?: string; reviewConfirmed?: boolean; claimedAt?: string; routeRevision?: number } | null;
          return result?.postId === first.id && result.reviewConfirmed === true &&
            Date.parse(result.claimedAt ?? '') === first.claimedAt!.getTime();
        });
        const exact = related.length > 0 && related.every(value =>
          Date.parse(value?.postClaim?.claimedAt ?? '') === first.claimedAt!.getTime());
        clearReviewedRedditClaim = related.length > 0 && related.every(value => value?.status === 'NOT_SUBMITTED') && (reviewed || exact);
      }
      const selection = options.selection;
      const receiptKey = {
        organizationId: org, userId: options.userId,
        operation: `queue-reply:${rootId}`, requestId: selection?.requestId ?? '',
      };
      const receiptRequestId = selection?.requestId;
      const fingerprint = receiptRequestId ? sendHash({ rootId, selection }) : '';
      if (selection || options.sentReplyId || options.modeHandover) await this.assertMember(tx, org, options.userId);
      if (receiptRequestId) {
        const receipt = await tx.sendMutationReceipt.findUnique({
          where: { organizationId_userId_operation_requestId: receiptKey },
        });
        if (receipt) {
          if (receipt.requestHash !== fingerprint) reject('REQUEST_ID_CONFLICT');
          return first;
        }
      }
      if (first.intervalInDays)
        throw new BadRequestException(
          'CONTROLLED_RECURRING_OCCURRENCE_REQUIRED'
        );
      const reply =
        first.source === 'engage'
          ? await tx.engageSentReply.findUnique({
              where: { postId: first.id },
              include: { opportunity: true },
            })
          : null;
      if (
        reply &&
        (reply.organizationId !== org || reply.projectId !== first.projectId)
      )
        reject('REPLY_SCOPE_MISMATCH');
      if (options.sentReplyId && reply?.id !== options.sentReplyId)
        reject('REPLY_SCOPE_MISMATCH');
      const unit =
        first.contentUnitId ??
        options.contentUnitId ??
        (reply
          ? `reply-primary:${first.projectId}:${reply.opportunityId}`
          : first.id);
      const existing = await tx.sendIntent.findUnique({
        where: {
          organizationId_contentUnitId: {
            organizationId: org,
            contentUnitId: unit,
          },
        },
      });
      if (existing && existing.rootPostId !== first.id) reject('CONTENT_ROOT_CONFLICT');
      // The saved reply itself is the idempotency key. A replay never grants
      // another execution, changes the frozen actor, or touches quota ledgers.
      const handedOver = existing?.status === 'HANDED_OVER' && !first.sendIntentId;
      if (handedOver && await tx.sendExecution.count({ where: { organizationId: org, sendIntentId: existing.id } })) reject('SEND_INTENT_IMMUTABLE');
      if (existing && !handedOver && options.sentReplyId && !receiptRequestId) {
        if (first.sendIntentId !== existing.id || existing.action !== 'REPLY')
          reject('SEND_CONTENT_CHANGED');
        const requestedAccount = selection?.integrationId;
        if ((typeof requestedAccount === 'string' && requestedAccount !== existing.integrationId) ||
            (requestedAccount === null && first.accountSelectionMode === 'EXPLICIT'))
          reject('SEND_INTENT_IMMUTABLE');
        return first;
      }
      if (first.state === 'PUBLISHED' || first.releaseId)
        reject('CONTENT_ALREADY_SUBMITTED');
      if (existing && !handedOver) {
        if (selection) reject('SEND_INTENT_IMMUTABLE');
        if (existing.status !== 'QUEUED')
          reject('SEND_INTENT_REQUIRES_EXPLICIT_RETRY');
        return first;
      }
      if (
        posts.some(
          (p) =>
            (!['DRAFT', 'QUEUE'].includes(p.state) && !(legacyRetry && p.state === 'ERROR')) ||
            p.sendIntentId ||
            p.releaseId
        )
      )
        reject('CONTENT_NOT_ENQUEUEABLE');
      if (selection) {
        if (first.state !== 'DRAFT') reject('CONTENT_NOT_ENQUEUEABLE');
        if ((selection.expectedRouteRevision !== undefined && first.routeRevision !== selection.expectedRouteRevision) ||
            (selection.expectedContentRevision !== undefined && first.contentRevision !== selection.expectedContentRevision))
          reject('SEND_CONTENT_REVISION_CONFLICT');
        if (selection.integrationId !== undefined) {
          first.accountSelectionMode = selection.integrationId === null ? 'INHERIT' : 'EXPLICIT';
          first.integrationId = selection.integrationId;
          first.routeRevision++;
        }
      }
      const action =
        options.action ?? (first.source === 'engage' ? 'REPLY' : 'POST');
      const planBlock = action === 'POST' && first.operationPlanId ? redditPlanScheduleBlock(first) : undefined;
      if (planBlock) reject(planBlock);
      if (reply) {
        const target = reply.opportunity.externalPostId;
        if (!target) reject('REPLY_TARGET_REQUIRED');
        const settings = JSON.parse(first.settings || '{}');
        const targetSettings = controlledReplySettings(first.providerIdentifier!, target, reply.opportunity.externalPostUrl);
        if (!targetSettings) reject('REPLY_PLATFORM_NOT_SUPPORTED');
        Object.assign(settings, targetSettings);
        first.settings = JSON.stringify(settings);
        await tx.post.update({
          where: { id: first.id },
          data: { settings: first.settings },
        });
      }
      if (action === 'REPLY') {
        const settings = JSON.parse(first.settings || '{}');
        if (!hasControlledReplyTarget(first.providerIdentifier!, settings))
          reject('REPLY_TARGET_REQUIRED');
      }
      const replyState = reply
        ? await tx.engageOpportunityState.findFirst({
            where: {
              organizationId: org,
              projectId: first.projectId,
              opportunityId: reply.opportunityId,
            },
          })
        : null;
      let origin = options.origin;
      if (options.modeHandover && first.source === 'engage' && first.sendOrigin == null) {
        // Legacy manual scheduling claims SCHEDULED and writes an account-bound
        // API post; the unattended producer claims AUTO_QUEUED instead. The
        // opportunity status alone cannot identify an older automatic row that
        // shares a newly scheduled opportunity, so require both durable signals.
        if (replyState?.status === 'SCHEDULED' && first.publishMethod === 'API' && first.integrationId)
          origin = 'MANUAL';
        else if (replyState?.status === 'AUTO_QUEUED') origin = 'AUTOMATION';
        else reject('SEND_ORIGIN_RECONFIRMATION_REQUIRED');
      }
      // A handover keeps the existing manual schedule's claim; a fresh enqueue
      // must still atomically claim a NEW/AUTO_QUEUED opportunity below.
      const scheduledHandover = options.modeHandover && origin === 'MANUAL' &&
        replyState?.status === 'SCHEDULED';
      // Both saved-reply and generic Post entry points must claim the opportunity.
      if ((options.sentReplyId || (reply && origin === 'MANUAL')) && !scheduledHandover) {
        if (!replyState || !['NEW', 'AUTO_QUEUED'].includes(replyState.status))
          reject('REPLY_OPPORTUNITY_NOT_ACTIONABLE');
        const claimed = await tx.engageOpportunityState.updateMany({
          where: { id: replyState.id, organizationId: org, projectId: first.projectId,
            opportunityId: reply!.opportunityId, status: { in: ['NEW', 'AUTO_QUEUED'] } },
          data: { status: 'SCHEDULED' },
        });
        if (claimed.count !== 1) reject('REPLY_OPPORTUNITY_NOT_ACTIONABLE');
      }
      if (
        first.integrationId &&
        first.accountSelectionMode == null &&
        options.explicitIntegrationId === undefined
      )
        throw new BadRequestException('SEND_BINDING_RECONFIRMATION_REQUIRED');
      if (!((reply ? CONTROLLED_REPLY_PLATFORMS : CONTROLLED_SEND_PLATFORMS) as readonly string[]).includes(canonicalControlledPlatform(first.providerIdentifier!)))
        throw new BadRequestException('CONTROLLED_PLATFORM_UNSUPPORTED');
      if (action === 'POST') assertControlledNativeMediaPost(posts);
      if (posts.length > 1 && ['medium', 'quora', 'devto', 'toutiao'].includes(canonicalControlledPlatform(first.providerIdentifier!)))
        throw new BadRequestException('CONTROLLED_PLATFORM_THREAD_UNSUPPORTED');
      const policy = await this.policies.snapshotInTransaction(
        tx,
        options.userId
      );
      const route = await this.bindings.resolveForEnqueueInTransaction(
        tx,
        org,
        first.projectId!,
        canonicalControlledPlatform(first.providerIdentifier!),
        action,
        legacyRetry?.integrationId ?? options.explicitIntegrationId ??
          (first.accountSelectionMode === 'EXPLICIT'
            ? first.integrationId ?? undefined
            : undefined),
        !legacyRetry && policy.requirePreselectedAccount === false &&
          first.accountSelectionMode !== 'EXPLICIT'
      );
      if (first.providerIdentifier === 'linkedin-page' && route?.providerIdentifier !== 'linkedin-page')
        throw new BadRequestException('LINKEDIN_COMPANY_ACCOUNT_REQUIRED');
      if (legacyRetry && route?.integrationId !== legacyRetry.integrationId) reject('SEND_BINDING_REQUIRED');
      // Handover preserves an old account for audit, but does not prove a per-item choice.
      const inheritedHandover = options.modeHandover && first.integrationId && first.accountSelectionMode !== 'EXPLICIT';
      const routeRevision = first.routeRevision + (legacyRetry || options.modeHandover ? 1 : 0);
      const explicitAccountSelection = !!route && !options.modeHandover &&
        (route.bindingSource === 'EXPLICIT' || first.accountSelectionMode === 'EXPLICIT');
      // Enroll controlled sending without changing an existing account switch.
      if (route) await this.enrollAccountIn(tx, org, route.integrationId, route.canonicalAccountKey);
      const intentData = {
          organizationId: org,
          contentUnitId: unit,
          rootPostId: first.id,
          projectId: first.projectId!,
          platform: canonicalControlledPlatform(first.providerIdentifier!),
          action,
          sendOrigin: origin,
          status: 'QUEUED',
          integrationId: route?.integrationId ?? null,
          canonicalAccountKey: route?.canonicalAccountKey ?? null,
          target: route ? sendJson(route.targetAccount) : Prisma.DbNull,
          routeRevision,
          contentRevision: first.contentRevision,
          policySnapshot: sendJson(policy),
          ...(explicitAccountSelection || options.context || reply || ((options.publishNow || readPublishNowRequestedAt(first.sendTarget)) && action === 'POST')
            ? {
                context: sendJson({
                  ...(options.context ?? (reply ? {
                    channel: reply.opportunity.channelId,
                    matchedKeywords: replyState?.matchedKeywords ?? reply.matchedKeywords,
                  } : {})),
                  ...(explicitAccountSelection ? { explicitAccountSelection: route!.integrationId } : {}),
                  ...((options.publishNow || readPublishNowRequestedAt(first.sendTarget)) && action === 'POST' ? { manualPostNow: true } : {}),
                }),
              }
            : {}),
      };
      const intent = handedOver
        ? await tx.sendIntent.update({ where: { id: existing!.id }, data: { ...intentData, revision: { increment: 1 } } })
        : await tx.sendIntent.create({ data: intentData });
      for (const post of posts) {
        const queued = await tx.post.updateMany({
          where: {
            organizationId: org,
            id: post.id,
            sendIntentId: null,
            releaseId: null,
            ...(legacyRetry ? { state: 'ERROR', releaseURL: null, claimedAt: post.claimedAt, routeRevision: post.routeRevision, contentRevision: post.contentRevision } : {}),
          },
          data: {
            contentUnitId: unit,
            ...(action === 'POST' && first.providerIdentifier === 'reddit' && post.id === first.id &&
                post.settings && hasRedditPlanSchedulePending(post.settings)
              ? { settings: clearRedditPlanSchedulePending(post.settings) }
              : {}),
            sendIntentId: intent.id,
            integrationId: route?.integrationId ?? null,
            executionProtocol: 'ACCOUNT_BOUND_V1',
            sendTarget: withPublishNowRequestedAt(route?.targetAccount,
              post.parentPostId ? null : options.publishNow && action === 'POST' ? requestedAt
                : options.publishDate ? null : readPublishNowRequestedAt(post.sendTarget)),
            accountResolution: options.modeHandover
              ? 'PRESELECTION_REQUIRED' : route ? 'RESOLVED' : 'AWAITING_CURRENT_ACTOR',
            bindingSource: inheritedHandover ? first.bindingSource : route?.bindingSource ?? 'CURRENT_SESSION',
            bindingSourceRevision: inheritedHandover ? first.bindingSourceRevision : route?.bindingRevision ?? null,
            routeRevision,
            state: 'QUEUE',
            ...(legacyRetry ? { error: null, claimedAt: null } : clearReviewedRedditClaim ? { claimedAt: null } : {}),
            ...(options.publishNow && action === 'POST'
              ? { publishDate: requestedAt! }
              : options.publishDate ? { publishDate: options.publishDate } : {}),
            sendOrigin: origin,
            // The legacy request field remains accepted; new intents execute through the plugin only.
            publishMethod: 'EXTENSION',
            accountSelectionMode: !route
              ? 'CURRENT_SESSION'
              : inheritedHandover ? 'INHERIT'
              : legacyRetry || options.explicitIntegrationId ||
                first.accountSelectionMode === 'EXPLICIT'
              ? 'EXPLICIT'
              : 'INHERIT',
          },
        });
        if (queued.count !== 1) reject('SEND_CONTENT_CHANGED');
      }
      if (receiptRequestId) await tx.sendMutationReceipt.create({
        data: { ...receiptKey, requestHash: fingerprint, result: { rootPostId: rootId, sendIntentId: intent.id } },
      });
      if (legacyKey && legacyFingerprint && legacyRetry) await tx.sendMutationReceipt.create({
        data: { ...legacyKey, requestHash: legacyFingerprint, result: sendJson({
          rootPostId: rootId, sendIntentId: intent.id, previousError: first.error, previousClaimedAt: first.claimedAt?.toISOString() ?? null,
          previousPublishDate: first.publishDate.toISOString(), ...legacyRetry,
        }) },
      });
      return tx.post.findUniqueOrThrow({ where: { id: rootId } });
    });
  }

  async bindConfiguredAccountIn(
    tx: Prisma.TransactionClient,
    org: string,
    rootId: string,
    session: {
      integrationId: string | null;
      accountIdentity: unknown;
      verificationStatus: string;
      verificationExpiresAt: Date | null;
    },
    now: Date
  ) {
    // Policy writers and first binding lock in the same order. Bound tasks never acquire this global lock.
    await this.assertControlledIn(tx, org);
    const current = await this.policies.lockSystemInTransaction(tx);
    const posts = await this.chain(tx, org, rootId);
    const root = posts[0];
    const intent = root.sendIntentId
      ? await tx.sendIntent.findUnique({ where: { id: root.sendIntentId } })
      : null;
    if (!intent || intent.integrationId) return intent;
    if (
      intent.status !== 'QUEUED' ||
      intent.activeExecutionId ||
      intent.hasConfirmedSegments ||
      root.accountSelectionMode !== 'CURRENT_SESSION' ||
      root.publishMethod !== 'EXTENSION'
    )
      return null;
    const snapshot =
      intent.policySnapshot as unknown as import('./send-policy.service').SendPolicySnapshot & {
        policyOwnerUserId?: string;
      };
    if (this.policies.requiresPreselection(snapshot, current)) {
      await requireControlledAccountSelectionIn(tx, intent);
      return null;
    }
    const member = snapshot.policyOwnerUserId
      ? await tx.userOrganization.findUnique({
          where: {
            userId_organizationId: {
              userId: snapshot.policyOwnerUserId,
              organizationId: org,
            },
          },
        })
      : null;
    if (
      !member ||
      member.disabled ||
      !session.integrationId ||
      session.verificationStatus !== 'VERIFIED'
    )
      return null;
    let route;
    try {
      route = await this.bindings.resolveInTransaction(
        tx,
        org,
        intent.projectId,
        intent.platform,
        intent.action as 'POST' | 'REPLY'
      );
    } catch (error) {
      if (
        error instanceof ForbiddenException ||
        error instanceof BadRequestException
      )
        return null;
      throw error;
    }
    const observed = session.accountIdentity as {
      id?: string;
      namespace?: string;
    } | null;
    if (
      route.integrationId !== session.integrationId ||
      !observed?.id ||
      !observed.namespace ||
      !matchesSendActor(route.targetAccount, {
        id: observed.id,
        idNamespace: observed.namespace,
      })
    )
      return null;
    const account = await releaseExpiredAccountWriterIn(tx,
      await this.enrollAccountIn(tx, org, route.integrationId, route.canonicalAccountKey), now);
    if (
      !account?.rolloutReady ||
      account.activeExecutionId ||
      (account.nextWriteNotBefore && account.nextWriteNotBefore > now)
    )
      return null;
    const revision = intent.routeRevision + 1;
    const saved = await tx.sendIntent.updateMany({
      where: {
        id: intent.id,
        organizationId: org,
        revision: intent.revision,
        integrationId: null,
        activeExecutionId: null,
        status: 'QUEUED',
      },
      data: {
        integrationId: route.integrationId,
        canonicalAccountKey: route.canonicalAccountKey,
        target: sendJson(route.targetAccount),
        routeRevision: revision,
        revision: { increment: 1 },
      },
    });
    if (saved.count !== 1) reject('SEND_INTENT_CHANGED');
    for (const post of posts) {
      const changed = await tx.post.updateMany({
        where: {
          id: post.id, organizationId: org,
          sendIntentId: intent.id,
          integrationId: null,
          routeRevision: intent.routeRevision,
        },
        data: {
          integrationId: route.integrationId,
          sendTarget: preserveDispatchTarget(post.sendTarget, route.targetAccount),
          accountResolution: 'RESOLVED',
          accountSelectionMode: 'INHERIT',
          bindingSource: route.bindingSource,
          bindingSourceRevision: route.bindingRevision,
          routeRevision: revision,
        },
      });
      if (changed.count !== 1) reject('SEND_CONTENT_CHANGED');
    }
    return tx.sendIntent.findUniqueOrThrow({ where: { id: intent.id } });
  }

  async enqueueSavedReply(org: string, userId: string, sentReplyId: string,
    options: import('./send-execution.dto').QueueStoredReplyDto = { sentReplyId }) {
    await this.assertMember(this.db, org, userId);
    await this.enabled(org);
    const reply = await this.db.engageSentReply.findFirst({
      where: { id: sentReplyId, organizationId: org },
    });
    if (!reply) throw new NotFoundException('SAVED_REPLY_NOT_FOUND');
    if (!reply.projectId) throw new BadRequestException('SEND_PROJECT_REQUIRED');
    await this.projects.assertProjectActive(org, reply.projectId);
    const existing = await this.db.post.findFirst({
      where: { id: reply.postId, organizationId: org },
    });
    if (!existing || existing.source !== 'engage' || existing.projectId !== reply.projectId || existing.deletedAt)
      throw new NotFoundException('SAVED_REPLY_NOT_FOUND');
    const versioned = options.requestId !== undefined ||
      options.expectedRouteRevision !== undefined || options.expectedContentRevision !== undefined;
    if (versioned && (!options.requestId?.trim() || options.requestId.length > 128 ||
        !Number.isSafeInteger(options.expectedRouteRevision) || options.expectedRouteRevision! < 0 ||
        !Number.isSafeInteger(options.expectedContentRevision) || options.expectedContentRevision! < 0 ||
        (options.integrationId != null && !options.integrationId.trim())))
      throw new BadRequestException('SEND_SELECTION_VERSION_REQUIRED');
    if (options.integrationId != null &&
        (typeof options.integrationId !== 'string' || !options.integrationId.trim()))
      throw new BadRequestException('INVALID_SEND_ACCOUNT_SELECTION');
    return this.enqueue(org, reply.postId, {
      userId,
      origin: 'MANUAL',
      action: 'REPLY',
      sentReplyId,
      publishMethod: 'EXTENSION',
      ...(versioned ? { selection: {
        integrationId: options.integrationId, requestId: options.requestId!,
        expectedRouteRevision: options.expectedRouteRevision!,
        expectedContentRevision: options.expectedContentRevision!,
      } } : options.integrationId !== undefined
        ? { selection: { integrationId: options.integrationId } } : {}),
    });
  }

  /** Recover an accepted creation before classifying the same root as a new edit. */
  async replayCreation(org: string, user: string, requestId: string, itemKey: string, fingerprint: string) {
    const prior = await this.db.sendMutationReceipt.findUnique({ where: {
      organizationId_userId_operation_requestId: {
        organizationId: org, userId: user, operation: `send-create:${itemKey}`, requestId,
      },
    } });
    if (!prior) return null;
    if (prior.requestHash !== fingerprint) reject('SEND_CREATE_REQUEST_CONFLICT');
    return (prior.result as { rootPostId: string }).rootPostId;
  }

  async prepareCreation(
    org: string,
    user: string,
    requestId: string,
    itemKey: string,
    fingerprint: string,
    preferredRootId?: string
  ) {
    if (
      !requestId?.trim() ||
      requestId.length > 128 ||
      !itemKey?.trim() ||
      itemKey.length > 128
    )
      throw new BadRequestException('SEND_REQUEST_ID_REQUIRED');
    return sendTransaction(this.db, async (tx) => {
      await this.assertControlledIn(tx, org);
      const key = {
        organizationId: org,
        userId: user,
        operation: `send-create:${itemKey}`,
        requestId,
      };
      const prior = await tx.sendMutationReceipt.findUnique({
        where: { organizationId_userId_operation_requestId: key },
      });
      if (prior) {
        if (prior.requestHash !== fingerprint)
          reject('SEND_CREATE_REQUEST_CONFLICT');
        return (prior.result as { rootPostId: string }).rootPostId;
      }
      if (
        preferredRootId &&
        (await tx.post.findFirst({
          where: {
            id: preferredRootId,
            organizationId: org,
            sendIntentId: { not: null },
          },
        }))
      )
        reject('SEND_INTENT_IMMUTABLE');
      const rootPostId = preferredRootId || randomUUID();
      await tx.sendMutationReceipt.create({
        data: { ...key, requestHash: fingerprint, result: { rootPostId } },
      });
      return rootPostId;
    });
  }

  async hasContentIntent(org: string, contentUnitId: string) {
    return !!(await this.db.sendIntent.findUnique({
      where: {
        organizationId_contentUnitId: { organizationId: org, contentUnitId },
      },
    }));
  }

  async assertLegacyAccount(org: string, integrationId: string, existingPostIds?: string[]) {
    await this.autonomousTransaction(org, tx => assertAutonomousAccountIn(tx, org, { integrationId }), existingPostIds);
  }

  async legacyBlockedPlatforms(org: string) {
    return sendTransaction(this.db, async tx => {
    const state = await this.modes.stateIn(tx, org);
    if (state.mode !== 'AUTONOMOUS' || !state.autonomousAllowed) return [...CONTROLLED_SEND_PLATFORMS, 'linkedin-page'];
    const blocked = new Set(await controlledBlockedPlatformsIn(tx, org));
    if (state.legacyDrain) for (const platform of CONTROLLED_SEND_PLATFORMS) {
      if (await this.modes.legacyAccountBlockedIn(tx, org, null, platform)) blocked.add(platform);
    }
    if (blocked.has('linkedin')) blocked.add('linkedin-page');
    return [...blocked];
    });
  }

  async assertLegacyPosts(org: string, posts: { id: string; projectId?: string | null; sendIntentId?: string | null; executionProtocol?: string | null }[]) {
    for (const post of posts) if (post.sendIntentId || post.executionProtocol === 'ACCOUNT_BOUND_V1') reject('SEND_COORDINATOR_REQUIRED');
    await this.autonomousTransaction(org, async () => undefined, posts.map(post => post.id));
  }

  async assertProjectSendActive(org: string, executionId: string) {
    const execution = await this.db.sendExecution.findFirst({
      where: { id: executionId, organizationId: org },
    });
    if (!execution) throw new NotFoundException('SEND_EXECUTION_NOT_FOUND');
    await this.projects.assertProjectActive(org, execution.projectId);
  }

  async assertMutable(org: string, rootId: string) {
    const post = await this.db.post.findFirst({
      where: { id: rootId, organizationId: org },
    });
    if (post?.sendIntentId) reject('SEND_INTENT_IMMUTABLE');
  }

  async reserveApi(
    org: string,
    rootId: string,
    executorKey: string,
    now = new Date()
  ) {
    await this.enabled(org);
    return sendTransaction(this.db, (tx) =>
      this.reserveIn(tx, org, rootId, 'API', executorKey, {}, now)
    );
  }

  private async extensionMedia(
    tx: Prisma.TransactionClient,
    org: string,
    image: string | null
  ) {
    let items: Array<{
      id?: string;
      path?: string;
      url?: string;
    }>;
    try { items = JSON.parse(image || '[]'); }
    catch { reject('CONTROLLED_MEDIA_NOT_RESOLVED'); }
    if (!Array.isArray(items) || items.some(item => !item || typeof item !== 'object' || Array.isArray(item) ||
        [item.id, item.path, item.url].some(value => value != null && typeof value !== 'string')))
      reject('CONTROLLED_MEDIA_NOT_RESOLVED');
    return Promise.all(
      items.map(async (item) => {
        const media = item.id
          ? await tx.media.findFirst({
              where: { id: item.id, organizationId: org },
            })
          : null;
        const path = media?.path ?? item.path ?? item.url;
        if (!path) reject('CONTROLLED_MEDIA_NOT_RESOLVED');
        const url = /^https?:\/\//.test(path)
          ? path
          : `${process.env.FRONTEND_URL}/${process.env.NEXT_PUBLIC_UPLOAD_STATIC_DIRECTORY}${path}`;
        if (!/^https?:\/\//.test(url)) reject('CONTROLLED_MEDIA_NOT_RESOLVED');
        return url;
      })
    );
  }

  async reserveIn(
    tx: Prisma.TransactionClient,
    org: string,
    rootId: string,
    kind: 'API' | 'EXTENSION',
    executorKey: string,
    node: {
      extensionNodeId?: string;
      nodeCredentialVersion?: number;
      sessionRevision?: number;
    },
    now: Date
  ) {
    await this.assertControlledIn(tx, org);
    if (!executorKey?.trim())
      throw new BadRequestException('SEND_EXECUTOR_KEY_REQUIRED');
    const posts = await this.chain(tx, org, rootId);
    const root = posts[0];
    const intent =
      root.sendIntentId &&
      (await tx.sendIntent.findFirst({
        where: { id: root.sendIntentId, organizationId: org },
      }));
    if (
      !intent ||
      !intent.integrationId ||
      !intent.canonicalAccountKey ||
      !intent.target
    )
      reject('SEND_INTENT_REQUIRED');
    if (await this.modes.legacyAccountBlockedIn(tx, org, intent.integrationId))
      reject('LEGACY_ACCOUNT_DRAIN_REQUIRED');
    const account = await tx.accountWriteState.findUnique({ where: {
      organizationId_canonicalAccountKey: { organizationId: org, canonicalAccountKey: intent.canonicalAccountKey },
    } });
    if (account) await releaseExpiredAccountWriterIn(tx, account, now);
    const requestKey = sendHash([root.id, executorKey]);
    const prior = await tx.sendExecution.findUnique({
      where: {
        organizationId_kind_requestKey: {
          organizationId: org,
          kind,
          requestKey,
        },
      },
    });
    if (prior) return prior;
    if (kind === 'API' && await this.publicationReviewRequiredIn(tx, intent)) reject('SEND_PUBLICATION_REVIEW_REQUIRED');
    if (await this.legacyAutomaticVideoRetryIn(tx, intent, root.image)) reject('SEND_DEFINITELY_NOT_SUBMITTED');
    if (kind === 'EXTENSION' && await this.legacyStopRequiredIn(tx, intent, now)) reject('STOP_CONFIRMATION_REQUIRED');
    const planBlock = intent.action === 'POST' && root.operationPlanId ? redditPlanScheduleBlock(root) : undefined;
    if (planBlock) reject(planBlock);
    if (intent.action === 'REPLY' && await this.replyAlreadyPublishedIn(tx, root)) reject('CONTENT_NOT_SENDABLE');
    if (intent.activeExecutionId) {
      const previous = await tx.sendExecution.findUniqueOrThrow({
        where: { id: intent.activeExecutionId },
      });
      if (previous.status !== 'RESERVED' || previous.leaseExpiresAt > now)
        reject('SEND_ALREADY_OWNED');
      await tx.sendExecution.update({
        where: { id: previous.id },
        data: { status: 'EXPIRED' },
      });
      await tx.sendIntent.update({
        where: { id: intent.id },
        data: { activeExecutionId: null, status: 'QUEUED' },
      });
    } else if (intent.status !== 'QUEUED') reject('CONTENT_NOT_SENDABLE');
    if (intent.hasConfirmedSegments)
      reject('PARTIAL_SEND_REQUIRES_RECONCILIATION');
    const payload = await Promise.all(
      posts.map(async (p) => ({
        id: p.id,
        content: p.content,
        ...(kind === 'EXTENSION'
          ? {
              text: stripHtmlValidation('normal', p.content || '', true),
              mediaUrls: localOpfsVideo(p.image)
                ? []
                : await this.extensionMedia(tx, org, p.image),
            }
          : {}),
        settings: p.settings,
        image: p.image,
        title: p.title,
        contentHash: postSendHash(p),
      }))
    );
    const admission = await this.admissionIntent(tx, intent);
    const context = (admission.sendOrigin !== intent.sendOrigin ? this.manualReplyRetryContext(intent) : undefined) ?? intent.context;
    const execution = await tx.sendExecution.create({
      data: {
        organizationId: org,
        sendIntentId: intent.id,
        kind,
        requestKey,
        requestHash: sendHash(payload),
        executorKey,
        ...node,
        projectId: intent.projectId,
        platform: intent.platform,
        action: intent.action,
        integrationId: intent.integrationId,
        canonicalAccountKey: intent.canonicalAccountKey,
        target: intent.target as Prisma.InputJsonValue,
        ...(context ? { context: context as Prisma.InputJsonValue } : {}),
        fencingVersion: intent.fencingVersion + 1,
        routeRevision: intent.routeRevision,
        contentRevision: intent.contentRevision,
        leaseExpiresAt: new Date(now.getTime() + 120_000),
        payload: sendJson(payload),
      },
    });
    for (const [index, post] of posts.entries())
      await tx.sendSegment.create({
        data: {
          organizationId: org,
          executionId: execution.id,
          segmentIndex: index,
          postId: post.id,
          contentHash: postSendHash(post),
        },
      });
    const saved = await tx.sendIntent.updateMany({
      where: { id: intent.id, revision: intent.revision },
      data: {
        activeExecutionId: execution.id,
        fencingVersion: execution.fencingVersion,
        status: 'RESERVED',
        revision: { increment: 1 },
      },
    });
    if (saved.count !== 1) reject('SEND_INTENT_CHANGED');
    return execution;
  }

  async authorizeApiSegment(
    org: string,
    executionId: string,
    index: number,
    observed: SendActor,
    now = new Date()
  ) {
    await this.enabled(org);
    await this.assertProjectSendActive(org, executionId);
    return sendTransaction(this.db, async (tx) => {
      const execution = await this.execution(tx, org, executionId);
      if (execution.kind !== 'API') reject('EXECUTION_CHANNEL_MISMATCH');
      return this.authorizeIn(tx, execution, index, observed, now);
    });
  }

  async authorizeIn(
    tx: Prisma.TransactionClient,
    execution: SendExecution,
    index: number,
    observed: SendActor,
    now: Date,
    authorizationMode?: 'NATIVE_FLOW_V1',
    localVideoDraftResume = false,
    xLocalVideoRenewal = false
  ) {
    const nativeFlow = authorizationMode === 'NATIVE_FLOW_V1';
    const localVideo = nativeFlow && isLongNativeMediaExecution(execution);
    const xLocalVideo = nativeFlow && execution.platform === 'x' && isNativeLocalVideoExecution(execution);
    const renewableX = xLocalVideo && xLocalVideoRenewal;
    const extendedUpload = localVideo || renewableX;
    const youtubeDraft = readYouTubeDraftRetry(execution.context);
    if (nativeFlow && execution.kind !== 'EXTENSION') reject('INVALID_SEND_AUTHORIZATION_MODE');
    if (localVideoDraftResume && (execution.platform !== 'youtube' || !localVideo || index !== 0)) reject('INVALID_LOCAL_VIDEO_DRAFT_RESUME');
    if (youtubeDraft && !localVideoDraftResume) reject('YOUTUBE_DRAFT_RETRY_REQUIRED');
    const org = execution.organizationId;
    await this.assertControlledIn(tx, org, { executionId: execution.id });
    await this.verifyPolicyIn(tx);
    if (await this.modes.legacyAccountBlockedIn(tx, org, execution.integrationId))
      reject('LEGACY_ACCOUNT_DRAIN_REQUIRED');
    let account = await tx.accountWriteState.findUnique({
      where: {
        organizationId_canonicalAccountKey: {
          organizationId: org,
          canonicalAccountKey: execution.canonicalAccountKey,
        },
      },
    });
    if (account) {
      const previousWriter = account.activeExecutionId;
      account = await releaseExpiredAccountWriterIn(tx, account, now);
      if (previousWriter === execution.id && !account.activeExecutionId)
        return { granted: false as const, status: 'RECONCILING' };
    }
    if (!account?.rolloutReady) reject('ACCOUNT_COORDINATION_AUDIT_REQUIRED');
    // A revision update obtains the account lock before any intent or quota row.
    const locked = await tx.accountWriteState.updateMany({
      where: { id: account.id, revision: account.revision },
      data: { revision: { increment: 1 } },
    });
    if (locked.count !== 1) reject('ACCOUNT_WRITE_STATE_CHANGED');
    const intent = await tx.sendIntent.findUniqueOrThrow({
      where: { id: execution.sendIntentId },
    });
    const owner = (intent.policySnapshot as { policyOwnerUserId?: string })
      .policyOwnerUserId;
    const member = owner
      ? await tx.userOrganization.findUnique({
          where: {
            userId_organizationId: { userId: owner, organizationId: org },
          },
        })
      : null;
    if (!member || member.disabled)
      throw new ForbiddenException('SEND_POLICY_OWNER_UNAVAILABLE');
    const segment = await tx.sendSegment.findUnique({
      where: {
        executionId_segmentIndex: {
          executionId: execution.id,
          segmentIndex: index,
        },
      },
    });
    if (!segment) throw new NotFoundException('SEND_SEGMENT_NOT_FOUND');
    if (segment.status !== 'PENDING')
      return { granted: false as const, status: segment.status };
    if (youtubeDraft) await this.assertYouTubeRetrySourceIn(tx, execution, segment, youtubeDraft, now);
    if (
      intent.activeExecutionId !== execution.id ||
      intent.fencingVersion !== execution.fencingVersion ||
      !active.includes(execution.status) ||
      execution.status === 'RECONCILING'
    )
      reject('STALE_SEND_EXECUTION');
    if ((execution.status === 'RESERVED' || (segment.result as { status?: string } | null)?.status === 'draft_exposed') && execution.leaseExpiresAt <= now)
      reject('SEND_LEASE_EXPIRED');
    if (
      intent.routeRevision !== execution.routeRevision ||
      intent.contentRevision !== execution.contentRevision
    )
      reject('SEND_REVISION_CHANGED');
    if (!matchesSendActor(execution.target as unknown as SendActor, observed))
      reject('ACCOUNT_MISMATCH');
    const integration = await tx.integration.findFirst({
      where: {
        id: execution.integrationId,
        organizationId: org,
        disabled: false,
        deletedAt: null,
      },
    });
    const relation = await tx.integrationProject.findFirst({
      where: {
        organizationId: org,
        projectId: execution.projectId,
        integrationId: execution.integrationId,
        disabled: false,
      },
    });
    if (
      integration &&
      observed.credentialHash &&
      sendHash([integration.token, integration.refreshToken]) !==
        observed.credentialHash
    )
      reject('SEND_CREDENTIAL_CHANGED');
    if (
      observed.observedAt &&
      (now.getTime() - Date.parse(observed.observedAt) > 30_000 ||
        Date.parse(observed.observedAt) > now.getTime() ||
        !Number.isFinite(Date.parse(observed.observedAt)))
    )
      reject('FRESH_SEND_PREFLIGHT_REQUIRED');
    if (
      !integration ||
      !matchesSendActor(execution.target as unknown as SendActor, {
        id: integration.internalId,
        idNamespace: integration.identityNamespace!,
      }) ||
      integration.inBetweenSteps ||
      !relation ||
      (execution.action === 'REPLY' && !relation.engageEnabled)
    )
      throw new ForbiddenException('SEND_ACCOUNT_UNAVAILABLE');
    if (account.activeExecutionId && account.activeExecutionId !== execution.id)
      reject('ACCOUNT_WRITE_BUSY');
    const post = await tx.post.findFirst({
      where: { id: segment.postId, organizationId: org, deletedAt: null },
    });
    if (
      !post ||
      post.sendIntentId !== intent.id ||
      postSendHash(post) !== segment.contentHash
    )
      reject('SEND_CONTENT_CHANGED');
    if (index === 0 && await this.publicationReviewRequiredIn(tx, intent)) reject('SEND_PUBLICATION_REVIEW_REQUIRED');
    if (index === 0 && await this.legacyAutomaticVideoRetryIn(tx, intent, post.image)) reject('SEND_DEFINITELY_NOT_SUBMITTED');
    if (execution.kind === 'EXTENSION' && index === 0 && !intent.hasConfirmedSegments) {
      if (await this.legacyStopRequiredIn(tx, intent, now)) reject('STOP_CONFIRMATION_REQUIRED');
      if (execution.integrationId !== intent.integrationId) reject('SEND_TARGET_ACCOUNT_MISMATCH');
      const block = await controlledAccountSelectionBlockIn(tx, intent, post);
      if (block) {
        // Only a pristine reservation can be revoked. Never release an exposed draft or a permit.
        if ((execution.context as { authorizationMode?: string } | null)?.authorizationMode !== 'NATIVE_FLOW_V1' ||
            execution.status !== 'RESERVED' || execution.startedAt || segment.result ||
            await tx.sendQuotaReservation.count({ where: { organizationId: org, executionId: execution.id } }))
          reject(block);
        await this.revokePreparationsIn(tx, org, [execution], now, execution.requestKey, intent.routeRevision);
        await requireControlledAccountSelectionIn(tx, intent);
        const held = await tx.sendIntent.updateMany({
          where: { id: intent.id, revision: intent.revision, activeExecutionId: execution.id, status: 'RESERVED' },
          data: { status: 'QUEUED', activeExecutionId: null, revision: { increment: 1 }, fencingVersion: { increment: 1 } },
        });
        if (held.count !== 1) reject('SEND_INTENT_CHANGED');
        return { granted: false as const, status: 'CANCELLED' };
      }
    }
    if (intent.action === 'REPLY' && (intent.hasConfirmedSegments || await this.replyAlreadyPublishedIn(tx, post)))
      reject('CONTENT_ALREADY_SUBMITTED');
    if (post.publishDate && post.publishDate > now) reject('SEND_NOT_DUE');
    if (index > 0) {
      const parent = await tx.sendSegment.findUnique({
        where: {
          executionId_segmentIndex: {
            executionId: execution.id,
            segmentIndex: index - 1,
          },
        },
      });
      if (parent?.status !== 'CONFIRMED')
        reject('PREVIOUS_SEGMENT_NOT_CONFIRMED');
    }
    const plan = await this.quotas.resolve(tx, await this.admissionIntent(tx, intent), account, index, now);
    const next = accountWriteNotBefore(account, plan.gapMs);
    if (next && next > now) reject('ACCOUNT_WRITE_INTERVAL');
    const continuation = nativeFlow && index > 0 && isNativeXThread(execution)
      ? await pacedXThreadContinuation(tx, execution, await tx.sendSegment.findMany({
        where: { executionId: execution.id, organizationId: org },
      }), account, now)
      : undefined;
    const currentContinuation = continuation?.index === index ? continuation : undefined;
    if (currentContinuation && currentContinuation.notBefore > now) {
      if (currentContinuation.reason === 'PLATFORM_WRITE_WINDOW_CLOSED')
        throw new ForbiddenException(currentContinuation.reason);
      reject(currentContinuation.reason);
    }
    // The quota check admits the start. Limit the grant to this continuous open interval.
    const windowEnd = xLocalVideo && plan.pacingWindow
      ? writeWindowPreparation(plan.pacingWindow, now, LOCAL_VIDEO_OPERATION_LIMIT_MS, now).windowEnd?.getTime()
      : currentContinuation?.windowEnd?.getTime();
    const preparationDeadline = currentContinuation?.deadline ??
      execution.createdAt.getTime() + SEND_PREPARATION_LIMIT_MS;
    if (extendedUpload && preparationDeadline <= now.getTime()) reject('SEND_PREPARATION_DEADLINE');
    const permitDuration = localVideoDraftResume ? LOCAL_VIDEO_DRAFT_RESUME_LIMIT_MS :
      extendedUpload ? LOCAL_VIDEO_OPERATION_LIMIT_MS : nativeFlow ? 10 * 60_000 : 30_000;
    const submitBefore = new Date(
      Math.min(
        now.getTime() + permitDuration,
        ...(nativeFlow && !extendedUpload ? [preparationDeadline] : []),
        ...(windowEnd === undefined ? [] : [windowEnd]),
        ...plan.budgets.map((b) => b.windowEnd.getTime() - 1_000)
      )
    );
    if (submitBefore.getTime() - now.getTime() < (currentContinuation ? X_THREAD_MIN_PERMIT_MS : 1_000))
      reject('SEND_QUOTA_WINDOW_CLOSING');
    const occupancyLeaseExpiresAt = extendedUpload
      ? new Date(Math.min(submitBefore.getTime(), now.getTime() + LOCAL_VIDEO_OCCUPANCY_MS))
      : undefined;
    await this.quotas.reserve(tx, org, execution.id, index, plan.budgets, now);
    const permit = randomBytes(32).toString('base64url');
    const changed = await tx.sendSegment.updateMany({
      where: { id: segment.id, status: 'PENDING' },
      data: {
        status: 'AUTHORIZED',
        permitHash: hashSecret(permit),
        submitBefore,
        authorizedAt: now,
        ...(nativeFlow ? { result: sendJson({
          ...(segment.result && typeof segment.result === 'object' && !Array.isArray(segment.result) ? segment.result : {}),
          authorizationMode, executionDeadline: submitBefore.toISOString(),
        }) } : {}),
      },
    });
    if (changed.count !== 1) reject('SEND_SEGMENT_CHANGED');
    await tx.sendExecution.update({
      where: { id: execution.id },
      data: {
        status: 'SENDING',
        startedAt: execution.startedAt ?? now,
        lastProgressAt: now,
        gapMs: plan.gapMs,
        ...(renewableX ? { context: sendJson({
          ...(execution.context as Prisma.JsonObject), xLocalVideoRenewal: true,
        }) } : {}),
        ...(nativeFlow ? { leaseExpiresAt: occupancyLeaseExpiresAt ??
          new Date(Math.max(execution.leaseExpiresAt.getTime(), submitBefore.getTime())) } : {}),
      },
    });
    await tx.sendIntent.update({
      where: { id: intent.id },
      data: { status: 'SENDING', revision: { increment: 1 } },
    });
    await tx.accountWriteState.update({
      where: { id: account.id },
      data: { activeExecutionId: execution.id },
    });
    return {
      granted: true as const,
      attemptId: execution.id,
      segmentIndex: index,
      fencingVersion: execution.fencingVersion,
      routeRevision: execution.routeRevision,
      contentRevision: execution.contentRevision,
      contentHash: segment.contentHash,
      targetAccount: execution.target,
      permit,
      submitBefore: submitBefore.toISOString(),
      ...(nativeFlow ? { authorizationMode: 'NATIVE_FLOW_V1' as const, executionDeadline: submitBefore.toISOString() } : {}),
      ...(occupancyLeaseExpiresAt ? { occupancyLeaseExpiresAt: occupancyLeaseExpiresAt.toISOString() } : {}),
      serverNow: now.toISOString(),
    };
  }

  async execution(tx: Prisma.TransactionClient, org: string, id: string) {
    const row = await tx.sendExecution.findFirst({
      where: { id, organizationId: org },
    });
    if (!row) throw new NotFoundException('SEND_EXECUTION_NOT_FOUND');
    return row;
  }

  async apiOutcome(
    org: string,
    executionId: string,
    index: number,
    outcome: SendOutcome,
    now = new Date()
  ) {
    const result = await sendTransaction(this.db, async (tx) => {
      const execution = await this.execution(tx, org, executionId);
      if (execution.kind !== 'API') reject('EXECUTION_CHANNEL_MISMATCH');
      return this.outcomeIn(tx, execution, index, outcome, now);
    });
    if (result.conflict)
      reject('SEND_OUTCOME_CONFLICT_REQUIRES_RECONCILIATION');
    await this.notifySendOutcome(org, executionId);
    return result;
  }

  /**
   * Announce the terminal state of the post/reply an execution belongs to.
   *
   * Must run AFTER the transaction that recorded the outcome has committed:
   * emitting inside it would leave a notification behind on rollback. The state
   * is read back from the database rather than derived from the outcome, so a
   * replay, a late segment report or a repeated removal report collapses into the
   * same fact. Event keys and dedup keys deliberately match the legacy publish
   * paths — the two pipelines never publish the same row, and matching keys make
   * a double report a no-op instead of a duplicate notification.
   *
   * Only the chain's root post speaks: follow-up thread segments are not separate
   * user actions, exactly as in the workflow's `i === 0` guard.
   */
  async notifySendOutcome(organizationId: string, executionId: string): Promise<void> {
    const notifications = this.notifications;
    if (!notifications) return;
    try {
      const execution = await this.db.sendExecution.findFirst({
        where: { id: executionId, organizationId },
        select: { sendIntentId: true },
      });
      if (!execution) return;
      const intent = await this.db.sendIntent.findFirst({
        where: { id: execution.sendIntentId, organizationId },
        select: { rootPostId: true, action: true },
      });
      if (!intent) return;
      const post = await this.db.post.findFirst({
        where: { id: intent.rootPostId, organizationId },
        select: {
          id: true,
          state: true,
          removedAt: true,
          releaseURL: true,
          projectId: true,
          providerIdentifier: true,
          integration: { select: { providerIdentifier: true } },
        },
      });
      if (!post) return;

      const platform = capitalize(
        post.integration?.providerIdentifier || post.providerIdentifier || ''
      );
      const projectId = post.projectId || undefined;

      if (intent.action === 'REPLY') {
        const reply = await this.db.engageSentReply.findUnique({
          where: { postId: post.id },
          select: { id: true },
        });
        if (!reply) return;
        const data = {
          platform,
          sent_reply_id: reply.id,
          project_id: projectId,
          external_url: post.releaseURL || undefined,
        };
        if (post.removedAt) {
          await notifications.notify({
            organizationId,
            eventKey: AiseeNotificationEvent.ENGAGE_REPLY_REMOVED,
            dedupKey: `engage.reply_removed:${reply.id}`,
            data,
            channel: AiseeNotificationChannel.ENGAGE,
          });
        }
        if (post.state === 'PUBLISHED') {
          await notifications.notify({
            organizationId,
            eventKey: AiseeNotificationEvent.ENGAGE_REPLIED,
            dedupKey: `engage.replied:${reply.id}`,
            data,
            channel: AiseeNotificationChannel.ENGAGE,
          });
        } else if (post.state === 'ERROR') {
          await notifications.notify({
            organizationId,
            eventKey: AiseeNotificationEvent.ENGAGE_REPLY_FAILED,
            dedupKey: `engage.reply_failed:${reply.id}`,
            data,
            channel: AiseeNotificationChannel.ENGAGE,
          });
        }
        return;
      }

      const data = {
        platform,
        post_id: post.id,
        project_id: projectId,
        external_url: post.releaseURL || undefined,
      };
      if (post.removedAt) {
        await notifications.notify({
          organizationId,
          eventKey: AiseeNotificationEvent.POST_REMOVED,
          dedupKey: `post.removed:${post.id}`,
          data,
        });
      }
      if (post.state === 'PUBLISHED') {
        await notifications.notify({
          organizationId,
          eventKey: AiseeNotificationEvent.POST_PUBLISHED,
          dedupKey: `post.published:${post.id}`,
          data,
        });
      }
      // A thread can end half-published: the anchor is live and a later segment
      // was never submitted. That is two facts, as on the legacy path, so both
      // events go out — each keyed on the anchor.
      const segments = await this.db.sendSegment.findMany({
        where: { executionId },
        select: { status: true },
      });
      if (post.state === 'ERROR' || segments.some((segment) => segment.status === 'NOT_SUBMITTED')) {
        await notifications.notify({
          organizationId,
          eventKey: AiseeNotificationEvent.POST_PUBLISH_FAILED,
          dedupKey: `post.publish_failed:${post.id}`,
          data,
        });
      }
    } catch (error) {
      // A notification is a side channel: the send outcome is already committed.
      this.logger.warn(
        `notifySendOutcome failed for execution=${executionId}: ` +
          `${(error as Error)?.message || error}`
      );
    }
  }

  private async assertLocalVideoStopIn(tx: Prisma.TransactionClient, execution: SendExecution,
    intent: SendIntent, segment: SendSegment,
    proof: LocalVideoStopProof,
    now: Date): Promise<YouTubeDraftRetry | undefined> {
    if (!isLongNativeMediaExecution(execution) || execution.id !== intent.activeExecutionId ||
        proof.fencingVersion !== execution.fencingVersion || execution.fencingVersion !== intent.fencingVersion ||
        intent.hasConfirmedSegments || segment.segmentIndex !== 0 || segment.postId !== intent.rootPostId ||
        !['RESERVED', 'SENDING', 'RECONCILING'].includes(execution.status) ||
        !['PENDING', 'AUTHORIZED', 'UNKNOWN'].includes(segment.status) ||
        intent.routeRevision !== execution.routeRevision || intent.contentRevision !== execution.contentRevision ||
        intent.integrationId !== execution.integrationId || intent.canonicalAccountKey !== execution.canonicalAccountKey ||
        !matchesSendActor(execution.target as unknown as SendActor, intent.target as unknown as SendActor))
      reject('STOP_CONFIRMATION_REQUIRED');
    const post = await tx.post.findFirst({ where: {
      id: segment.postId, organizationId: execution.organizationId, projectId: execution.projectId,
      sendIntentId: intent.id, deletedAt: null, integrationId: execution.integrationId, releaseId: null, releaseURL: null,
      routeRevision: execution.routeRevision, contentRevision: execution.contentRevision, state: { in: ['QUEUE', 'ERROR'] },
    } });
    if (!post || postSendHash(post) !== segment.contentHash)
      reject('STOP_CONFIRMATION_REQUIRED');

    if (proof.kind === 'publish_not_dispatched') {
      if ((execution.platform !== 'tiktok' && execution.platform !== 'douyin') || !canSettleTikTokPrePublishStop(segment))
        reject('STOP_CONFIRMATION_REQUIRED');
      return;
    }
    if (execution.platform !== 'youtube') reject('STOP_CONFIRMATION_REQUIRED');
    const inherited = readYouTubeDraftRetry(execution.context);
    const known = recordedYouTubeDraft(execution, segment);
    if (proof.kind === 'verified_draft') {
      if (!proof.videoId || (!inherited && !segment.permitHash) ||
          (inherited && proof.videoId !== inherited.videoId) || (known && proof.videoId !== known.videoId))
        reject('STOP_CONFIRMATION_REQUIRED');
      if (inherited) await this.assertYouTubeRetrySourceIn(tx, execution, segment, inherited, now);
      return inherited ?? { executionId: execution.id, videoId: proof.videoId };
    }
    if (inherited || readYouTubeDraftRetry(intent.context) || known ||
        await tx.sendSegment.count({ where: {
          organizationId: execution.organizationId, executionId: { not: execution.id },
          execution: { sendIntentId: intent.id }, status: { in: ['AUTHORIZED', 'UNKNOWN', 'CONFIRMED'] },
        } }))
      reject('STOP_CONFIRMATION_REQUIRED');
  }

  private async releaseUntouchedYouTubeRetryIn(tx: Prisma.TransactionClient, execution: SendExecution,
    intent: SendIntent, segment: SendSegment, outcome: SendOutcome, account: AccountWriteState, now: Date) {
    const draft = readYouTubeDraftRetry(intent.context);
    const safelyStopped = isYouTubePreSaveStopped(segment);
    if (!draft || draft.executionId !== execution.id ||
        (execution.status !== 'RETRY_REQUESTED' && !(safelyStopped && execution.status === 'FAILED_FINAL')) ||
        outcome.status !== 'confirmed' || outcome.platformId !== draft.videoId || !outcome.evidence?.trim() ||
        recordedYouTubeDraft(execution, segment)?.videoId !== draft.videoId ||
        segment.segmentIndex !== 0 || segment.postId !== intent.rootPostId ||
        (!safelyStopped && (execution.leaseExpiresAt > now || !segment.submitBefore)) ||
        !account.rolloutReady || intent.hasConfirmedSegments ||
        !['QUEUED', 'RESERVED', 'FAILED_FINAL'].includes(intent.status) ||
        intent.integrationId !== execution.integrationId || intent.canonicalAccountKey !== execution.canonicalAccountKey ||
        intent.routeRevision !== execution.routeRevision || intent.contentRevision !== execution.contentRevision ||
        !matchesSendActor(execution.target as unknown as SendActor, intent.target as unknown as SendActor))
      return false;
    const post = await tx.post.findFirst({ where: {
      id: segment.postId, organizationId: execution.organizationId, projectId: execution.projectId,
      sendIntentId: intent.id, deletedAt: null, integrationId: execution.integrationId, releaseId: null, releaseURL: null,
      routeRevision: execution.routeRevision, contentRevision: execution.contentRevision,
    } });
    if (!post || post.state === 'PUBLISHED' || postSendHash(post) !== segment.contentHash) return false;

    const replacements = await tx.sendExecution.findMany({ where: {
      organizationId: execution.organizationId, sendIntentId: intent.id, fencingVersion: { gt: execution.fencingVersion },
    } });
    const activeReplacement = replacements.find(row => row.id === intent.activeExecutionId);
    if ((intent.activeExecutionId && (!activeReplacement || activeReplacement.status !== 'RESERVED')) ||
        replacements.some(row => {
          const retry = readYouTubeDraftRetry(row.context);
          return retry?.executionId !== draft.executionId || retry.videoId !== draft.videoId ||
            !['RESERVED', 'FAILED_FINAL', 'CANCELLED', 'EXPIRED', 'RETRY_REQUESTED'].includes(row.status);
        })) return false;
    const replacementSegments = replacements.length ? await tx.sendSegment.findMany({ where: {
      organizationId: execution.organizationId, executionId: { in: replacements.map(row => row.id) },
    } }) : [];
    if (replacementSegments.length !== replacements.length || replacementSegments.some(row =>
      row.segmentIndex !== 0 || row.contentHash !== segment.contentHash || row.postId !== segment.postId ||
      ((row.authorizedAt || row.permitHash || row.submitBefore) && !isYouTubePreSaveStopped(row)) ||
      !(row.executionId === activeReplacement?.id ? row.status === 'PENDING' && !row.result
        : row.status === 'PENDING' || row.status === 'NOT_SUBMITTED'))) return false;
    if (activeReplacement) {
      await tx.sendExecution.update({
        where: { id: activeReplacement.id },
        data: { status: 'CANCELLED', resolutionRevision: { increment: 1 }, lastProgressAt: now },
      });
      await tx.accountWriteState.updateMany({
        where: { id: account.id, activeExecutionId: activeReplacement.id },
        data: { activeExecutionId: null },
      });
    }
    // The normal confirmation path now settles the original quota and intent.
    return true;
  }

  async outcomeIn(
    tx: Prisma.TransactionClient,
    execution: SendExecution,
    index: number,
    outcome: SendOutcome,
    now: Date,
    { verifiedReply = false, verifiedXDraft = false, administratorReview = false, reviewedPostAbsence = false, stoppedAt, videoStop }:
      { verifiedReply?: boolean; verifiedXDraft?: boolean; administratorReview?: boolean; reviewedPostAbsence?: boolean; stoppedAt?: Date;
        videoStop?: LocalVideoStopProof & { stoppedAt: Date } } = {}
  ) {
    if (
      outcome.url &&
      (!outcome.url.startsWith('https://') || outcome.url.length > 2048)
    )
      throw new BadRequestException('INVALID_SEND_RESULT_URL');
    if (
      !outcome.eventId?.trim() ||
      outcome.eventId.length > 200 ||
      !['confirmed', 'unknown', 'definitely_not_submitted'].includes(
        outcome.status
      )
    )
      throw new BadRequestException('INVALID_SEND_OUTCOME');
    // A settled event is a read. Only a first delivery advances the account write version.
    const key = {
      executionId: execution.id,
      segmentIndex: index,
      eventId: outcome.eventId,
    };
    const hash = sendHash(outcome);
    const prior = await tx.sendOutcomeEvent.findUnique({
      where: { executionId_segmentIndex_eventId: key },
    });
    if (prior) {
      if (prior.requestHash !== hash) reject('SEND_OUTCOME_EVENT_CONFLICT');
      return prior.result as { status: string; conflict?: boolean; retryNotBefore?: string };
    }
    const org = execution.organizationId;
    if (videoStop) await this.modes.lockModeIn(tx, org);
    const account = await tx.accountWriteState.findUniqueOrThrow({
      where: {
        organizationId_canonicalAccountKey: {
          organizationId: org,
          canonicalAccountKey: execution.canonicalAccountKey,
        },
      },
    });
    const locked = await tx.accountWriteState.updateMany({
      where: { id: account.id, revision: account.revision },
      data: { revision: { increment: 1 } },
    });
    if (locked.count !== 1) reject('ACCOUNT_WRITE_STATE_CHANGED');
    const intent = await tx.sendIntent.findUniqueOrThrow({
      where: { id: execution.sendIntentId },
    });
    const segment = await tx.sendSegment.findUniqueOrThrow({
      where: {
        executionId_segmentIndex: {
          executionId: execution.id,
          segmentIndex: index,
        },
      },
    });
    // Keep an observed publication candidate when a subsequent uncertain report has fewer details.
    // Each report is still recorded in the outcome ledger below.
    const unknownResult = hasPublicationEvidence([segment]) &&
      !hasPublicationEvidence([{ status: 'UNKNOWN', result: outcome }])
      ? sendJson(segment.result) : sendJson(outcome);
    const stoppedYouTubeDraft = videoStop
      ? await this.assertLocalVideoStopIn(tx, execution, intent, segment, videoStop, now) : undefined;
    // A generic stop report cannot overrule a publication candidate. Existing exact-draft
    // proof and audited administrator reconciliation can settle the original execution.
    if (outcome.status === 'definitely_not_submitted' && !administratorReview &&
        hasPublicationEvidence([segment], stoppedYouTubeDraft))
      reject('SEND_PUBLICATION_REVIEW_REQUIRED');
    const stopRetryFloor = new Date(Math.max(now.getTime(),
      (stoppedAt ?? videoStop?.stoppedAt ?? now).getTime() + SEND_RETRY_DELAY_MS));
    if (execution.platform === 'youtube' && isLongLocalVideoExecution(execution) && outcome.status === 'confirmed' &&
        (!/^[A-Za-z0-9_-]{11}$/.test(outcome.platformId ?? '') || outcome.url !== `https://www.youtube.com/watch?v=${outcome.platformId}`))
      throw new BadRequestException('PLATFORM_RESULT_REQUIRED');
    if (execution.platform === 'tiktok' && isLongNativeMediaExecution(execution) && outcome.status === 'confirmed') {
      const target = execution.target as { handle?: string } | null;
      const handle = target?.handle?.replace(/^@/, '').toLowerCase();
      const mediaKind = isLongLocalVideoExecution(execution) ? 'video' : 'photo';
      if (!handle || !/^[a-z\d_.]{1,24}$/.test(handle) || !/^\d{18,20}$/.test(outcome.platformId ?? '') ||
          outcome.url !== `https://www.tiktok.com/@${handle}/${mediaKind}/${outcome.platformId}`)
        throw new BadRequestException('PLATFORM_RESULT_REQUIRED');
    }
    if (execution.platform === 'xiaohongshu' && execution.action === 'POST' && outcome.status === 'confirmed' &&
        (!isLongNativeMediaExecution(execution) || !/^[a-f0-9]{24}$/.test(outcome.platformId ?? '') ||
          outcome.url !== `https://www.xiaohongshu.com/explore/${outcome.platformId}`))
      throw new BadRequestException('PLATFORM_RESULT_REQUIRED');
    if (execution.platform === 'douyin' && isLongNativeMediaExecution(execution) && outcome.status === 'confirmed') {
      const mediaPath = isLongLocalVideoExecution(execution) ? 'video' : 'note';
      if (!/^\d{18,20}$/.test(outcome.platformId ?? '') ||
          outcome.url !== `https://www.douyin.com/${mediaPath}/${outcome.platformId}`)
        throw new BadRequestException('PLATFORM_RESULT_REQUIRED');
    }
    if (usesCommentAnchor(execution.platform) && execution.action === 'REPLY' &&
        (outcome.status === 'confirmed' || (outcome.status === 'unknown' && outcome.url)) &&
        (execution.platform !== 'toutiao' || outcome.url)) {
      const manifest = execution.payload as Array<{ settings?: string }>;
      let settings: { replyToId?: string; replyUrl?: string } = {};
      try { settings = JSON.parse(manifest[0]?.settings ?? '{}') ?? {}; } catch { /* Reject an unreadable target below. */ }
      if (!hasControlledReplyTarget(execution.platform, settings) ||
          !matchesCommentReceipt(execution.platform, settings.replyToId, outcome.platformId, outcome.url, settings.replyUrl))
        throw new BadRequestException('PLATFORM_RESULT_REQUIRED');
    }
    if (execution.platform === 'tiktok' && execution.action === 'REPLY' && outcome.status === 'confirmed') {
      const manifest = execution.payload as Array<{ settings?: string }>;
      let settings: Record<string, unknown> = {};
      try { settings = JSON.parse(manifest[0]?.settings ?? '{}') ?? {}; } catch { /* Reject an unreadable target below. */ }
      if (!hasControlledReplyTarget('tiktok', settings) || !/^\d{18,20}$/.test(outcome.platformId ?? ''))
        throw new BadRequestException('PLATFORM_RESULT_REQUIRED');
      const target = new URL(settings.replyUrl as string);
      const expected = target.origin + target.pathname.replace(/\/$/, '') + '?comment=' + outcome.platformId;
      if (outcome.url !== expected) throw new BadRequestException('PLATFORM_RESULT_REQUIRED');
    }
    if (execution.platform === 'youtube' && execution.action === 'REPLY' && outcome.status === 'confirmed') {
      const manifest = execution.payload as Array<{ settings?: string }>;
      let settings: Record<string, unknown> = {};
      try { settings = JSON.parse(manifest[0]?.settings ?? '{}') ?? {}; } catch { /* Reject an unreadable target below. */ }
      if (!hasControlledReplyTarget('youtube', settings) || !/^[\w-]{1,128}$/.test(outcome.platformId ?? '') ||
          outcome.url !== `https://www.youtube.com/watch?v=${settings.replyToId}&lc=${outcome.platformId}`)
        throw new BadRequestException('PLATFORM_RESULT_REQUIRED');
    }
    const previousResult = segment.result as { platformId?: string; url?: string } | null;
    if (outcome.status === 'confirmed' && !outcome.platformId?.trim()) {
      // A verified permalink identifies a single browser publication. Threads
      // and API publishers still need the native ID to address later segments.
      let url: URL | undefined;
      try { url = new URL(outcome.url ?? ''); } catch { /* No usable platform result. */ }
      if (outcome.platformId || execution.kind !== 'EXTENSION' || !Array.isArray(execution.payload) ||
          execution.payload.length !== 1 || !url || url.protocol !== 'https:' ||
          url.username || url.password)
        throw new BadRequestException('PLATFORM_RESULT_REQUIRED');
    }
    const sameUrl = !!outcome.url && previousResult?.url === outcome.url;
    const sameResource = (!!outcome.platformId && outcome.platformId === previousResult?.platformId) ||
      (sameUrl && (!outcome.platformId || !previousResult?.platformId ||
        outcome.platformId === outcome.url || previousResult.platformId === previousResult.url));
    if (outcome.removal !== undefined) {
      if (!['removed', 'gone'].includes(outcome.removal) || outcome.status !== 'confirmed' ||
          segment.status !== 'CONFIRMED' || !sameResource || !outcome.evidence?.trim())
        reject('CONFIRMED_REMOVAL_EVIDENCE_REQUIRED');
      const published = await tx.post.findFirst({ where: {
        organizationId: org, id: segment.postId, sendIntentId: intent.id,
        releaseId: previousResult?.platformId ?? null,
        ...(previousResult?.platformId ? {} : { releaseURL: previousResult?.url }),
      } });
      if (!published) reject('CONFIRMED_REMOVAL_EVIDENCE_REQUIRED');
      // A removal appends a fact to a confirmed submission. It never settles quota again.
      await tx.post.updateMany({ where: {
        organizationId: org, id: segment.postId, sendIntentId: intent.id, removedAt: null,
      }, data: { removedAt: now, removedReason: outcome.removal } });
      await tx.engageSentReply.updateMany({ where: {
        organizationId: org, postId: segment.postId, removedAt: null,
      }, data: { removedAt: now, removedReason: outcome.removal } });
      if (outcome.url) await tx.post.updateMany({ where: {
        organizationId: org, id: segment.postId, sendIntentId: intent.id, releaseURL: null,
      }, data: { releaseURL: outcome.url } });
      const result: { status: string; removal: string; conflict?: boolean } = { status: 'CONFIRMED', removal: outcome.removal };
      await tx.sendOutcomeEvent.create({ data: {
        organizationId: org, ...key, requestHash: hash, evidence: sendJson(outcome), result,
      } });
      return result;
    }
    const superseded = isAccountChangeRevokedExecution(execution) || execution.status === 'RETRY_REQUESTED' || !!await tx.sendMutationReceipt.findFirst({
      where: { organizationId: org, OR: [
        { operation: `owner-send-retry:${execution.id}` },
        { operation: { in: [`post-now-account:${intent.rootPostId}`, `post-edit:${intent.rootPostId}`] },
          result: { path: ['supersededExecutionId'], equals: execution.id } },
      ] },
    });
    if (superseded && outcome.status === 'definitely_not_submitted')
      reject('SUPERSEDED_SEND_REQUIRES_RECONCILIATION');
    const unpermittedUnknown = segment.status === 'PENDING' && outcome.status === 'unknown' &&
      execution.kind === 'EXTENSION' && execution.platform === 'x' &&
      !segment.authorizedAt && !segment.permitHash && !segment.submitBefore;
    const exactYouTubeConfirmation = (superseded || isYouTubePreSaveStopped(segment)) &&
      await this.releaseUntouchedYouTubeRetryIn(tx, execution, intent, segment, outcome, account, now);
    const youtubeDraft = readYouTubeDraftRetry(execution.context);
    let conflict = (superseded && !exactYouTubeConfirmation) ||
      !!(youtubeDraft && outcome.status === 'confirmed' && outcome.platformId !== youtubeDraft.videoId) ||
      segment.status === 'CONFIRMED' &&
      outcome.status === 'confirmed' &&
      !sameResource;
    if (unpermittedUnknown && (intent.activeExecutionId !== execution.id || intent.fencingVersion !== execution.fencingVersion ||
        (account.activeExecutionId && account.activeExecutionId !== execution.id) || !['RESERVED', 'SENDING', 'RECONCILING'].includes(execution.status))) conflict = true;
    if (segment.status === 'NOT_SUBMITTED' && outcome.status === 'confirmed' && !verifiedReply && !exactYouTubeConfirmation)
      conflict = true;
    if (
      segment.status === 'PENDING' && !unpermittedUnknown && !superseded &&
      (outcome.status !== 'definitely_not_submitted' ||
        intent.activeExecutionId !== execution.id ||
        !['RESERVED', 'SENDING'].includes(execution.status))
    )
      reject('SEND_NOT_AUTHORIZED');
    const unpermittedXConfirmation = outcome.status === 'confirmed' && segment.status !== 'CONFIRMED' &&
      execution.kind === 'EXTENSION' && execution.platform === 'x' &&
      !segment.authorizedAt && !segment.permitHash && !segment.submitBefore;
    let confirmationGapMs = execution.gapMs ?? 0;
    if (unpermittedXConfirmation) {
      const plan = await this.quotas.resolve(tx, intent, account, index, now, { recordingConfirmation: true });
      confirmationGapMs = Math.max(confirmationGapMs, plan.gapMs);
      // Both original-node and attended receipts record a completed write, even over budget.
      await this.quotas.reserve(tx, org, execution.id, index,
        plan.budgets.map(budget => ({ ...budget, enforce: false })), now);
      await tx.sendExecution.update({ where: { id: execution.id }, data: { gapMs: confirmationGapMs } });
    }
    if (conflict) {
      if (unpermittedUnknown || (superseded && outcome.status === 'unknown' && segment.status !== 'CONFIRMED')) await tx.sendSegment.update({ where: { id: segment.id }, data: { status: 'UNKNOWN', result: unknownResult } });
      // Persist conflicting evidence and freeze the current owner; never roll this back by throwing inside the transaction.
      await tx.sendIntent.update({
        where: { id: intent.id },
        data: { status: 'RECONCILING', revision: { increment: 1 } },
      });
      const owner = account.activeExecutionId ?? intent.activeExecutionId ?? execution.id;
      // Keep both the content owner and any other in-flight account owner frozen.
      for (const id of new Set([execution.id, owner, intent.activeExecutionId ?? execution.id])) {
        const affected = await tx.sendExecution.update({
          where: { id },
          data: { status: 'RECONCILING', lastProgressAt: now },
        });
        if (affected.sendIntentId !== intent.id)
          await tx.sendIntent.update({
            where: { id: affected.sendIntentId },
            data: { status: 'RECONCILING', revision: { increment: 1 } },
          });
      }
      await tx.accountWriteState.update({
        where: { id: account.id },
        // A later receipt may clear an owner, but only a fresh deployment audit can lift quarantine.
        data: { activeExecutionId: owner, rolloutReady: false },
      });
      if (outcome.status === 'confirmed' && (segment.status === 'NOT_SUBMITTED' || (superseded && segment.status !== 'CONFIRMED'))) {
        if (segment.status === 'NOT_SUBMITTED') await this.quotas.correctLateConfirmation(
          tx,
          org,
          execution.id,
          index,
          now
        );
        await this.quotas.settle(tx, org, execution.id, index, true, now);
        await tx.sendSegment.update({
          where: { id: segment.id },
          data: {
            status: 'CONFIRMED',
            confirmedAt: now,
            result: sendJson(outcome),
          },
        });
        await tx.post.updateMany({
          where: { id: segment.postId, organizationId: org, releaseId: null, releaseURL: null },
          data: {
            state: 'PUBLISHED',
            releaseId: outcome.platformId ?? null,
            releaseURL: outcome.url ?? null,
            publishDate: now,
            error: null,
          },
        });
        await tx.sendIntent.update({
          where: { id: intent.id },
          data: { hasConfirmedSegments: true },
        });
        await tx.accountWriteState.update({
          where: { id: account.id },
          data: {
            firstConfirmedAt: account.firstConfirmedAt ?? now,
            lastConfirmedAt: now,
            nextWriteNotBefore: confirmationCooldown(account, now, confirmationGapMs),
          },
        });
      }
    } else if (
      segment.status !== 'CONFIRMED' &&
      (segment.status !== 'NOT_SUBMITTED' || ((verifiedReply || exactYouTubeConfirmation) && outcome.status === 'confirmed'))
    ) {
      if (outcome.status === 'definitely_not_submitted') {
        if (
          segment.status === 'PENDING' &&
          (await tx.sendSegment.count({
            where: {
              executionId: execution.id,
              segmentIndex: { lt: index },
              status: { not: 'CONFIRMED' },
            },
          }))
        )
          reject('PREVIOUS_SEGMENT_NOT_CONFIRMED');
        if (
          !outcome.stopped ||
          !outcome.evidence?.trim() ||
          (!videoStop && segment.submitBefore && segment.submitBefore > now &&
            !(reviewedPostAbsence && isLongNativeMediaExecution(execution)))
        )
          reject('STOP_CONFIRMATION_REQUIRED');
        const redditFlairStop = outcome.failureCode === 'CONTROLLED_REDDIT_FLAIR_SELECTION_REQUIRED' &&
          execution.kind === 'EXTENSION' && execution.action === 'POST' && execution.platform === 'reddit' &&
          index === 0 && Array.isArray(execution.payload) && execution.payload.length === 1 &&
          segment.status === 'PENDING' && !segment.permitHash && !segment.authorizedAt && !segment.submitBefore;
        await this.quotas.settle(tx, org, execution.id, index, false, now);
        await tx.sendSegment.update({
          where: { id: segment.id },
          data: { status: 'NOT_SUBMITTED', result: sendJson({ ...outcome,
            retryNotBefore: stopRetryFloor.toISOString(),
          }) },
        });
        await tx.sendExecution.update({
          where: { id: execution.id },
          data: { status: 'FAILED_FINAL', lastProgressAt: now },
        });
        await tx.sendIntent.update({
          where: { id: intent.id },
          data: {
            status: 'FAILED_FINAL',
            activeExecutionId: null,
            revision: { increment: 1 },
            ...(stoppedYouTubeDraft ? { context: sendJson({
              ...(intent.context as Record<string, unknown> | null),
              youtubeDraft: stoppedYouTubeDraft,
            }) } : redditFlairStop ? { context: sendJson({
              ...(intent.context as Record<string, unknown> | null),
              redditFlairSelectionExecutionId: execution.id,
            }) } : {}),
          },
        });
        const previousCooldown = videoStop ? cooldownBeforeLocalVideoExpiry(segment, account) : undefined;
        if (previousCooldown !== undefined) {
          await tx.accountWriteState.updateMany({
            where: { id: account.id, revision: account.revision + 1, activeExecutionId: null,
              nextWriteNotBefore: account.nextWriteNotBefore },
            data: { nextWriteNotBefore: previousCooldown && previousCooldown > stopRetryFloor ? previousCooldown : stopRetryFloor },
          });
        } else {
          await tx.accountWriteState.updateMany({
            where: { id: account.id, activeExecutionId: execution.id },
            data: { activeExecutionId: null, nextWriteNotBefore: confirmationCooldown(account, stopRetryFloor, 0) },
          });
        }
        await tx.post.updateMany({
          where: { organizationId: org, id: segment.postId, releaseId: null, releaseURL: null },
          data: { state: 'ERROR', error: redditFlairStop ? 'CONTROLLED_REDDIT_FLAIR_SELECTION_REQUIRED'
            : isNativeLocalVideoExecution(execution) && segment.status === 'PENDING' && outcome.failureCode === 'LOCAL_MEDIA_MISSING'
              ? 'LOCAL_MEDIA_MISSING' : 'SEND_DEFINITELY_NOT_SUBMITTED' },
        });
      } else if (outcome.status === 'unknown') {
        if (unpermittedUnknown) await tx.accountWriteState.update({ where: { id: account.id }, data: { activeExecutionId: execution.id } });
        await tx.sendSegment.update({
          where: { id: segment.id },
          data: { status: 'UNKNOWN', result: unknownResult },
        });
        await tx.sendExecution.update({
          where: { id: execution.id },
          data: { status: 'RECONCILING', lastProgressAt: now },
        });
        await tx.sendIntent.update({
          where: { id: intent.id },
          data: { status: 'RECONCILING', revision: { increment: 1 } },
        });
      } else {
        if (segment.status === 'NOT_SUBMITTED')
          await this.quotas.correctLateConfirmation(tx, org, execution.id, index, now);
        await this.quotas.settle(tx, org, execution.id, index, true, now);
        await tx.sendSegment.update({
          where: { id: segment.id },
          data: {
            status: 'CONFIRMED',
            confirmedAt: now,
            result: sendJson(outcome),
          },
        });
        await tx.post.updateMany({
          where: { organizationId: org, id: segment.postId, releaseId: null, releaseURL: null },
          data: {
            state: 'PUBLISHED',
            releaseId: outcome.platformId ?? null,
            releaseURL: outcome.url ?? null,
            publishDate: now,
            error: null,
          },
        });
        if (index === 0 && execution.action === 'REPLY') {
          const reply = await tx.engageSentReply.findUnique({
            where: { postId: segment.postId },
          });
          if (reply) {
            await tx.engageOpportunityState.updateMany({
              where: {
                organizationId: org,
                projectId: execution.projectId,
                opportunityId: reply.opportunityId,
                status: { in: ['NEW', 'AUTO_QUEUED', 'SCHEDULED'] },
              },
              data: { status: 'REPLIED' },
            });
            const keywords = (
              execution.context as { matchedKeywords?: string[] } | null
            )?.matchedKeywords;
            if (keywords)
              await tx.engageSentReply.update({
                where: { id: reply.id },
                data: { matchedKeywords: keywords },
              });
          }
        }
        const remaining = await tx.sendSegment.count({
          where: { executionId: execution.id, status: { not: 'CONFIRMED' } },
        });
        // An unknown intermediate segment is not automatically resumed by a late receipt.
        const complete = remaining === 0;
        const status = complete
          ? 'SUCCEEDED'
          : execution.status === 'RECONCILING' || verifiedXDraft
          ? 'RECONCILING'
          : 'SENDING';
        await tx.sendIntent.update({
          where: { id: intent.id },
          data: {
            status,
            hasConfirmedSegments: true,
            ...(complete ? { activeExecutionId: null } : {}),
            revision: { increment: 1 },
          },
        });
        await tx.sendExecution.update({
          where: { id: execution.id },
          data: { status, lastProgressAt: now },
        });
        await tx.accountWriteState.update({
          where: { id: account.id },
          data: {
            firstConfirmedAt: account.firstConfirmedAt ?? now,
            lastConfirmedAt: now,
            nextWriteNotBefore: confirmationCooldown(account, now, confirmationGapMs),
            ...(complete && account.activeExecutionId === execution.id
              ? { activeExecutionId: null }
              : {}),
          },
        });
      }
    }
    if (!conflict && segment.status === 'CONFIRMED' && outcome.status === 'confirmed' && previousResult) {
      // Enrich the same publication in both projections, preserving the
      // original event and leaving quota, ownership and publication time alone.
      const addedId = previousResult.platformId ? undefined : outcome.platformId;
      const addedUrl = previousResult.url ? undefined : outcome.url;
      if (addedId || addedUrl) {
        const updated = await tx.post.updateMany({
          where: { organizationId: org, id: segment.postId, sendIntentId: intent.id, state: 'PUBLISHED',
            releaseId: previousResult.platformId ?? null, releaseURL: previousResult.url ?? null },
          data: { ...(addedId ? { releaseId: addedId } : {}), ...(addedUrl ? { releaseURL: addedUrl } : {}) },
        });
        if (updated.count === 1) {
          await tx.sendSegment.update({
            where: { id: segment.id },
            data: { result: sendJson({ ...previousResult,
              ...(addedId ? { platformId: addedId } : {}), ...(addedUrl ? { url: addedUrl } : {}) }) },
          });
        }
      }
    }
    const result = {
      status: conflict
        ? 'RECONCILING'
        : outcome.status === 'unknown' && segment.status === 'CONFIRMED'
        ? 'CONFIRMED'
        : outcome.status,
      ...(conflict ? { conflict: true } : {}),
    };
    await tx.sendOutcomeEvent.create({
      data: {
        organizationId: org,
        ...key,
        requestHash: hash,
        evidence: sendJson(outcome),
        result: sendJson(result),
      },
    });
    return result;
  }

  async apiContext(org: string, executionId: string, index: number) {
    return sendTransaction(this.db, async (tx) => {
      const execution = await this.execution(tx, org, executionId);
      const intent = await tx.sendIntent.findUniqueOrThrow({
        where: { id: execution.sendIntentId },
      });
      const segment = await tx.sendSegment.findUniqueOrThrow({
        where: {
          executionId_segmentIndex: { executionId, segmentIndex: index },
        },
      });
      const post = await tx.post.findUniqueOrThrow({
        where: { id: segment.postId },
      });
      const integration = await tx.integration.findUniqueOrThrow({
        where: { id: execution.integrationId },
      });
      const previous =
        index > 0
          ? await tx.sendSegment.findUnique({
              where: {
                executionId_segmentIndex: {
                  executionId,
                  segmentIndex: index - 1,
                },
              },
            })
          : null;
      const account = await tx.accountWriteState.findUniqueOrThrow({
        where: {
          organizationId_canonicalAccountKey: {
            organizationId: org,
            canonicalAccountKey: execution.canonicalAccountKey,
          },
        },
      });
      return {
        execution,
        intent,
        segment,
        post,
        integration,
        previousResult: previous?.result as { platformId?: string } | null,
        nextWriteNotBefore: account.nextWriteNotBefore,
      };
    });
  }

  /** An attended review settles a single saved reply through its original ledger. */
  async verifySavedReply(
    org: string,
    user: string,
    executionId: string,
    sentReplyId: string,
    body: SendOutcome & { expectedResolutionRevision: number; text: string; targetUrl: string; reviewedNotSent?: boolean; verifiedAccountId?: string }
  ) {
    const outcome = await sendTransaction(this.db, async (tx) => {
      await this.assertMember(tx, org, user);
      const execution = await this.execution(tx, org, executionId);
      const intent = await tx.sendIntent.findFirst({ where: { id: execution.sendIntentId, organizationId: org } });
      const reply = await tx.engageSentReply.findFirst({ where: {
        id: sentReplyId, organizationId: org, projectId: execution.projectId,
      } });
      const post = reply && await tx.post.findFirst({ where: {
        id: reply.postId, organizationId: org, projectId: execution.projectId, sendIntentId: execution.sendIntentId,
      } });
      const payload = execution.payload as Array<{ id: string; text?: string; content?: string; settings?: string }>;
      const target = execution.target as { id?: string; idNamespace?: string; handle?: string };
      const normalize = (text: string) => text.normalize('NFC').replace(/[\u200b\ufeff]/g, '').replace(/\s+/g, ' ').trim();
      const storyId = (value?: string) => {
        try {
          const url = new URL(value ?? '');
          return url.protocol === 'https:' && !url.username && !url.password && !url.port
            ? /(?:\/p\/|[-/])([a-f0-9]{12})\/?$/i.exec(url.pathname)?.[1]?.toLowerCase() : undefined;
        } catch { return undefined; }
      };
      let settings: { replyUrl?: string; replyToId?: string; reply_to_tweet_id?: string } = {};
      try { settings = JSON.parse(payload?.[0]?.settings ?? '{}'); } catch { /* Reject malformed original settings below. */ }
      const devto = execution.platform === 'devto';
      const receiptReview = body.verifiedAccountId !== undefined;
      const identityPlatform = execution.platform === 'linkedin' && target?.idNamespace === 'linkedin.organization_id'
        ? 'linkedin-page' : execution.platform;
      const receiptMatches = receiptReview && execution.kind === 'EXTENSION' && body.status === 'confirmed' &&
        !!target?.id && !!target.idNamespace && target.id === body.verifiedAccountId &&
        !!stableSocialIdentity(identityPlatform, target.idNamespace, target.id) &&
        !!intent?.target && matchesSendActor(intent.target as unknown as SendActor, { id: target.id, idNamespace: target.idNamespace }) &&
        body.text === (payload?.[0]?.text ?? payload?.[0]?.content) &&
        !body.stopped && !body.reviewedNotSent && !body.removal &&
        matchesReviewedComment(execution.platform, settings, body.targetUrl, target, body.platformId ?? '', body.url);
      const legacyReview = devto
        ? execution.kind === 'EXTENSION' && body.status === 'definitely_not_submitted' &&
          target?.idNamespace === 'devto.user_id' && /^\d+$/.test(target.id ?? '') &&
          typeof settings.replyUrl === 'string' && hasControlledReplyTarget('devto', settings) &&
          /^\/[a-z0-9_-]+\/[a-z0-9_-]+\/?$/i.test(new URL(settings.replyUrl).pathname) &&
          body.targetUrl === settings.replyUrl
        : execution.platform === 'medium' && target?.idNamespace === 'medium.handle' && !!target.id &&
          !!storyId(settings.replyUrl) && storyId(body.targetUrl) === storyId(settings.replyUrl);
      const supported = receiptReview ? receiptMatches : legacyReview;
      if (!supported || !intent || !reply || !post || post.deletedAt || post.error?.startsWith('Manually marked failed: ') ||
          intent.rootPostId !== post.id || intent.projectId !== execution.projectId ||
          intent.platform !== execution.platform || intent.action !== 'REPLY' ||
          execution.action !== 'REPLY' || payload?.length !== 1 || payload[0].id !== post.id ||
          !body.text?.trim() || normalize(body.text) !== normalize(payload[0].text ?? payload[0].content ?? ''))
        reject('SEND_REPLY_VERIFICATION_SCOPE_MISMATCH');
      if (devto || receiptReview) {
        const owner = (intent.policySnapshot as { policyOwnerUserId?: string } | null)?.policyOwnerUserId;
        const node = execution.extensionNodeId && await tx.extensionNode.findFirst({
          where: { id: execution.extensionNodeId, organizationId: org },
        });
        const originalSender = node?.registeredByUserId === user;
        if (!originalSender && (receiptReview || owner !== user))
          throw new ForbiddenException('SEND_REPLY_REVIEW_PERMISSION_REQUIRED');
      }
      if (!['confirmed', 'definitely_not_submitted'].includes(body.status) || !body.evidence?.trim())
        throw new BadRequestException('SEND_RECONCILIATION_EVIDENCE_REQUIRED');
      let platformId: string | undefined;
      if (receiptReview) {
        platformId = body.platformId;
      } else if (body.status === 'confirmed') {
        let url: URL;
        try { url = new URL(body.url ?? ''); } catch { throw new BadRequestException('INVALID_MEDIUM_REPLY_RECEIPT'); }
        const match = url.pathname.match(/^\/@([^/]+)\/[^/]+-([a-f0-9]{12})$/i);
        if (url.protocol !== 'https:' || url.host !== 'medium.com' || url.username || url.password ||
            url.search || url.hash || !match || match[1] !== target.id ||
            storyId(settings.replyUrl) === match[2].toLowerCase())
          throw new BadRequestException('INVALID_MEDIUM_REPLY_RECEIPT');
        platformId = match[2].toLowerCase();
      } else if (!body.reviewedNotSent || !body.stopped) {
        reject('REPLY_ABSENCE_REVIEW_REQUIRED');
      }
      const event: SendOutcome = {
        eventId: `reply-review:${user}:${sendHash(body.eventId)}`,
        status: body.status, evidence: `Reply owner ${user}: ${body.evidence}`,
        ...(platformId ? { platformId, ...(body.url ? { url: body.url } : {}) } : { stopped: true }),
      };
      if (execution.fencingVersion !== intent.fencingVersion ||
          (intent.activeExecutionId && intent.activeExecutionId !== executionId))
        reject('SEND_REPLY_VERIFICATION_NOT_SETTLED');
      const confirmed = receiptReview
        ? { status: 'confirmed' as const, platformId, ...(body.url ? { url: body.url } : {}) }
        : { status: 'confirmed' as const, url: body.url! };
      const prior = await tx.sendOutcomeEvent.findUnique({ where: { executionId_segmentIndex_eventId: {
        executionId, segmentIndex: 0, eventId: event.eventId,
      } } });
      if (prior) {
        const legacyHash = platformId && !receiptReview ? sendHash({ ...event, platformId: body.url }) : undefined;
        if (prior.requestHash !== sendHash(event) && prior.requestHash !== legacyHash)
          reject('SEND_OUTCOME_EVENT_CONFLICT');
        if (body.status === 'definitely_not_submitted' &&
            (intent.status !== 'FAILED_FINAL' || intent.activeExecutionId || intent.hasConfirmedSegments))
          reject('SEND_RETRY_UNSAFE');
        return body.status === 'confirmed' ? confirmed : { status: 'retryable' as const };
      }
      if (!Number.isSafeInteger(body.expectedResolutionRevision) || body.expectedResolutionRevision !== execution.resolutionRevision)
        reject('SEND_RESOLUTION_REVISION_CONFLICT');
      const segments = receiptReview
        ? (await this.sendReviewScope(tx, org, null, executionId, post.id, 'REPLY')).segments
        : await tx.sendSegment.findMany({ where: { executionId, organizationId: org } });
      const segment = segments[0];
      const now = new Date();
      if (receiptReview) {
        if (execution.platform === 'x' || execution.platform === 'reddit') {
          const opportunity = await tx.engageOpportunity.findUnique({ where: { id: reply.opportunityId },
            select: { externalPostUrl: true } });
          if (opportunity?.externalPostUrl !== body.targetUrl) reject('SEND_REPLY_VERIFICATION_SCOPE_MISMATCH');
        }
        const saved = segment?.result as { status?: string; platformId?: string; url?: string } | null;
        if (intent.status !== 'RECONCILING' || execution.status !== 'RECONCILING' ||
            segment?.status !== 'UNKNOWN' || !segment.authorizedAt || !segment.permitHash || !segment.submitBefore ||
            saved?.status !== 'unknown' || saved.platformId !== platformId ||
            ((saved.url || execution.platform === 'x' || execution.platform === 'linkedin') && saved.url !== body.url) ||
            intent.canonicalAccountKey !== execution.canonicalAccountKey)
          reject('SEND_REPLY_VERIFICATION_NOT_SETTLED');
      }
      // A lookup never revokes a live writer or supersedes a newer retry.
      if (segments.length !== 1 || segment.segmentIndex !== 0 || segment.postId !== post.id ||
          !['RECONCILING', 'FAILED_FINAL'].includes(execution.status) ||
          !['UNKNOWN', 'NOT_SUBMITTED'].includes(segment.status) ||
          (segment.submitBefore && segment.submitBefore > now))
        reject('SEND_REPLY_VERIFICATION_NOT_SETTLED');
      if (body.status === 'definitely_not_submitted' && intent.hasConfirmedSegments) reject('SEND_RETRY_UNSAFE');
      // Legacy Medium confirmation and absence reviews cannot replace saved publication evidence.
      if (!receiptReview && await this.publicationReviewRequiredIn(tx, intent)) reject('SEND_PUBLICATION_REVIEW_REQUIRED');
      const result = await this.outcomeIn(tx, execution, 0, event, now, { verifiedReply: true });
      if (result.conflict) reject('SEND_OUTCOME_CONFLICT_REQUIRES_RECONCILIATION');
      const settled = await tx.sendIntent.findUniqueOrThrow({ where: { id: intent.id } });
      if (body.status === 'definitely_not_submitted' &&
          (settled.status !== 'FAILED_FINAL' || settled.activeExecutionId || settled.hasConfirmedSegments))
        reject('SEND_RETRY_UNSAFE');
      await tx.sendExecution.update({ where: { id: executionId }, data: { resolutionRevision: { increment: 1 } } });
      return body.status === 'confirmed' ? confirmed : { status: 'retryable' as const };
    });
    await this.notifySendOutcome(org, executionId);
    return outcome;
  }

  /** Only the in-place Post Now transaction can supersede an earlier attempt under the current project sender. */
  private async supersedePostNowAttemptIn(tx: Prisma.TransactionClient, org: string, rootId: string, intent: SendIntent, now: Date, reviewedExecutionId?: string) {
    if (!intent.activeExecutionId) reject('SEND_POST_REVIEW_NOT_SETTLED');
    if (reviewedExecutionId !== intent.activeExecutionId) reject('SEND_DUPLICATE_RISK_CONFIRMATION_REQUIRED');
    const { execution, segments } = await this.sendReviewScope(tx, org, null, intent.activeExecutionId, rootId);
    if (readYouTubeDraftRetry(intent.context) || recordedYouTubeDraft(execution, segments[0]))
      reject('YOUTUBE_DRAFT_RETRY_REQUIRED');
    if (await this.publicationReviewRequiredIn(tx, intent)) reject('SEND_PUBLICATION_REVIEW_REQUIRED');
    const account = await this.assertPostReviewStopped(tx, execution, intent, segments, now, false);
    if (account.activeExecutionId === execution.id &&
        (await releaseExpiredAccountWriterIn(tx, account, now)).activeExecutionId === execution.id)
      reject('SEND_POST_REVIEW_NOT_SETTLED');
    await tx.sendExecution.update({ where: { id: execution.id }, data: {
      status: 'RETRY_REQUESTED', resolutionRevision: { increment: 1 }, lastProgressAt: now,
    } });
    return execution.id;
  }

  /** Resolve the exact frozen chain. A null user is reserved for the already authorized in-place Post Now. */
  private async sendReviewScope(tx: Prisma.TransactionClient, org: string, user: string | null, executionId: string, rootPostId: string, action: 'POST' | 'REPLY' = 'POST', ownerRetry = false) {
    if (user !== null) await this.assertMember(tx, org, user);
    const execution = await this.execution(tx, org, executionId);
    const intent = await tx.sendIntent.findFirst({ where: { id: execution.sendIntentId, organizationId: org } });
    const post = await tx.post.findFirst({ where: { id: rootPostId, organizationId: org, deletedAt: null, parentPostId: null } });
    if (user !== null) {
      const node = execution.extensionNodeId ? await tx.extensionNode.findFirst({ where: { id: execution.extensionNodeId, organizationId: org } }) : null;
      const owner = (intent?.policySnapshot as { policyOwnerUserId?: string } | null)?.policyOwnerUserId;
      if (owner !== user && node?.registeredByUserId !== user)
        throw new ForbiddenException('SEND_POST_REVIEW_PERMISSION_REQUIRED');
    }
    // An accepted owner retry has already fenced the writer. Only the immediately
    // superseded attempt may supply evidence for a held original, never a new write.
    const queuedRetry = ownerRetry && action === 'POST' && execution.status === 'RETRY_REQUESTED';
    if (!intent || !post || execution.kind !== 'EXTENSION' || execution.action !== action || intent.action !== action ||
        intent.rootPostId !== rootPostId || post.sendIntentId !== intent.id || post.projectId !== execution.projectId ||
        intent.projectId !== execution.projectId || intent.platform !== execution.platform ||
        canonicalControlledPlatform(post.providerIdentifier!) !== execution.platform ||
        post.integrationId !== execution.integrationId || intent.integrationId !== execution.integrationId ||
        post.routeRevision !== execution.routeRevision || post.contentRevision !== execution.contentRevision ||
        intent.routeRevision !== execution.routeRevision || intent.contentRevision !== execution.contentRevision ||
        intent.fencingVersion !== execution.fencingVersion + (queuedRetry ? 1 : 0) || post.releaseId || intent.hasConfirmedSegments)
      reject('SEND_POST_REVIEW_NOT_SETTLED');
    await this.projects.assertProjectAccess(org, execution.projectId);
    const payload = execution.payload as Array<{ id?: string; contentHash?: string }>;
    const segments = await tx.sendSegment.findMany({ where: { executionId, organizationId: org }, orderBy: { segmentIndex: 'asc' } });
    const posts = await this.chain(tx, org, rootPostId);
    if (!Array.isArray(payload) || !payload.length || payload.length !== segments.length || posts.length !== payload.length ||
        (action === 'REPLY' && payload.length !== 1) || new Set(payload.map(row => row?.id)).size !== payload.length ||
        posts.some((row, index) => payload[index]?.id !== row.id || segments[index]?.segmentIndex !== index ||
          segments[index]?.postId !== row.id || payload[index]?.contentHash !== postSendHash(row) ||
          segments[index]?.contentHash !== payload[index]?.contentHash || row.sendIntentId !== intent.id ||
          row.integrationId !== execution.integrationId || row.routeRevision !== execution.routeRevision ||
          row.contentRevision !== execution.contentRevision || row.releaseId || row.releaseURL || row.state === 'PUBLISHED') ||
        await tx.sendSegment.count({ where: { organizationId: org, status: 'CONFIRMED', execution: { sendIntentId: intent.id } } }))
      reject('SEND_POST_REVIEW_NOT_SETTLED');
    const explicitManualPost = ownerRetry && action === 'POST' && intent.sendOrigin === 'MANUAL' &&
      post.publishMethod === 'EXTENSION' && post.accountSelectionMode === 'EXPLICIT' && post.bindingSource === 'EXPLICIT';
    // Modern attempts already carry the explicit selection. Keep ordinary
    // retry and platform-specific stop recovery unchanged for those attempts.
    const legacyAttempt = (execution.context as Prisma.JsonObject | null)?.explicitAccountSelection !== execution.integrationId;
    const reconfirm = explicitManualPost && (queuedRetry || (legacyAttempt && segments.some(row => row.status === 'UNKNOWN'))) &&
      await controlledAccountSelectionBlockIn(tx, intent, post) === 'SEND_BINDING_RECONFIRMATION_REQUIRED';
    if (queuedRetry) {
      const now = new Date();
      if (!reconfirm || intent.status !== 'QUEUED' || intent.activeExecutionId ||
          posts.some(row => row.state !== 'QUEUE' || row.claimedAt) ||
          execution.leaseExpiresAt > now || !segments.some(row => row.status === 'UNKNOWN') ||
          segments.some(row => row.status === 'AUTHORIZED' ||
            (row.submitBefore && row.submitBefore > now && !isLongNativeMediaExecution(execution))) ||
          !await tx.sendMutationReceipt.findFirst({ where: {
            organizationId: org, operation: `owner-send-retry:${execution.id}`,
            result: { path: ['sendIntentId'], equals: intent.id },
          }, select: { id: true } })) reject('SEND_POST_REVIEW_NOT_SETTLED');
    }
    if (reconfirm) {
      const route = await this.bindings.resolveForEnqueueInTransaction(tx, org, intent.projectId,
        intent.platform, 'POST', execution.integrationId, false);
      if (!route || route.integrationId !== execution.integrationId ||
          route.canonicalAccountKey !== intent.canonicalAccountKey || route.canonicalAccountKey !== execution.canonicalAccountKey ||
          !matchesSendActor(route.targetAccount, execution.target as unknown as SendActor) ||
          !matchesSendActor(route.targetAccount, intent.target as unknown as SendActor))
        reject('SEND_TARGET_ACCOUNT_MISMATCH');
    }
    return { execution, intent, posts, segments, segment: segments[0], queuedRetry, reconfirm };
  }


  private async legacyAutomaticVideoRetryIn(tx: Prisma.TransactionClient, intent: SendIntent, image: string | null) {
    if (intent.action !== 'POST' || intent.fencingVersion < 2 || !['tiktok', 'douyin', 'youtube'].includes(intent.platform) ||
        !localOpfsVideo(image)) return null;
    const latest = await tx.sendExecution.findFirst({
      where: { organizationId: intent.organizationId, sendIntentId: intent.id,
        status: { in: ['RETRY_REQUESTED', 'FAILED_FINAL', 'SUCCEEDED', 'RECONCILING'] } },
      orderBy: { fencingVersion: 'desc' },
    });
    if (latest?.status !== 'RETRY_REQUESTED' || latest.resolutionRevision !== 0 || !isLongLocalVideoExecution(latest))
      return null;
    const segment = await tx.sendSegment.findUnique({
      where: { executionId_segmentIndex: { executionId: latest.id, segmentIndex: 0 } },
    });
    const stop = segment?.result as { eventId?: string; failureCode?: string } | null;
    if (segment?.status !== 'NOT_SUBMITTED' || segment.postId !== intent.rootPostId || !stop?.eventId ||
        stop.failureCode !== (intent.platform === 'tiktok' ? 'TIKTOK_PRE_PUBLISH_STOPPED' : intent.platform === 'douyin' ? 'DOUYIN_PRE_PUBLISH_STOPPED' : 'YOUTUBE_PRE_SAVE_STOPPED')) return null;
    // Only the former automatic stop response returned a retry deadline in the event ledger.
    const event = await tx.sendOutcomeEvent.findUnique({ where: {
      executionId_segmentIndex_eventId: { executionId: latest.id, segmentIndex: 0, eventId: stop.eventId },
    } });
    const response = event?.result as { status?: string; retryNotBefore?: string } | null;
    return response?.status === 'definitely_not_submitted' && Number.isFinite(Date.parse(response.retryNotBefore ?? ''))
      ? latest : null;
  }

  private async publicationReviewRequiredIn(tx: Prisma.TransactionClient, intent: SendIntent,
    draft = readYouTubeDraftRetry(intent.context)) {
    // The first execution has no history. Once fenced, inspect the original intent's
    // receipts: queue, route, and display status can all change after a retry.
    if (intent.fencingVersion === 0) return false;
    const segments = await tx.sendSegment.findMany({
      where: { organizationId: intent.organizationId, status: 'UNKNOWN', execution: { sendIntentId: intent.id } },
      select: { status: true, result: true },
    });
    return hasPublicationEvidence(segments, draft);
  }

  private async assertPostReviewStopped(tx: Prisma.TransactionClient, execution: SendExecution, intent: SendIntent,
    segments: Array<{ status: string; submitBefore: Date | null; authorizedAt: Date | null; permitHash: string | null; result: unknown }>, now: Date, requireIdleAccount = true, allowStoppedFlairNotice = false) {
    const account = await tx.accountWriteState.findUniqueOrThrow({ where: { organizationId_canonicalAccountKey: {
      organizationId: execution.organizationId, canonicalAccountKey: execution.canonicalAccountKey,
    } } });
    // A local upload requires BOTH a permit and a renewable lease. RECONCILING cannot renew.
    const video = isLongNativeMediaExecution(execution);
    let uncertain = false;
    for (const segment of segments) {
      const result = segment.result as { status?: string; stopped?: boolean } | null;
      const unpermitted = !segment.submitBefore && !segment.authorizedAt && !segment.permitHash;
      const exposed = unpermitted && segment.status === 'PENDING' && result?.status === 'draft_exposed' &&
        execution.status === 'SENDING' && intent.status === 'SENDING';
      const unknown = segment.status === 'UNKNOWN' && execution.status === 'RECONCILING' && intent.status === 'RECONCILING' &&
        (segment.submitBefore ? (video && !!segment.permitHash && !!segment.authorizedAt) || segment.submitBefore <= now : unpermitted && result?.status === 'unknown');
      const untouched = segment.status === 'PENDING' && unpermitted && !segment.result;
      const stopped = segment.status === 'NOT_SUBMITTED' && result?.status === 'definitely_not_submitted' && result.stopped === true;
      if ((!exposed && !unknown && !untouched && !stopped) || (!video && segment.submitBefore && !(segment.submitBefore <= now)))
        reject('SEND_POST_REVIEW_NOT_SETTLED');
      uncertain ||= exposed || unknown;
    }
    const stoppedFlairReview = execution.action === 'POST' && execution.platform === 'reddit' &&
      execution.status === 'FAILED_FINAL' && intent.status === 'FAILED_FINAL' && !intent.activeExecutionId &&
      ((intent.context as any)?.redditFlairSelectionExecutionId === execution.id || allowStoppedFlairNotice) && segments.length === 1 &&
      segments.every(segment => segment.status === 'NOT_SUBMITTED' &&
        (segment.result as { status?: string; stopped?: boolean } | null)?.status === 'definitely_not_submitted' &&
        (segment.result as { stopped?: boolean } | null)?.stopped === true);
    const stoppedBeforeFlairPermit = stoppedFlairReview && segments.every(segment =>
      !segment.submitBefore && !segment.authorizedAt && !segment.permitHash &&
      (segment.result as { failureCode?: string } | null)?.failureCode === 'CONTROLLED_REDDIT_FLAIR_SELECTION_REQUIRED');
    if (uncertain && execution.lastProgressAt && execution.lastProgressAt.getTime() + SEND_RETRY_DELAY_MS > now.getTime())
      reject('SEND_POST_REVIEW_NOT_SETTLED');
    if ((!stoppedFlairReview && (!uncertain || intent.activeExecutionId !== execution.id)) ||
        (!stoppedBeforeFlairPermit && execution.leaseExpiresAt > now) ||
        (requireIdleAccount && account.activeExecutionId && account.activeExecutionId !== execution.id))
      reject('SEND_POST_REVIEW_NOT_SETTLED');
    return account;
  }

  private async assertYouTubeRetrySourceIn(tx: Prisma.TransactionClient, replacement: SendExecution,
    segment: SendSegment, draft: YouTubeDraftRetry, now: Date) {
    const source = await tx.sendExecution.findFirst({ where: {
      id: draft.executionId, organizationId: replacement.organizationId, sendIntentId: replacement.sendIntentId,
      projectId: replacement.projectId, integrationId: replacement.integrationId,
      canonicalAccountKey: replacement.canonicalAccountKey, extensionNodeId: replacement.extensionNodeId,
      routeRevision: replacement.routeRevision, contentRevision: replacement.contentRevision,
      status: { in: ['RETRY_REQUESTED', 'FAILED_FINAL'] }, fencingVersion: { lt: replacement.fencingVersion },
    } });
    const original = source && await tx.sendSegment.findFirst({ where: {
      executionId: source.id, organizationId: source.organizationId, segmentIndex: 0,
      postId: segment.postId, contentHash: segment.contentHash,
    } });
    if (!source || !original || !matchesSendActor(source.target as unknown as SendActor, replacement.target as unknown as SendActor) ||
        recordedYouTubeDraft(source, original)?.videoId !== draft.videoId ||
        (!isYouTubePreSaveStopped(original) && (source.status !== 'RETRY_REQUESTED' ||
          source.leaseExpiresAt > now || !original.submitBefore)))
      reject('YOUTUBE_DRAFT_RETRY_SCOPE_CHANGED');
  }

  async postReview(org: string, user: string, executionId: string, rootPostId: string) {
    return sendTransaction(this.db, async tx => {
      const { execution, intent, segments, segment, queuedRetry, reconfirm } =
        await this.sendReviewScope(tx, org, user, executionId, rootPostId, 'POST', true);
      const now = new Date();
      const existingDraft = readYouTubeDraftRetry(intent.context) ?? recordedYouTubeDraft(execution, segment);
      if (await this.publicationReviewRequiredIn(tx, intent, existingDraft)) return {
        canReviewNotSent: false, canRetryUnconfirmed: false, expectedResolutionRevision: execution.resolutionRevision,
        retryBlockedReason: 'SEND_PUBLICATION_REVIEW_REQUIRED',
      };
      if (execution.status === 'RECONCILING' && segments.some(s => s.status === 'UNKNOWN') &&
          (isLongNativeMediaExecution(execution) || execution.leaseExpiresAt <= now && segments.every(s => !s.submitBefore || s.submitBefore <= now))) {
        const deadline = Math.max(execution.lastProgressAt.getTime() + SEND_RETRY_DELAY_MS, execution.leaseExpiresAt.getTime());
        if (deadline > now.getTime()) return {
          canReviewNotSent: false, canRetryUnconfirmed: false, expectedResolutionRevision: execution.resolutionRevision,
          retryAvailableAt: new Date(deadline).toISOString(), serverNow: now.toISOString(),
        };
      }
      if (!queuedRetry) await this.assertPostReviewStopped(tx, execution, intent, segments, now, true, true);
      const mode = await this.modes.stateIn(tx, org);
      const account = await tx.accountWriteState.findUnique({ where: { organizationId_canonicalAccountKey: {
        organizationId: org, canonicalAccountKey: execution.canonicalAccountKey,
      } } });
      const canRetryUnconfirmed = mode.mode === 'CONTROLLED' && !!account?.rolloutReady && (!queuedRetry || !account.activeExecutionId) &&
        (execution.status !== 'FAILED_FINAL' || (intent.context as any)?.redditFlairSelectionExecutionId === execution.id) &&
        await this.claimProjectActive(org, execution.projectId);
      const target = execution.target as { id: string; idNamespace: string; handle?: string };
      const nativeYouTube = execution.platform === 'youtube' && isLongLocalVideoExecution(execution);
      const exactDraft = nativeYouTube && (readYouTubeDraftRetry(execution.context) || recordedYouTubeDraft(execution, segment));
      return { canReviewNotSent: !queuedRetry && segments.length === 1 && !exactDraft, canRetryUnconfirmed, expectedResolutionRevision: execution.resolutionRevision,
        ...(reconfirm ? { reconfirmIntegrationId: execution.integrationId } : {}),
        ...(nativeYouTube ? { supportsYouTubeDraftRetry: true as const } : {}),
        ...(execution.platform === 'reddit' ? { supportsRedditFlairRetry: true as const, supportsRedditFlairReplacement: true as const, supportsRedditFlairSelectionPersistence: true as const, supportsRedditFlairSelectionNotice: true as const } : {}),
        targetAccount: { id: target.id, idNamespace: target.idNamespace, ...(target.handle ? { handle: target.handle } : {}) } };
    });
  }

  /** An explicit owner request supersedes uncertainty without claiming non-submission. */
  async retryUnconfirmedPost(org: string, user: string, executionId: string, rootPostId: string,
    body: { requestId: string; expectedResolutionRevision: number; confirmDuplicateRisk?: boolean; confirmedIntegrationId?: string; type?: 'now' | 'youtube-draft'; redditFlair?: RedditFlairReview; youtubeDraft?: YouTubeDraftRetry }) {
    if ((body.type === 'youtube-draft') !== !!body.youtubeDraft) reject('YOUTUBE_DRAFT_RETRY_REQUIRED');
    return this.requeueUnconfirmedSend(org, user, executionId, { rootPostId }, body, body.type === 'now');
  }

  async retryUnconfirmedReply(org: string, user: string, executionId: string, sentReplyId: string,
    body: { requestId: string; expectedResolutionRevision: number; confirmDuplicateRisk?: boolean }) {
    const result = await this.requeueUnconfirmedSend(org, user, executionId, { sentReplyId }, body);
    return result.status === 'QUEUED' ? { status: 'requeued' as const } : result;
  }

  private async requeueUnconfirmedSend(org: string, user: string, executionId: string,
    scope: { rootPostId: string; sentReplyId?: never } | { sentReplyId: string; rootPostId?: never },
    body: { requestId: string; expectedResolutionRevision: number; confirmDuplicateRisk?: boolean; confirmedIntegrationId?: string; redditFlair?: RedditFlairReview; youtubeDraft?: YouTubeDraftRetry }, publishNow = false) {
    if (!body.requestId?.trim() || body.requestId.length > 128 || !Number.isSafeInteger(body.expectedResolutionRevision) || body.expectedResolutionRevision < 0)
      throw new BadRequestException('INVALID_SEND_RETRY_REQUEST');
    await this.enabled(org);
    return sendTransaction(this.db, async tx => {
      await this.assertMember(tx, org, user);
      const original = await this.execution(tx, org, executionId);
      const originalIntent = await tx.sendIntent.findUniqueOrThrow({ where: { id: original.sendIntentId } });
      const node = original.extensionNodeId ? await tx.extensionNode.findFirst({ where: { id: original.extensionNodeId, organizationId: org } }) : null;
      if ((originalIntent.policySnapshot as { policyOwnerUserId?: string } | null)?.policyOwnerUserId !== user && node?.registeredByUserId !== user)
        throw new ForbiddenException('SEND_POST_REVIEW_PERMISSION_REQUIRED');
      await this.projects.assertProjectAccess(org, original.projectId);
      if (original.platform === 'reddit' && (originalIntent.context as any)?.redditFlairSelectionExecutionId === executionId &&
          (!body.redditFlair || body.redditFlair.selectionConfirmed !== true)) reject('REDDIT_FLAIR_OPTIONS_CHANGED');
      const reply = scope.sentReplyId ? await tx.engageSentReply.findFirst({ where: {
        id: scope.sentReplyId, organizationId: org, projectId: original.projectId, postId: originalIntent.rootPostId,
      } }) : null;
      const rootPostId = reply?.postId ?? scope.rootPostId;
      if (!rootPostId) reject('SEND_REPLY_VERIFICATION_SCOPE_MISMATCH');
      if (reply) {
        const post = await tx.post.findFirst({ where: {
          id: rootPostId, organizationId: org, projectId: original.projectId, sendIntentId: originalIntent.id, deletedAt: null,
        } });
        if (!post || post.error?.startsWith('Manually marked failed: ') || original.action !== 'REPLY' || originalIntent.action !== 'REPLY')
          reject('SEND_REPLY_VERIFICATION_SCOPE_MISMATCH');
        if (post.state === 'PUBLISHED' || originalIntent.status === 'SUCCEEDED')
          return { status: 'published' as const, ...(post.releaseURL ? { url: post.releaseURL } : {}) };
      }
      const key = { organizationId: org, userId: user, operation: `owner-send-retry:${executionId}`, requestId: body.requestId };
      const requestHash = sendHash({ rootPostId, expectedResolutionRevision: body.expectedResolutionRevision,
        ...(publishNow ? { type: 'now' } : {}),
        ...(body.confirmedIntegrationId !== undefined ? { confirmedIntegrationId: body.confirmedIntegrationId, confirmDuplicateRisk: body.confirmDuplicateRisk === true } : {}),
        ...(body.redditFlair ? { redditFlair: body.redditFlair } : {}),
        ...(body.youtubeDraft ? { type: 'youtube-draft', youtubeDraft: body.youtubeDraft } : {}),
        ...(reply ? { sentReplyId: reply.id, confirmDuplicateRisk: body.confirmDuplicateRisk === true } : {}) });
      const prior = await tx.sendMutationReceipt.findUnique({ where: { organizationId_userId_operation_requestId: key } });
      if (prior) {
        if (prior.requestHash !== requestHash) reject('SEND_RETRY_REQUEST_CONFLICT');
        return prior.result as { sendIntentId: string; status: 'QUEUED' };
      }
      if (reply && (originalIntent.activeExecutionId !== executionId || original.leaseExpiresAt > new Date() ||
          original.status === 'RESERVED'))
        return { status: 'waiting' as const };
      await this.projects.assertProjectActive(org, original.projectId);
      let account = await tx.accountWriteState.findUniqueOrThrow({ where: { organizationId_canonicalAccountKey: {
        organizationId: org, canonicalAccountKey: original.canonicalAccountKey,
      } } });
      if (!account.rolloutReady) reject('ACCOUNT_COORDINATION_AUDIT_REQUIRED');
      const recoveringReply = reply && original.status === 'SENDING';
      if (recoveringReply && account.activeExecutionId !== executionId) return { status: 'waiting' as const };
      if (account.activeExecutionId === executionId && (recoveringReply || original.status === 'RECONCILING') && !body.redditFlair)
        account = await releaseExpiredAccountWriterIn(tx, account, new Date());
      if (recoveringReply && account.activeExecutionId === executionId) return { status: 'waiting' as const };
      const { execution, intent, posts, segments, segment, queuedRetry, reconfirm } =
        await this.sendReviewScope(tx, org, user, executionId, rootPostId, reply ? 'REPLY' : 'POST', !reply);
      if (execution.resolutionRevision !== body.expectedResolutionRevision) reject('SEND_RESOLUTION_REVISION_CONFLICT');
      if (await this.publicationReviewRequiredIn(tx, intent,
        readYouTubeDraftRetry(intent.context) ?? recordedYouTubeDraft(execution, segment)))
        reject('SEND_PUBLICATION_REVIEW_REQUIRED');
      const now = new Date();
      if (reply && (segment.submitBefore && segment.submitBefore > now ||
          (execution.lastProgressAt && execution.lastProgressAt.getTime() + SEND_RETRY_DELAY_MS > now.getTime()) ||
          account.activeExecutionId && account.activeExecutionId !== executionId))
        return { status: 'waiting' as const };
      if (reconfirm || body.confirmedIntegrationId !== undefined) {
        if (!reconfirm || body.confirmedIntegrationId !== execution.integrationId)
          reject('SEND_BINDING_RECONFIRMATION_REQUIRED');
        if (body.confirmDuplicateRisk !== true) reject('SEND_DUPLICATE_RISK_CONFIRMATION_REQUIRED');
      }
      const retryContext = { ...(intent.context as Prisma.JsonObject | null),
        ...(reconfirm ? { explicitAccountSelection: execution.integrationId } : {}) };
      const result = { sendIntentId: intent.id, status: 'QUEUED' as const,
        ...(reconfirm ? { confirmedIntegrationId: execution.integrationId } : {}) };
      if (queuedRetry) {
        // The original retry already accounted for the send. Preserve its date,
        // fence, quota, payload, and UNKNOWN evidence. Only confirm the same actor.
        if (account.activeExecutionId || publishNow || body.redditFlair || body.youtubeDraft)
          reject('SEND_POST_REVIEW_NOT_SETTLED');
        await this.assertControlledIn(tx, org);
        assertControlledNativeMediaPost(posts);
        const saved = await tx.sendIntent.updateMany({ where: {
          id: intent.id, organizationId: org, status: 'QUEUED', activeExecutionId: null,
          revision: intent.revision, fencingVersion: intent.fencingVersion, hasConfirmedSegments: false,
        }, data: { context: sendJson(retryContext), revision: { increment: 1 } } });
        if (saved.count !== 1) reject('SEND_INTENT_CHANGED');
        const confirmed = await tx.post.updateMany({ where: { organizationId: org, sendIntentId: intent.id,
          id: { in: posts.map(post => post.id) }, routeRevision: intent.routeRevision, contentRevision: intent.contentRevision,
          state: 'QUEUE', integrationId: execution.integrationId, deletedAt: null, releaseId: null, releaseURL: null, claimedAt: null },
          data: { accountResolution: 'RESOLVED' } });
        if (confirmed.count !== posts.length) reject('SEND_POST_REVIEW_NOT_SETTLED');
        await tx.sendMutationReceipt.create({ data: { ...key, requestHash, result } });
        return result;
      }
      await this.assertPostReviewStopped(tx, execution, intent, segments, now, true, body.redditFlair?.selectionRequired === true);
      const savedYouTubeDraft = readYouTubeDraftRetry(execution.context);
      const observedYouTubeDraft = recordedYouTubeDraft(execution, segment);
      const youtubeDraft = savedYouTubeDraft ?? observedYouTubeDraft;
      if (youtubeDraft && !body.youtubeDraft) reject('YOUTUBE_DRAFT_RETRY_REQUIRED');
      if (body.youtubeDraft && (!youtubeDraft || !isLongLocalVideoExecution(execution) ||
          body.youtubeDraft.executionId !== youtubeDraft.executionId || body.youtubeDraft.videoId !== youtubeDraft.videoId ||
          (observedYouTubeDraft && observedYouTubeDraft.videoId !== youtubeDraft.videoId)))
        reject('YOUTUBE_DRAFT_RETRY_SCOPE_CHANGED');
      if (savedYouTubeDraft)
        await this.assertYouTubeRetrySourceIn(tx, execution, segment, savedYouTubeDraft, now);
      let redditSettings: string | undefined;
      if (body.redditFlair) {
        const chosen = body.redditFlair;
        const root = posts[0];
        const subreddit = normalizeSubreddit(chosen.subreddit);
        let settings: any;
        try { settings = JSON.parse(root.settings ?? ''); } catch { reject('REDDIT_FLAIR_RECOVERY_CHANGED'); }
        const targets = settings?.subreddit;
        const target = Array.isArray(targets) ? (targets.length === 1 ? targets[0]?.value : undefined) : settings;
        const saved = { id: String(target?.flair?.id ?? ''), name: String(target?.flair?.name ?? ''), label: String(target?.flairLabel ?? '') };
        if (reply || execution.platform !== 'reddit' || posts.length !== 1 ||
            chosen.reviewedNotSent !== true || !subreddit || typeof target?.subreddit !== 'string' ||
            subreddit !== normalizeSubreddit(target.subreddit) ||
            (Object.values(saved).some(value => value.trim()) && !chosen.expectedFlair) || readRedditTargetPending(root.settings))
          reject('REDDIT_FLAIR_RECOVERY_CHANGED');
        const expected = chosen.expectedFlair;
        if (expected && (saved.id !== expected.id || saved.name !== expected.name || saved.label !== expected.label))
          reject('REDDIT_FLAIR_RECOVERY_CHANGED');
        if (chosen.selectionRequired) {
          if (!expected) reject('REDDIT_FLAIR_RECOVERY_CHANGED');
          await this.assertControlledIn(tx, org);
          await tx.sendIntent.update({ where: { id: intent.id }, data: {
            context: sendJson({ ...(intent.context as Record<string, unknown> | null), redditFlairSelectionExecutionId: executionId }),
            revision: { increment: 1 },
          } });
          return { flairSelectionRequired: true as const };
        }
        const tracked = await tx.engageTrackedAccount.findFirst({ where: { organizationId: org, platform: 'reddit', username: subreddit },
          select: { metadata: true }, orderBy: { updatedAt: 'desc' } });
        // An explicit selection on an unmonitored post is frozen on the original post.
        // The browser checks the exact template or the live optional rule before authorization.
        const confirmedWithoutCache = !tracked && !!expected && chosen.selectionConfirmed === true &&
          (chosen.flairLabel === null ? chosen.flairRequired === false && !chosen.flairId
            : !!chosen.flairLabel?.trim() && !!chosen.flairId);
        const capability = readRedditCapability(tracked?.metadata);
        const options = capability.flairs?.map(option => option.label);
        const matches = options?.filter(label => label === chosen.flairLabel) ?? [];
        if (!confirmedWithoutCache && (!options || !isRuleObservationFresh(capability.flairsObservedAt ?? undefined, now.getTime()) ||
            !isRuleObservationFresh(capability.flairRequiredObservedAt ?? undefined, now.getTime()) ||
            capability.flairRequired !== chosen.flairRequired ||
            (chosen.flairLabel === null ? chosen.flairRequired : chosen.flairId
              ? !capability.flairTemplates || capability.flairTemplates.filter(item => item.id === chosen.flairId && item.label === chosen.flairLabel).length !== 1
              : matches.length !== 1))) {
          if (!chosen.expectedFlair) reject('REDDIT_FLAIR_OPTIONS_CHANGED');
          await this.assertControlledIn(tx, org);
          await tx.sendIntent.update({ where: { id: intent.id }, data: {
            context: sendJson({ ...(intent.context as Record<string, unknown> | null), redditFlairSelectionExecutionId: executionId }),
            revision: { increment: 1 },
          } });
          return { flairSelectionRequired: true as const };
        }
        delete target.flairSelectionConfirmed;
        if (expected) {
          if (chosen.flairLabel !== null && (!chosen.flairId || !/^[a-z0-9-]{1,36}$/i.test(chosen.flairId)))
            reject('REDDIT_FLAIR_RECOVERY_CHANGED');
          delete target.flair;
          delete target.flairLabel;
          if (chosen.flairLabel !== null) {
            target.flair = { id: chosen.flairId, name: chosen.flairLabel };
            if (chosen.selectionConfirmed === true) target.flairSelectionConfirmed = true;
          }
        }
        if (target.flair && !String(target.flair.id ?? '').trim() && !String(target.flair.name ?? '').trim())
          delete target.flair;
        if (chosen.flairLabel !== null) target.flairLabel = chosen.flairLabel;
        else settings.redditLegacyFlairResolution = true;
        if (chosen.flairRequired) target.flairRequired = true;
        else {
          delete target.flairRequired;
          target.is_flair_required = false;
        }
        redditSettings = JSON.stringify(settings);
      }
      if (!reply && segment.status === 'UNKNOWN' && !body.redditFlair?.reviewedNotSent && body.confirmDuplicateRisk !== true)
        reject('SEND_DUPLICATE_RISK_CONFIRMATION_REQUIRED');
      if (reply && (segment.status === 'UNKNOWN' || segment.authorizedAt || segment.submitBefore || segment.permitHash ||
          this.xDraftRequiresReview(execution, segment)) && body.confirmDuplicateRisk !== true)
        return { status: 'review-required' as const, reason: 'The previous attempt may already have posted this reply. Retrying could create a duplicate.' };
      // Read-only retry decisions do not need to update the shared sending mode rows.
      await this.assertControlledIn(tx, org);
      if (execution.action === 'POST') assertControlledNativeMediaPost(posts);
      if (body.redditFlair && account.activeExecutionId === executionId && original.status === 'RECONCILING')
        account = await releaseExpiredAccountWriterIn(tx, account, now);
      const locked = await tx.accountWriteState.updateMany({ where: { id: account.id, revision: account.revision }, data: { revision: { increment: 1 } } });
      if (locked.count !== 1) reject('ACCOUNT_WRITE_STATE_CHANGED');
      await tx.sendExecution.update({ where: { id: executionId }, data: {
        status: 'RETRY_REQUESTED', resolutionRevision: { increment: 1 }, lastProgressAt: now,
      } });
      await tx.sendIntent.update({ where: { id: intent.id }, data: {
        status: 'QUEUED', activeExecutionId: null, fencingVersion: { increment: 1 }, revision: { increment: 1 },
        ...(redditSettings !== undefined ? { contentRevision: { increment: 1 } } : {}),
        context: youtubeDraft
          ? sendJson({ ...retryContext, ...(publishNow ? { manualPostNow: true } : {}), youtubeDraft })
          : body.redditFlair && (intent.context as any)?.redditFlairSelectionExecutionId === executionId
          ? sendJson(Object.fromEntries(Object.entries({ ...retryContext, ...(publishNow ? { manualPostNow: true } : {}) }).filter(([key]) => key !== 'redditFlairSelectionExecutionId')))
          : publishNow ? sendJson({ ...retryContext, manualPostNow: true })
          : reconfirm ? sendJson(retryContext) : this.manualReplyRetryContext(intent),
      } });
      await tx.accountWriteState.updateMany({ where: { id: account.id, activeExecutionId: executionId }, data: { activeExecutionId: null } });
      const queued = { state: 'QUEUE' as const, error: null as null, publishDate: now,
        ...(reconfirm ? { accountResolution: 'RESOLVED' } : {}),
        ...(redditSettings !== undefined ? { settings: redditSettings, contentRevision: { increment: 1 } } : {}) };
      if (publishNow) {
        for (const post of posts) await tx.post.updateMany({
          where: { organizationId: org, id: post.id, sendIntentId: intent.id },
          data: { ...queued, sendTarget: withPublishNowRequestedAt(post.sendTarget, post.parentPostId ? null : now) },
        });
      } else {
        await tx.post.updateMany({ where: { organizationId: org, sendIntentId: intent.id }, data: queued });
      }
      await tx.sendMutationReceipt.create({ data: { ...key, requestHash, result } });
      return result;
    }, { backoffOnConflict: true }).then(result => {
      if ('flairSelectionRequired' in result) reject('REDDIT_FLAIR_OPTIONS_CHANGED');
      return result;
    }).catch((error: unknown) => {
      if ((error as { code?: string })?.code === 'P2034')
        throw new ConflictException({
          code: 'SEND_RETRY_BUSY',
          message: 'Another send operation is updating the queue. Try Retry now again.',
        });
      throw error;
    });
  }

  /** An attended review records non-submission; retry remains a separate policy-checked action. */
  async reviewPostNotSent(org: string, user: string, executionId: string, rootPostId: string,
    body: { eventId: string; expectedResolutionRevision: number; reviewedNotSent: boolean; draftsClosed: boolean }) {
    if (body.reviewedNotSent !== true || body.draftsClosed !== true)
      reject('SEND_POST_ABSENCE_REVIEW_REQUIRED');
    if (!body.eventId?.trim() || body.eventId.length > 128) throw new BadRequestException('INVALID_SEND_OUTCOME');
    const outcome = await sendTransaction(this.db, async tx => {
      const { execution, intent, segments, segment } = await this.sendReviewScope(tx, org, user, executionId, rootPostId);
      if (execution.platform === 'reddit' && (intent.context as any)?.redditFlairSelectionExecutionId === executionId)
        reject('REDDIT_FLAIR_OPTIONS_CHANGED');
      if (segments.length !== 1) reject('SEND_POST_REVIEW_NOT_SETTLED');
      if (readYouTubeDraftRetry(execution.context) || recordedYouTubeDraft(execution, segment))
        reject('YOUTUBE_DRAFT_RETRY_REQUIRED');
      const event: SendOutcome = {
        eventId: `post-review:${user}:${sendHash(body.eventId)}`, status: 'definitely_not_submitted', stopped: true,
        evidence: `Post reviewer ${user} verified the target account has no published post and closed all original drafts.`,
      };
      const prior = await tx.sendOutcomeEvent.findUnique({ where: { executionId_segmentIndex_eventId: {
        executionId, segmentIndex: 0, eventId: event.eventId,
      } } });
      if (prior) {
        if (prior.requestHash !== sendHash(event)) reject('SEND_OUTCOME_EVENT_CONFLICT');
        // Replaying a review cannot revoke or reset a subsequent retry.
        if (execution.status !== 'FAILED_FINAL' || intent.status !== 'FAILED_FINAL' || intent.activeExecutionId || segment.status !== 'NOT_SUBMITTED')
          reject('SEND_POST_REVIEW_NOT_SETTLED');
        return { status: 'retryable' as const };
      }
      if (!Number.isSafeInteger(body.expectedResolutionRevision) || body.expectedResolutionRevision !== execution.resolutionRevision)
        reject('SEND_RESOLUTION_REVISION_CONFLICT');
      if (await this.publicationReviewRequiredIn(tx, intent)) reject('SEND_PUBLICATION_REVIEW_REQUIRED');
      const now = new Date();
      // Only the attended review can attest absence after the renewable lease ends.
      // Generic stop reports still need their own proof while the permit is live.
      await this.assertPostReviewStopped(tx, execution, intent, segments, now);
      const result = await this.outcomeIn(tx, execution, 0, event, now, { reviewedPostAbsence: true });
      if (result.conflict) reject('SEND_OUTCOME_CONFLICT_REQUIRES_RECONCILIATION');
      await tx.sendExecution.update({ where: { id: executionId }, data: { resolutionRevision: { increment: 1 } } });
      return { status: 'retryable' as const };
    });
    await this.notifySendOutcome(org, executionId);
    return outcome;
  }

  async reconciliationView(
    org: string,
    administrator: string,
    executionId: string
  ) {
    return sendTransaction(this.db, async (tx) => {
      const user = await tx.user.findUnique({ where: { id: administrator } });
      const member = await tx.userOrganization.findUnique({
        where: {
          userId_organizationId: { userId: administrator, organizationId: org },
        },
      });
      if (!user?.isSuperAdmin || !member || member.disabled)
        throw new ForbiddenException('SEND_RECONCILIATION_PERMISSION_REQUIRED');
      const execution = await this.execution(tx, org, executionId);
      const segments = await tx.sendSegment.findMany({
        where: { executionId, organizationId: org },
        orderBy: { segmentIndex: 'asc' },
        select: {
          segmentIndex: true,
          status: true,
          authorizedAt: true,
          submitBefore: true,
          confirmedAt: true,
          result: true,
        },
      });
      return {
        executionId,
        sendIntentId: execution.sendIntentId,
        status: execution.status,
        resolutionRevision: execution.resolutionRevision,
        integrationId: execution.integrationId,
        projectId: execution.projectId,
        platform: execution.platform,
        action: execution.action,
        targetAccount: execution.target,
        segments,
      };
    });
  }

  async reconcile(
    org: string,
    administrator: string,
    executionId: string,
    index: number,
    expectedRevision: number,
    outcome: SendOutcome & { verifiedAccountId?: string }
  ) {
    const result = await sendTransaction(this.db, async (tx) => {
      const user = await tx.user.findUnique({ where: { id: administrator } });
      const member = await tx.userOrganization.findUnique({
        where: {
          userId_organizationId: { userId: administrator, organizationId: org },
        },
      });
      if (!user?.isSuperAdmin || !member || member.disabled)
        throw new ForbiddenException('SEND_RECONCILIATION_PERMISSION_REQUIRED');
      const execution = await this.execution(tx, org, executionId);
      const event = {
        ...outcome,
        eventId: `admin:${administrator}:${sendHash(outcome.eventId)}`,
        evidence: `Administrator ${administrator}: ${outcome.evidence ?? ''}`,
      };
      const prior = await tx.sendOutcomeEvent.findUnique({
        where: {
          executionId_segmentIndex_eventId: {
            executionId,
            segmentIndex: index,
            eventId: event.eventId,
          },
        },
      });
      if (
        !prior &&
        (!Number.isSafeInteger(expectedRevision) ||
          expectedRevision !== execution.resolutionRevision)
      )
        reject('SEND_RESOLUTION_REVISION_CONFLICT');
      if (!outcome.evidence?.trim())
        throw new BadRequestException('SEND_RECONCILIATION_EVIDENCE_REQUIRED');
      const now = new Date();
      let verifiedXDraft = false;
      if (!prior) {
        const segment = await tx.sendSegment.findUnique({
          where: { executionId_segmentIndex: { executionId, segmentIndex: index } },
        });
        if (segment && this.xDraftRequiresReview(execution, segment) && outcome.status !== 'unknown') {
          const intent = await tx.sendIntent.findUniqueOrThrow({ where: { id: execution.sendIntentId } });
          if (execution.leaseExpiresAt > now || intent.activeExecutionId !== execution.id ||
              intent.fencingVersion !== execution.fencingVersion)
            reject('SEND_X_DRAFT_REVIEW_NOT_SETTLED');
          if (outcome.status === 'confirmed') {
            const target = execution.target as { id?: string; idNamespace?: string; handle?: string | null };
            const match = /^https:\/\/x\.com\/([a-z0-9_]{1,15})\/status\/([1-9][0-9]*)$/i.exec(outcome.url ?? '');
            const matchesAuthor = target.idNamespace === 'x.rest_id' &&
              typeof outcome.verifiedAccountId === 'string' && /^[1-9][0-9]{0,19}$/.test(outcome.verifiedAccountId) &&
              outcome.verifiedAccountId === target.id;
            if (!match || !matchesAuthor || match[2] !== outcome.platformId)
              throw new BadRequestException('INVALID_X_DRAFT_PUBLICATION_RECEIPT');
            verifiedXDraft = true;
          }
          // An exposed draft is uncertain, even when the browser never reported that state.
          if (segment.status === 'PENDING')
            await tx.sendSegment.update({ where: { id: segment.id }, data: { status: 'UNKNOWN' } });
        }
      }
      const recorded = await this.outcomeIn(
        tx,
        execution,
        index,
        event,
        now,
        { verifiedXDraft, administratorReview: true }
      );
      if (!prior)
        await tx.sendExecution.update({
          where: { id: execution.id },
          data: { resolutionRevision: { increment: 1 } },
        });
      return recorded;
    });
    if (result.conflict)
      reject('SEND_OUTCOME_CONFLICT_REQUIRES_RECONCILIATION');
    await this.notifySendOutcome(org, executionId);
    return result;
  }

  async retry(org: string, rootId: string, userId: string, now = new Date(), publishNow = false) {
    if (publishNow) now = new Date();
    await this.assertMember(this.db, org, userId);
    await this.enabled(org);
    const scope = await this.db.post.findFirst({ where: { id: rootId, organizationId: org, deletedAt: null } });
    if (!scope?.projectId) reject('SEND_RETRY_UNSAFE');
    await this.projects.assertProjectActive(org, scope.projectId!);
    return sendTransaction(this.db, async (tx) => {
      await this.assertControlledIn(tx, org);
      await this.assertMember(tx, org, userId);
      const post = await tx.post.findFirst({
        where: { organizationId: org, id: rootId, projectId: scope.projectId, parentPostId: null, deletedAt: null },
      });
      const intent =
        post?.sendIntentId &&
        (await tx.sendIntent.findFirst({ where: { id: post.sendIntentId, organizationId: org, projectId: post.projectId!, rootPostId: post.id } }));
      if (
        !intent ||
        intent.status !== 'FAILED_FINAL' ||
        intent.activeExecutionId ||
        intent.hasConfirmedSegments
      )
        reject('SEND_RETRY_UNSAFE');
      if (intent.action === 'POST' && intent.platform === 'reddit' && typeof (intent.context as any)?.redditFlairSelectionExecutionId === 'string')
        reject('REDDIT_FLAIR_OPTIONS_CHANGED');
      const executions = await tx.sendExecution.findMany({ where: { organizationId: org, sendIntentId: intent.id } });
      const segments = executions.length ? await tx.sendSegment.findMany({
        where: { organizationId: org, executionId: { in: executions.map(e => e.id) } },
      }) : [];
      if (hasPublicationEvidence(segments, readYouTubeDraftRetry(intent.context))) reject('SEND_PUBLICATION_REVIEW_REQUIRED');
      if (!sendBusinessSummary(post!, intent, executions, segments, null, true).allowedActions.retry.allowed)
        reject('SEND_RETRY_UNSAFE');
      const posts = await tx.post.findMany({ where: { organizationId: org, sendIntentId: intent.id } });
      if (intent.action === 'POST')
        assertControlledNativeMediaPost([post!, ...posts.filter(item => item.id !== rootId && !item.deletedAt)]);
      await tx.sendIntent.update({
        where: { id: intent.id },
        data: { status: 'QUEUED', revision: { increment: 1 }, context: publishNow && intent.action === 'POST' ? sendJson({ ...(intent.context as Record<string, unknown> | null), manualPostNow: true }) : this.manualReplyRetryContext(intent) },
      });
      const publishDate = sendRetryFloor(segments, now);
      for (const item of posts) await tx.post.updateMany({
        where: { organizationId: org, id: item.id, sendIntentId: intent.id },
        data: { state: 'QUEUE', error: null, publishDate, ...(publishNow && intent.action === 'POST'
          ? { sendTarget: withPublishNowRequestedAt(item.sendTarget, item.parentPostId ? null : now) } : {}) },
      });
      return { sendIntentId: intent.id, status: 'QUEUED' };
    });
  }
}
