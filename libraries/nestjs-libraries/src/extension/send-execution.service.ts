import { controlledAccountSelectionBlockIn } from './send-binding.service';
import { readLocalVideoPostsIn, releaseUnreferencedLocalVideosIn } from './local-video-release';
import { claimControlledSend } from './send-claim';
import { hashSecret, sessionActorKey } from './extension-node.protocol';
import { type ClaimSendDto, StartSendDto, StopSendDto } from './send-execution.dto';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, SendExecution } from '@prisma/client';
import { PrismaService } from '../database/prisma/prisma.service';
import { ExtensionNodeService } from './extension-node.service';
import {
  SendCoordinatorService,
  SendOutcome,
} from './send-coordinator.service';
import {
  sendHash,
  sendLease,
  sendPreflightChallenge,
  sendJson,
  sendTransaction,
  SEND_PREPARATION_LIMIT_MS,
  LOCAL_VIDEO_OCCUPANCY_MS,
  canSettleTikTokPrePublishStop,
  isNativeLocalVideoExecution,
  isLongNativeMediaExecution,
  readYouTubeDraftRetry,
  pacedXThreadContinuation,
  untouchedXThreadSuffix,
  isNativeXThread,
  postSendHash,
  matchesSendActor,
} from './send-coordination.utils';

export interface NodeAuthentication {
  org: string;
  user: string;
  nodeId: string;
  token: string;
}
@Injectable()
export class SendExecutionService {
  constructor(
    private readonly db: PrismaService,
    private readonly nodes: ExtensionNodeService,
    private readonly sends: SendCoordinatorService
  ) {}

  async claim(
    auth: NodeAuthentication,
    body: ClaimSendDto
  ) {
    return claimControlledSend(this.db, this.nodes, this.sends, auth, body,
      (execution, nodeId) => this.claimResponse(execution, nodeId));
  }

  async releaseLocalVideos(auth: NodeAuthentication, assetIds: string[], selectedPosts?: ReadonlySet<string>) {
    return sendTransaction(this.db, async tx => {
      await this.sends.assertControlledIn(tx, auth.org);
      const node = await this.nodes.authenticateIn(tx, auth.org, auth.user, auth.nodeId, auth.token);
      return releaseUnreferencedLocalVideosIn(tx, auth.org, auth.user, node, assetIds, selectedPosts);
    });
  }

  async localVideoPosts(auth: NodeAuthentication, localAssetId: string) {
    return sendTransaction(this.db, async tx => {
      const node = await this.nodes.authenticateIn(tx, auth.org, auth.user, auth.nodeId, auth.token);
      return readLocalVideoPostsIn(tx, auth.org, node.nodeId, localAssetId);
    });
  }

  private claimResponse(execution: SendExecution, nodeId: string) {
    const youtubeDraft = readYouTubeDraftRetry(execution.context);
    return {
      executionId: execution.id,
      sendIntentId: execution.sendIntentId,
      leaseToken: sendLease(execution),
      leaseExpiresAt: execution.leaseExpiresAt,
      fencingVersion: execution.fencingVersion,
      routeRevision: execution.routeRevision,
      contentRevision: execution.contentRevision,
      nodeId,
      nodeCredentialVersion: execution.nodeCredentialVersion,
      sessionRevision: execution.sessionRevision,
      integrationId: execution.integrationId,
      platform: execution.platform,
      action: execution.action,
      targetAccount: execution.target,
      segments: execution.payload,
      ...(youtubeDraft ? { youtubeDraft } : {}),
    };
  }

  private async authenticate(
    tx: Prisma.TransactionClient,
    auth: NodeAuthentication,
    id: string,
    lease: string,
    allowHistorical = false
  ) {
    const node = await this.nodes.authenticateIn(
      tx,
      auth.org,
      auth.user,
      auth.nodeId,
      auth.token,
      allowHistorical
    );
    const execution = await this.sends.execution(tx, auth.org, id);
    if (
      execution.kind !== 'EXTENSION' ||
      execution.extensionNodeId !== node.id ||
      execution.nodeCredentialVersion !== node.credentialVersion ||
      !lease ||
      execution.leaseTokenHash !== hashSecret(lease)
    )
      throw new ConflictException('SEND_LEASE_AUTHENTICATION_FAILED');
    return { execution, node };
  }

  async threadResume(auth: NodeAuthentication, id: string, lease: string, expectedRevision?: number) {
    await this.sends.assertProjectSendActive(auth.org, id);
    return sendTransaction(this.db, async tx => {
      // Reopening creates new authority. It cannot run in an autonomous drain.
      if (expectedRevision !== undefined) await this.sends.assertControlledIn(tx, auth.org);
      else if (!await this.sends.isControlled(auth.org, tx))
        throw new ConflictException('SEND_MODE_CONTROLLED_REQUIRED');
      // The active original node and its execution lease bind recovery to the original sender.
      const { execution, node } = await this.authenticate(tx, auth, id, lease);
      const now = new Date();
      if (execution.status !== 'RECONCILING' || execution.lastProgressAt > now ||
          execution.leaseExpiresAt > execution.lastProgressAt ||
          execution.createdAt.getTime() + SEND_PREPARATION_LIMIT_MS > execution.lastProgressAt.getTime())
        throw new ConflictException('SEND_X_THREAD_RESUME_UNAVAILABLE');
      if (expectedRevision !== undefined && expectedRevision !== execution.resolutionRevision)
        throw new ConflictException('SEND_RESOLUTION_REVISION_CONFLICT');

      const [intent, account, segments] = await Promise.all([
        tx.sendIntent.findUniqueOrThrow({ where: { id: execution.sendIntentId } }),
        tx.accountWriteState.findUnique({ where: { organizationId_canonicalAccountKey: {
          organizationId: auth.org, canonicalAccountKey: execution.canonicalAccountKey,
        } } }),
        tx.sendSegment.findMany({ where: { executionId: id, organizationId: auth.org }, orderBy: { segmentIndex: 'asc' } }),
      ]);
      const index = untouchedXThreadSuffix(execution, segments);
      if (index === undefined || intent.organizationId !== auth.org || intent.projectId !== execution.projectId ||
          intent.platform !== 'x' || intent.action !== 'POST' || intent.status !== 'RECONCILING' ||
          intent.activeExecutionId !== id || !intent.hasConfirmedSegments ||
          intent.fencingVersion !== execution.fencingVersion || intent.routeRevision !== execution.routeRevision ||
          intent.contentRevision !== execution.contentRevision || intent.integrationId !== execution.integrationId ||
          intent.canonicalAccountKey !== execution.canonicalAccountKey ||
          !account?.rolloutReady || !account.nextWriteNotBefore || account.activeExecutionId ||
          segments.some((segment, i) => segment.segmentIndex !== i ||
            (i < index ? !segment.confirmedAt : !!segment.confirmedAt)))
        throw new ConflictException('SEND_X_THREAD_RESUME_UNAVAILABLE');

      await this.sends.assertXThreadResumeAccountIn(tx, execution, intent);
      const caps = (node.capabilities as { x?: { strictAccountVerification?: boolean; post?: boolean } } | null)?.x;
      const target = execution.target as { id: string; idNamespace: string };
      const session = await tx.extensionNodeSession.findUnique({ where: { extensionNodeId_platform: {
        extensionNodeId: node.id, platform: 'x', actorKey: sessionActorKey(),
      } } });
      const identity = session?.accountIdentity as { id: string; namespace: string } | null;
      if (!caps?.strictAccountVerification || caps.post !== true || !session ||
          session.verificationStatus !== 'VERIFIED' || session.integrationId !== execution.integrationId ||
          !identity || !matchesSendActor(target, { id: identity.id, idNamespace: identity.namespace }))
        throw new ConflictException('FRESH_SEND_PREFLIGHT_REQUIRED');

      const historicalEvidence = await tx.sendOutcomeEvent.findFirst({ where: {
        organizationId: auth.org,
        OR: [
          { executionId: id, segmentIndex: { gte: index } },
          { execution: { canonicalAccountKey: execution.canonicalAccountKey },
            createdAt: { gte: segments[0].confirmedAt! }, result: { path: ['conflict'], equals: true } },
        ],
      }, select: { id: true } });
      const historicalQuota = await tx.sendQuotaReservation.findFirst({ where: {
        organizationId: auth.org, executionId: id, segmentIndex: { gte: index },
      }, select: { id: true } });
      if (historicalEvidence || historicalQuota)
        throw new ConflictException('SEND_X_THREAD_RESUME_UNAVAILABLE');

      const confirmedPlatformIds = segments.slice(0, index).map(segment => (segment.result as { platformId: string }).platformId);
      const posts = await tx.post.findMany({ where: {
        id: { in: segments.map(segment => segment.postId) }, organizationId: auth.org,
        projectId: execution.projectId, sendIntentId: intent.id, deletedAt: null, removedAt: null,
      } });
      if (intent.rootPostId !== segments[0].postId || posts.length !== segments.length ||
          segments.some((segment, i) => {
            const post = posts.find(candidate => candidate.id === segment.postId);
            return !post || (i < index
              ? post.state !== 'PUBLISHED' || post.releaseId !== confirmedPlatformIds[i]
              : post.state === 'PUBLISHED' || !!post.releaseId || !!post.releaseURL || postSendHash(post) !== segment.contentHash);
          }))
        throw new ConflictException('SEND_X_THREAD_RESUME_UNAVAILABLE');
      if (expectedRevision === undefined) return { confirmedPlatformIds, resolutionRevision: execution.resolutionRevision };

      // Clear stale challenges for the untouched suffix; the next start still requires live account proof.
      await tx.sendSegment.updateMany({ where: { executionId: id, organizationId: auth.org, segmentIndex: { gte: index }, status: 'PENDING' },
        data: { challengeHash: null, challengeIssuedAt: null, challengeExpiresAt: null,
          evidenceSessionRevision: null, evidenceObservedAt: null, probeId: null } });
      const acquired = await tx.accountWriteState.updateMany({
        where: { id: account.id, revision: account.revision, activeExecutionId: null, rolloutReady: true },
        data: { activeExecutionId: id, revision: { increment: 1 } },
      });
      if (acquired.count !== 1) throw new ConflictException('ACCOUNT_WRITE_BUSY');
      await tx.sendIntent.update({
        where: { id: intent.id }, data: { status: 'SENDING', revision: { increment: 1 } },
      });
      await tx.sendExecution.update({ where: { id }, data: {
        status: 'SENDING', leaseExpiresAt: new Date(now.getTime() + 120_000), lastProgressAt: now,
        resolutionRevision: { increment: 1 },
      } });
      await tx.sendMutationReceipt.create({ data: {
        organizationId: auth.org, userId: auth.user, operation: 'resume-x-thread',
        requestId: `${id}:${expectedRevision}`, requestHash: sendHash([id, expectedRevision]),
        result: sendJson({ executionId: id, nextSegmentIndex: index, status: 'SENDING', reviewedRemainingAbsent: true }),
      } });
      return { status: 'SENDING' as const };
    }, { backoffOnConflict: true });
  }

  async renew(auth: NodeAuthentication, id: string, lease: string) {
    await this.sends.enabled(auth.org);
    return sendTransaction(this.db, async (tx) => {
      await this.sends.assertControlledIn(tx, auth.org, { executionId: id });
      const { execution } = await this.authenticate(tx, auth, id, lease);
      const now = new Date();
      const intent = await tx.sendIntent.findUniqueOrThrow({
        where: { id: execution.sendIntentId },
      });
      const pending = await tx.sendSegment.findFirst({ where: { executionId: id, status: 'PENDING' }, orderBy: { segmentIndex: 'asc' } });
      const exposed = (pending?.result as { status?: string } | null)?.status === 'draft_exposed';
      const preparingExposure = execution.status === 'SENDING' && exposed;
      const account = await tx.accountWriteState.findUnique({ where: { organizationId_canonicalAccountKey: {
        organizationId: auth.org, canonicalAccountKey: execution.canonicalAccountKey,
      } } });
      if (isLongNativeMediaExecution(execution) && execution.status === 'SENDING') {
        const segment = await tx.sendSegment.findUnique({ where: { executionId_segmentIndex: {
          executionId: id, segmentIndex: 0,
        } } });
        if (execution.leaseExpiresAt <= now || !account?.rolloutReady || account.activeExecutionId !== id ||
            intent.activeExecutionId !== id || intent.status !== 'SENDING' ||
            intent.fencingVersion !== execution.fencingVersion ||
            intent.routeRevision !== execution.routeRevision || intent.contentRevision !== execution.contentRevision ||
            segment?.status !== 'AUTHORIZED' || !segment.permitHash || !segment.authorizedAt ||
            !segment.submitBefore || segment.submitBefore <= now)
          throw new ConflictException('SEND_LEASE_NOT_RENEWABLE');
        const until = new Date(Math.min(now.getTime() + LOCAL_VIDEO_OCCUPANCY_MS, segment.submitBefore.getTime()));
        await tx.sendExecution.update({ where: { id }, data: { leaseExpiresAt: until } });
        return { leaseExpiresAt: until.toISOString(), serverNow: now.toISOString() };
      }
      // A retained thread may renew between confirmed segments; an exposed draft
      // with an expired lease must instead remain available for attended review.
      const retainedThread = execution.status === 'SENDING' && execution.platform === 'x' && pending && !exposed &&
        pending.segmentIndex > 0 && account?.activeExecutionId === id &&
        !await tx.sendSegment.count({ where: { executionId: id, segmentIndex: { lt: pending.segmentIndex }, status: { not: 'CONFIRMED' } } }) &&
        !await tx.sendSegment.count({ where: { executionId: id, status: { in: ['AUTHORIZED', 'UNKNOWN'] } } });
      if (
        (execution.status !== 'RESERVED' && !preparingExposure && !retainedThread) ||
        (execution.leaseExpiresAt <= now && !retainedThread) ||
        intent.activeExecutionId !== id ||
        intent.fencingVersion !== execution.fencingVersion
      )
        throw new ConflictException('SEND_LEASE_NOT_RENEWABLE');
      const until = new Date(
        Math.min(
          now.getTime() + 120_000,
          execution.createdAt.getTime() + SEND_PREPARATION_LIMIT_MS
        )
      );
      if (until <= now)
        throw new ConflictException('SEND_PREPARATION_DEADLINE');
      await tx.sendExecution.update({
        where: { id },
        data: { leaseExpiresAt: until },
      });
      return {
        leaseExpiresAt: until.toISOString(),
        serverNow: now.toISOString(),
      };
    });
  }

  /** Persist the external draft boundary before the browser can expose a submit control. */
  async draftExposure(auth: NodeAuthentication, id: string, index: number, lease: string) {
    await this.sends.enabled(auth.org);
    await this.sends.assertProjectSendActive(auth.org, id);
    return sendTransaction(this.db, async tx => {
      await this.sends.assertControlledIn(tx, auth.org, { executionId: id });
      const { execution } = await this.authenticate(tx, auth, id, lease);
      if ((execution.context as { authorizationMode?: string } | null)?.authorizationMode === 'NATIVE_FLOW_V1') throw new ConflictException('SEND_NATIVE_AUTHORIZATION_REQUIRED');
      const now = new Date();
      const account = await tx.accountWriteState.findUniqueOrThrow({ where: {
        organizationId_canonicalAccountKey: { organizationId: auth.org, canonicalAccountKey: execution.canonicalAccountKey },
      } });
      const locked = await tx.accountWriteState.updateMany({ where: { id: account.id, revision: account.revision }, data: { revision: { increment: 1 } } });
      if (locked.count !== 1) throw new ConflictException('ACCOUNT_WRITE_STATE_CHANGED');
      const intent = await tx.sendIntent.findUniqueOrThrow({ where: { id: execution.sendIntentId } });
      const segment = await tx.sendSegment.findUniqueOrThrow({ where: { executionId_segmentIndex: { executionId: id, segmentIndex: index } } });
      if (execution.platform !== 'x' || !['POST', 'REPLY'].includes(execution.action) ||
          !['RESERVED', 'SENDING'].includes(execution.status) || execution.leaseExpiresAt <= now ||
          intent.activeExecutionId !== id || intent.fencingVersion !== execution.fencingVersion ||
          !['RESERVED', 'SENDING'].includes(intent.status) || segment.status !== 'PENDING' ||
          segment.authorizedAt || segment.permitHash || segment.submitBefore ||
          !account.rolloutReady ||
          (account.activeExecutionId && account.activeExecutionId !== id))
        throw new ConflictException('SEND_DRAFT_EXPOSURE_UNSAFE');
      if (await tx.sendSegment.count({ where: { executionId: id, segmentIndex: { lt: index }, status: { not: 'CONFIRMED' } } }))
        throw new ConflictException('PREVIOUS_SEGMENT_NOT_CONFIRMED');
      if (index === 0) {
        const root = await tx.post.findUniqueOrThrow({ where: { id: intent.rootPostId } });
        const block = await controlledAccountSelectionBlockIn(tx, intent, root);
        if (block) throw new ConflictException(block);
      }
      const timing = await this.sends.preparationTimingIn(tx, intent, account, index, now);
      if (timing.notBefore && timing.notBefore > now)
        throw new ConflictException('ACCOUNT_SEND_INTERVAL_REQUIRED');
      await tx.sendSegment.update({ where: { id: segment.id }, data: { result: { status: 'draft_exposed' } } });
      await tx.sendExecution.update({ where: { id }, data: { status: 'SENDING', lastProgressAt: now, gapMs: Math.max(execution.gapMs ?? 0, timing.gapMs) } });
      await tx.sendIntent.update({ where: { id: intent.id }, data: { status: 'SENDING', revision: { increment: 1 } } });
      await tx.accountWriteState.update({ where: { id: account.id }, data: { activeExecutionId: id } });
      return { exposed: true as const, serverNow: now.toISOString() };
    });
  }

  async preflight(
    auth: NodeAuthentication,
    id: string,
    index: number,
    lease: string
  ) {
    await this.sends.enabled(auth.org);
    return sendTransaction(this.db, async (tx) => {
      await this.sends.assertControlledIn(tx, auth.org, { executionId: id });
      const { execution } = await this.authenticate(tx, auth, id, lease);
      const segment = await tx.sendSegment.findUnique({
        where: {
          executionId_segmentIndex: { executionId: id, segmentIndex: index },
        },
      });
      if (!segment || segment.status !== 'PENDING')
        throw new ConflictException('SEGMENT_NOT_PENDING');
      if (
        (execution.status === 'RESERVED' || (segment.result as { status?: string } | null)?.status === 'draft_exposed') &&
        execution.leaseExpiresAt <= new Date()
      )
        throw new ConflictException('SEND_LEASE_EXPIRED');
      const intent = await tx.sendIntent.findUniqueOrThrow({
        where: { id: execution.sendIntentId },
      });
      if (
        intent.activeExecutionId !== id ||
        intent.fencingVersion !== execution.fencingVersion ||
        !['RESERVED', 'SENDING'].includes(execution.status)
      )
        throw new ConflictException('STALE_SEND_EXECUTION');
      const now = new Date();
      if (segment.challengeIssuedAt && segment.challengeExpiresAt && segment.challengeExpiresAt > now) {
        const challenge = sendPreflightChallenge(execution, index, segment.challengeIssuedAt);
        if (segment.challengeHash !== sendHash(challenge))
          throw new ConflictException('PREFLIGHT_CHALLENGE_RECOVERY_REQUIRED');
        return { challenge, expiresAt: segment.challengeExpiresAt.toISOString(), serverNow: now.toISOString() };
      }
      const challenge = sendPreflightChallenge(execution, index, now);
      await tx.sendSegment.update({
        where: { id: segment.id },
        data: {
          challengeHash: sendHash(challenge),
          challengeIssuedAt: now,
          challengeExpiresAt: new Date(now.getTime() + 30_000),
          evidenceSessionRevision: null,
          evidenceObservedAt: null,
          probeId: null,
        },
      });
      return {
        challenge,
        expiresAt: new Date(now.getTime() + 30_000).toISOString(),
        serverNow: now.toISOString(),
      };
    }, { backoffOnConflict: true });
  }

  async start(
    auth: NodeAuthentication,
    id: string,
    index: number,
    lease: string,
    body: StartSendDto = {}
  ) {
    if (body.authorizationMode !== undefined && body.authorizationMode !== 'NATIVE_FLOW_V1')
      throw new BadRequestException('INVALID_SEND_AUTHORIZATION_MODE');
    await this.sends.enabled(auth.org);
    await this.sends.assertProjectSendActive(auth.org, id);
    return sendTransaction(this.db, async (tx) => {
      await this.sends.assertControlledIn(tx, auth.org, { executionId: id });
      const { execution, node } = await this.authenticate(tx, auth, id, lease);
      if ((execution.context as { authorizationMode?: string } | null)?.authorizationMode === 'NATIVE_FLOW_V1' && body.authorizationMode !== 'NATIVE_FLOW_V1') throw new ConflictException('SEND_AUTHORIZATION_MODE_REQUIRED');
      const segment = await tx.sendSegment.findUniqueOrThrow({
        where: {
          executionId_segmentIndex: { executionId: id, segmentIndex: index },
        },
      });
      if (segment.status !== 'PENDING')
        return { granted: false, status: segment.status };
      const now = new Date();
      const session = await tx.extensionNodeSession.findUnique({
        where: {
          extensionNodeId_platform: {
            extensionNodeId: node.id,
            platform: execution.platform,
            actorKey: sessionActorKey({ id: (execution.target as any)?.id, namespace: (execution.target as any)?.idNamespace }),
          },
        },
      });
      const caps = (node.capabilities as any)?.[execution.platform];
      if (
        !caps?.strictAccountVerification ||
        caps[execution.action === 'POST' ? 'post' : 'reply'] !== true ||
        !session ||
        session.verificationStatus !== 'VERIFIED' ||
        session.integrationId !== execution.integrationId ||
        !segment.challengeExpiresAt ||
        segment.challengeExpiresAt <= now ||
        !segment.probeId ||
        segment.probeId !== session.probeId ||
        segment.evidenceSessionRevision !== session.sessionRevision ||
        !segment.evidenceObservedAt ||
        now.getTime() - segment.evidenceObservedAt.getTime() > 30_000
      )
        throw new ConflictException('FRESH_SEND_PREFLIGHT_REQUIRED');
      const identity = session.accountIdentity as {
        id?: string;
        namespace?: string;
      };
      return this.sends.authorizeIn(
        tx,
        execution,
        index,
        { id: identity.id!, idNamespace: identity.namespace! },
        now,
        body.authorizationMode,
        body.localVideoDraftResume === true,
        body.xLocalVideoRenewal === true
      );
    });
  }

  async outcome(
    auth: NodeAuthentication,
    id: string,
    index: number,
    lease: string,
    body: SendOutcome
  ) {
    if (body.status === 'definitely_not_submitted')
      throw new BadRequestException('STRUCTURED_STOP_CONFIRMATION_REQUIRED');
    const result = await sendTransaction(this.db, async (tx) => {
      const { execution } = await this.authenticate(tx, auth, id, lease, true);
      return this.sends.outcomeIn(tx, execution, index, body, new Date());
    });
    if (result.conflict)
      throw new ConflictException(
        'SEND_OUTCOME_CONFLICT_REQUIRES_RECONCILIATION'
      );
    // After commit: the send is already a fact, and the notification is a side
    // channel that must not be able to undo it.
    await this.sends.notifySendOutcome(auth.org, id);
    return result;
  }

  async stop(
    auth: NodeAuthentication,
    id: string,
    index: number,
    lease: string,
    body: StopSendDto
  ) {
    const result = await sendTransaction(this.db, async (tx) => {
      const { execution, node } = await this.authenticate(tx, auth, id, lease, true);
      const { youtubeStop, tiktokStop, douyinStop } = body;
      const stopCount = Number(!!youtubeStop) + Number(!!tiktokStop) + Number(!!douyinStop);
      if (stopCount > 1 ||
          !!youtubeStop !== (body.failureCode === 'YOUTUBE_PRE_SAVE_STOPPED') ||
          !!tiktokStop !== (body.failureCode === 'TIKTOK_PRE_PUBLISH_STOPPED') ||
          !!douyinStop !== (body.failureCode === 'DOUYIN_PRE_PUBLISH_STOPPED'))
        throw new ConflictException('STOP_CONFIRMATION_REQUIRED');
      const outcome = {
        status: 'definitely_not_submitted' as const,
        eventId: body.eventId,
        stopped: true,
        evidence: JSON.stringify(body),
        ...(body.failureCode ? { failureCode: body.failureCode } : {}),
        ...(youtubeStop?.kind === 'verified_draft' ? { url: `https://www.youtube.com/watch?v=${youtubeStop.videoId}` } : {}),
      };
      const prior = await tx.sendOutcomeEvent.findUnique({
        where: {
          executionId_segmentIndex_eventId: {
            executionId: id,
            segmentIndex: index,
            eventId: body.eventId,
          },
        },
      });
      if (prior)
        return this.sends.outcomeIn(tx, execution, index, outcome, new Date());
      const segment = await tx.sendSegment.findUniqueOrThrow({
        where: {
          executionId_segmentIndex: { executionId: id, segmentIndex: index },
        },
      });
      const nativePrePublishStop = tiktokStop ?? douyinStop;
      const videoStop = youtubeStop ?? (nativePrePublishStop && { ...nativePrePublishStop, kind: 'publish_not_dispatched' as const });
      const expectedStopPlatform = youtubeStop ? 'youtube' : tiktokStop ? 'tiktok' : 'douyin';
      if (videoStop && (node.status !== 'ACTIVE' || execution.platform !== expectedStopPlatform ||
          !isLongNativeMediaExecution(execution) || index !== 0 || videoStop.fencingVersion !== execution.fencingVersion ||
          body.lastPhase !== (segment.permitHash ? 'CANCELLED_BEFORE_SUBMIT' : 'PREPARED')))
        throw new ConflictException('STOP_CONFIRMATION_REQUIRED');
      if (youtubeStop && (youtubeStop.kind === 'verified_draft' ? !/^[A-Za-z0-9_-]{11}$/.test(youtubeStop.videoId ?? '')
            : youtubeStop.kind !== 'upload_not_dispatched' || youtubeStop.videoId !== undefined))
        throw new ConflictException('STOP_CONFIRMATION_REQUIRED');
      if (nativePrePublishStop && !canSettleTikTokPrePublishStop(segment))
        throw new ConflictException('STOP_CONFIRMATION_REQUIRED');
      if (body.failureCode && !videoStop) {
        const redditFlairStop = body.failureCode === 'CONTROLLED_REDDIT_FLAIR_SELECTION_REQUIRED' &&
          execution.kind === 'EXTENSION' && execution.platform === 'reddit' && execution.action === 'POST' &&
          index === 0 && Array.isArray(execution.payload) && execution.payload.length === 1;
        const localVideoStop = body.failureCode === 'LOCAL_MEDIA_MISSING' && index === 0 && isNativeLocalVideoExecution(execution);
        if ((!redditFlairStop && !localVideoStop) || body.lastPhase !== 'PREPARED' || segment.permitHash ||
            (redditFlairStop && (segment.authorizedAt || segment.submitBefore)))
          throw new ConflictException('STOP_CONFIRMATION_REQUIRED');
      }
      if (!segment.permitHash && (segment.result as { status?: string } | null)?.status === 'draft_exposed')
        throw new ConflictException('EXPOSED_DRAFT_REQUIRES_REVIEW');
      const at = new Date(body.executorStoppedAt);
      const now = new Date();
      const permitted = segment.permitHash
        ? !!segment.authorizedAt &&
          at >= segment.authorizedAt &&
          !!segment.submitBefore &&
          (segment.submitBefore <= now || !!videoStop) &&
          body.permitHash === segment.permitHash
        : segment.status === 'PENDING' &&
          body.permitHash === '' &&
          at >= execution.createdAt;
      if (
        !/^[a-f0-9]{64}$/.test(body.journalDigest ?? '') ||
        body.noPendingSubmit !== true ||
        !['PREPARED', 'CANCELLED_BEFORE_SUBMIT'].includes(body.lastPhase) ||
        !Number.isFinite(at.getTime()) ||
        at > now ||
        !permitted
      )
        throw new ConflictException('STOP_CONFIRMATION_REQUIRED');
      return this.sends.outcomeIn(tx, execution, index, outcome, now, {
        stoppedAt: at,
        ...(videoStop ? { videoStop: { ...videoStop, stoppedAt: at } } : {}),
      });
    });
    // The original attempt's stop is durable even when another attempt is queued.
    await this.sends.notifySendOutcome(auth.org, id);
    return result;
  }

  async status(auth: NodeAuthentication, id: string, lease: string) {
    return sendTransaction(this.db, async (tx) => {
      const { execution } = await this.authenticate(tx, auth, id, lease, true);
      const segments = await tx.sendSegment.findMany({
        where: { executionId: id, organizationId: auth.org },
        orderBy: { segmentIndex: 'asc' },
        select: {
          segmentIndex: true,
          status: true,
          authorizedAt: true,
          submitBefore: true,
          result: true,
          permitHash: true,
        },
      });
      const account = await tx.accountWriteState.findUnique({
        where: {
          organizationId_canonicalAccountKey: {
            organizationId: auth.org,
            canonicalAccountKey: execution.canonicalAccountKey,
          },
        },
      });
      let reply: { sentReplyId: string; opportunityId: string; targetUrl: string; createdAt: Date } | undefined;
      if (execution.action === 'REPLY') {
        const intent = await tx.sendIntent.findFirst({ where: {
          id: execution.sendIntentId, organizationId: auth.org, projectId: execution.projectId, action: 'REPLY',
        }, select: { id: true, rootPostId: true } });
        const root = intent ? await tx.post.findFirst({ where: {
          id: intent.rootPostId, organizationId: auth.org, projectId: execution.projectId, sendIntentId: intent.id,
        }, select: { id: true, source: true } }) : null;
        if (!intent || !root) throw new ConflictException('SEND_REPLY_SCOPE_MISMATCH');
        const saved = await tx.engageSentReply.findFirst({ where: {
          postId: root.id, organizationId: auth.org, projectId: execution.projectId,
        }, select: { id: true, opportunityId: true, createdAt: true } });
        if (root.source === 'engage' && !saved) throw new ConflictException('SEND_REPLY_SCOPE_MISMATCH');
        if (saved) {
          const opportunity = await tx.engageOpportunity.findUnique({ where: { id: saved.opportunityId },
            select: { externalPostUrl: true } });
          if (!opportunity?.externalPostUrl) throw new ConflictException('SEND_REPLY_SCOPE_MISMATCH');
          reply = { sentReplyId: saved.id, opportunityId: saved.opportunityId,
            targetUrl: opportunity.externalPostUrl, createdAt: saved.createdAt };
        }
      }
      const serverNow = new Date();
      const continuation = await pacedXThreadContinuation(tx, execution, segments, account, serverNow);
      const resumedXThread = execution.status === 'SENDING' && execution.resolutionRevision > 0 &&
        isNativeXThread(execution) && await tx.sendMutationReceipt.findFirst({ where: {
          organizationId: auth.org, userId: auth.user, operation: 'resume-x-thread', requestId: { startsWith: `${id}:` },
        }, select: { id: true } });
      return {
        ...(resumedXThread ? { resumedXThread: true as const } : {}),
        executionId: id,
        status: execution.status,
        segments: segments.map(({ permitHash, ...segment }) => segment),
        ...(reply ? { reply } : {}),
        leaseExpiresAt: execution.leaseExpiresAt,
        nextWriteNotBefore: continuation?.notBefore ?? account?.nextWriteNotBefore ?? null,
        serverNow: serverNow.toISOString(),
      };
    });
  }
}
