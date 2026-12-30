import { createHash, createHmac } from 'node:crypto';
import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { AccountWriteState, Prisma, SendExecution, SendSegment } from '@prisma/client';
import { resolvePacingRangeMs, resolvePacingWindow } from '@gitroom/helpers/extension/platform-pacing';
import { sanitizePlatformPacing, writeWindowPreparation } from '../engage/platform-pacing-policy';

import { SEND_MODE_ORGANIZATION_PREFIX } from './send-policy.constants';

export { SEND_MODE_ORGANIZATION_PREFIX } from './send-policy.constants';
export const organizationSendModeKey = (organizationId: string) =>
  `${SEND_MODE_ORGANIZATION_PREFIX}${organizationId}`;

export function sendHash(value: unknown): string {
  const normalize = (v: any): any =>
    v instanceof Date
      ? v.toISOString()
      : Array.isArray(v)
      ? v.map(normalize)
      : v && typeof v === 'object'
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .filter((k) => v[k] !== undefined)
            .map((k) => [k, normalize(v[k])])
        )
      : v;
  return createHash('sha256')
    .update(JSON.stringify(normalize(value)))
    .digest('hex');
}
export const sendJson = (value: unknown): Prisma.InputJsonValue =>
  JSON.parse(JSON.stringify(value));
export function sendLease(execution: {
  id: string;
  executorKey: string;
  fencingVersion: number;
  nodeCredentialVersion?: number | null;
}): string {
  const key = process.env.SEND_EXECUTION_CREDENTIAL_KEY;
  if (!key || key.length < 32)
    throw new ServiceUnavailableException(
      'SEND_EXECUTION_CREDENTIAL_KEY_REQUIRED'
    );
  return createHmac('sha256', key)
    .update(
      JSON.stringify([
        execution.id,
        execution.executorKey,
        execution.fencingVersion,
        execution.nodeCredentialVersion,
      ])
    )
    .digest('base64url');
}
export function normalizedActor(namespace: string, id: string): string {
  const value = id.trim();
  return namespace === 'reddit.user_id'
    ? value.replace(/^t2_/i, '').toLowerCase()
    : value;
}

export function sendPreflightChallenge(
  execution: Parameters<typeof sendLease>[0] & { routeRevision: number; contentRevision: number },
  index: number,
  issuedAt: Date
) {
  return createHmac('sha256', sendLease(execution))
    .update(JSON.stringify(['preflight-v1', index, execution.routeRevision,
      execution.contentRevision, issuedAt.toISOString()]))
    .digest('base64url');
}
export function canonicalSendAccount(
  org: string,
  provider: string,
  namespace: string,
  id: string
) {
  return sendHash([
    'actor-v1',
    org,
    provider,
    namespace,
    normalizedActor(namespace, id),
  ]);
}
export function matchesSendActor(
  target: { id: string; idNamespace: string },
  observed: { id: string; idNamespace: string }
) {
  return (
    !!observed &&
    !!observed.id &&
    target.idNamespace === observed.idNamespace &&
    normalizedActor(target.idNamespace, target.id) ===
      normalizedActor(observed.idNamespace, observed.id)
  );
}
export function postSendHash(post: {
  content: string;
  settings?: string | null;
  image?: string | null;
  title?: string | null;
  parentPostId?: string | null;
}) {
  return sendHash({
    content: post.content,
    settings: post.settings,
    image: post.image,
    title: post.title,
    parentPostId: post.parentPostId,
  });
}
/** Lock a shared setting without creating a new row version for readers. */
export async function lockSendSettingIn(tx: Prisma.TransactionClient, key: string, write = false): Promise<boolean> {
  try {
    const rows = write
      ? await tx.$queryRaw<Array<{ key: string }>>`SELECT "key" FROM "Settings" WHERE "key" = ${key} FOR UPDATE`
      : await tx.$queryRaw<Array<{ key: string }>>`SELECT "key" FROM "Settings" WHERE "key" = ${key} FOR SHARE`;
    return rows.length > 0;
  } catch (error) {
    const raw = error as { code?: string; meta?: { code?: string } };
    if (raw.code === 'P2010' && ['40001', '40P01'].includes(raw.meta?.code ?? ''))
      throw Object.assign(new Error('SEND_CONFIGURATION_CHANGED'), { code: 'P2034', cause: error });
    throw error;
  }
}

export async function clearAccountSendBindings(
  tx: Prisma.TransactionClient,
  organizationId: string,
  integrationId: string
): Promise<void> {
  const where = { organizationId, integrationId };
  const data = { integrationId: null, revision: { increment: 1 } };
  await tx.projectSendBinding.updateMany({ where, data });
  await tx.organizationSendBinding.updateMany({ where, data });
}

export async function sendTransaction<T>(
  db: { $transaction: Function },
  work: (tx: Prisma.TransactionClient) => Promise<T>,
  { backoffOnConflict = false } = {}
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await db.$transaction(work, {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      });
    } catch (error) {
      const code = (error as { code?: string })?.code;
      if (attempt >= 3 || (code !== 'P2002' && code !== 'P2034')) throw error;
      if (backoffOnConflict && code === 'P2034') {
        const delay = 25 * 2 ** attempt + Math.floor(Math.random() * 25);
        await new Promise<void>(resolve => setTimeout(resolve, delay));
      }
    }
  }
}


export const SEND_PREPARATION_LIMIT_MS = 30 * 60_000;
export const LOCAL_VIDEO_OCCUPANCY_MS = 120_000;
export const LOCAL_VIDEO_OPERATION_LIMIT_MS = 2 * 60 * 60_000;
export const LOCAL_VIDEO_DRAFT_RESUME_LIMIT_MS = 3 * 60_000;
export const SEND_RETRY_DELAY_MS = 3 * 60_000;

export interface LocalOpfsVideo {
  storageType: 'local_opfs';
  localAssetId: string;
  ownerNodeId: string;
  fileName: string;
  mimeType: string;
  fileSize: number;
  coverUrl?: string;
}

function storedPostMedia(image: string | null | undefined) {
  try {
    const media = JSON.parse(image ?? '[]');
    return Array.isArray(media) ? media : [];
  } catch {
    return [];
  }
}

export function hasLocalOpfsMedia(image: string | null | undefined): boolean {
  return storedPostMedia(image).some(item => item?.storageType === 'local_opfs');
}

export function localOpfsVideo(image: string | null | undefined): LocalOpfsVideo | undefined {
  const media = storedPostMedia(image);
  const item = media.length === 1 ? media[0] : undefined;
  if (item?.storageType !== 'local_opfs' ||
      typeof item.localAssetId !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(item.localAssetId) ||
      typeof item.ownerNodeId !== 'string' || !item.ownerNodeId.trim() || item.ownerNodeId.length > 128 ||
      typeof item.fileName !== 'string' || !item.fileName.trim() || item.fileName.length > 255 ||
      typeof item.mimeType !== 'string' || item.mimeType.length > 128 ||
      !Number.isSafeInteger(item.fileSize) || item.fileSize <= 0) return;
  return item as LocalOpfsVideo;
}

export function isXiaohongshuArticle(settings?: string | null): boolean {
  try { return JSON.parse(settings ?? '{}')?.article === true; }
  catch { return false; }
}

export function assertXiaohongshuPost(title: unknown, image: string | null, draft = false, article = false, text = '') {
  if (title != null && (typeof title !== 'string' || title.trim().length > 20))
    throw new BadRequestException('XIAOHONGSHU_TITLE_INVALID');
  const media = storedPostMedia(image);
  if (text.length > (article ? 10000 : 1000)) throw new BadRequestException('XIAOHONGSHU_BODY_TOO_LONG');
  if (article) {
    if (media.length || (image != null && !/^\s*\[\s*\]\s*$/.test(image)))
      throw new BadRequestException('XIAOHONGSHU_ARTICLE_MEDIA_UNSUPPORTED');
    if (!draft && (typeof title !== 'string' || !title.trim() || !text.trim()))
      throw new BadRequestException('XIAOHONGSHU_ARTICLE_CONTENT_REQUIRED');
    return;
  }
  if (draft && !media.length) return;
  const video = localOpfsVideo(image);
  if (video ? !video.mimeType.startsWith('video/') || video.fileSize > 20 * 1024 ** 3
      : !hasTikTokPhotoMedia(image) || media.length > 18 || media.some(item => item.fileSize > 32 * 1024 ** 2))
    throw new BadRequestException('XIAOHONGSHU_POST_MEDIA_REQUIRED');
}

export function assertDouyinTitle(title: unknown, photo: boolean) {
  if (title != null && (typeof title !== 'string' || title.trim().length > (photo ? 20 : 30)))
    throw new BadRequestException('DOUYIN_TITLE_INVALID');
}

export function hasTikTokPhotoMedia(image: string | null | undefined): boolean {
  const media = storedPostMedia(image);
  return media.length >= 1 && media.length <= 35 && media.every(item => {
    const path = item?.path ?? item?.url;
    return item && item.storageType !== 'local_opfs' && typeof path === 'string' && !!path.trim() &&
      (typeof item.mimeType === 'string' ? /^image\/(?:jpeg|jpg|png|webp)$/i.test(item.mimeType)
        : /\.(?:jpe?g|png|webp)(?:[?#]|$)/i.test(path)) &&
      (item.fileSize == null || (Number.isSafeInteger(item.fileSize) && item.fileSize > 0 && item.fileSize <= 50 * 1024 * 1024));
  });
}

export function isLongLocalVideoExecution(execution: SendExecution): boolean {
  // Existing X pages can submit until their fixed permit expires. Only opted-in pages enforce a short lease.
  return (execution.platform !== 'x' || (execution.context as Prisma.JsonObject | null)?.xLocalVideoRenewal === true)
    && isNativeLocalVideoExecution(execution);
}

export function isNativeLocalVideoExecution(execution: SendExecution): boolean {
  if (execution.kind !== 'EXTENSION' || !['youtube', 'tiktok', 'douyin', 'xiaohongshu', 'x'].includes(execution.platform) || execution.action !== 'POST' ||
      (execution.context as { authorizationMode?: string } | null)?.authorizationMode !== 'NATIVE_FLOW_V1' ||
      !Array.isArray(execution.payload) || execution.payload.length !== 1) return false;
  const { image } = execution.payload[0] as { image?: string };
  return !!localOpfsVideo(image);
}

export function isLongNativeMediaExecution(execution: SendExecution): boolean {
  if (isLongLocalVideoExecution(execution)) return true;
  return execution.kind === 'EXTENSION' && (execution.platform === 'tiktok' || execution.platform === 'douyin' || execution.platform === 'xiaohongshu') && execution.action === 'POST' &&
    (execution.context as { authorizationMode?: string } | null)?.authorizationMode === 'NATIVE_FLOW_V1' &&
    Array.isArray(execution.payload) && execution.payload.length === 1 &&
    (hasTikTokPhotoMedia((execution.payload[0] as { image?: string }).image) ||
      (execution.platform === 'xiaohongshu' && isXiaohongshuArticle((execution.payload[0] as { settings?: string }).settings)));
}

export type YouTubeDraftRetry = { executionId: string; videoId: string };
export type YouTubeStopProof = { kind: 'verified_draft' | 'upload_not_dispatched'; fencingVersion: number; videoId?: string };
export type LocalVideoStopProof = YouTubeStopProof | { kind: 'publish_not_dispatched'; fencingVersion: number };

export function isYouTubePreSaveStopped(segment: Pick<SendSegment, 'status' | 'result'>) {
  const result = segment.result as { status?: string; failureCode?: string; stopped?: boolean } | null;
  return segment.status === 'NOT_SUBMITTED' && result?.status === 'definitely_not_submitted' &&
    result.failureCode === 'YOUTUBE_PRE_SAVE_STOPPED' && result.stopped === true;
}

export function readYouTubeDraftRetry(context: unknown): YouTubeDraftRetry | undefined {
  const draft = (context as { youtubeDraft?: Partial<YouTubeDraftRetry> } | null)?.youtubeDraft;
  if (typeof draft?.executionId === 'string' && draft.executionId.length &&
      typeof draft.videoId === 'string' && /^[A-Za-z0-9_-]{11}$/.test(draft.videoId))
    return { executionId: draft.executionId, videoId: draft.videoId };
}

export function recordedYouTubeDraft(execution: SendExecution, segment: Pick<SendSegment, 'status' | 'result' | 'authorizedAt' | 'permitHash' | 'submitBefore'>): YouTubeDraftRetry | undefined {
  const stopped = isYouTubePreSaveStopped(segment);
  if (execution.platform !== 'youtube' || !isLongLocalVideoExecution(execution) || (!stopped && (segment.status !== 'UNKNOWN' ||
      !segment.authorizedAt || !segment.permitHash || !segment.submitBefore))) return;
  const result = segment.result as { status?: string; url?: string } | null;
  const match = (stopped || result?.status === 'unknown') && /^https:\/\/www\.youtube\.com\/watch\?v=([A-Za-z0-9_-]{11})$/.exec(result?.url ?? '');
  if (match) return { executionId: execution.id, videoId: match[1] };
}

/** An observed resource needs verification before another write of the same content. */
export function hasPublicationEvidence(
  segments: ReadonlyArray<{ status: SendSegment['status']; result: unknown }>,
  youtubeDraft?: YouTubeDraftRetry
): boolean {
  return segments.some(segment => {
    if (segment.status !== 'UNKNOWN') return false;
    const result = segment.result as { status?: string; url?: string; platformId?: string; evidence?: string } | null;
    if (result?.status !== 'unknown') return false;
    if (typeof result.evidence === 'string' && (result.evidence.endsWith('code: TIKTOK_POST_ROW_UNVERIFIED.') || result.evidence.endsWith('code: DOUYIN_RECEIPT_AMBIGUOUS.'))) return true;
    const url = typeof result.url === 'string' ? result.url.trim() : '';
    const platformId = typeof result.platformId === 'string' ? result.platformId.trim() : '';
    // The existing YouTube protocol may resume this exact draft after validating its source.
    if (youtubeDraft && url === `https://www.youtube.com/watch?v=${youtubeDraft.videoId}` &&
        (!platformId || platformId === youtubeDraft.videoId)) return false;
    return !!(url || platformId);
  });
}

const MISSING_RESULT_AFTER_EXPIRY = 'The browser lease and submit permit expired before a result was reported. Phase: AUTHORIZED; code: SEND_RESULT_MISSING_AFTER_EXPIRY.';

function readMissingResultAfterExpiry(segment: Pick<SendSegment, 'status' | 'result'>) {
  const result = segment.result as { status?: string; evidence?: string; eventId?: string; expiryCooldown?: {
    prior: string | null; imposed: string; revision: number;
  } } | null;
  // Browser outcomes always carry an event ID. Accept only the expiry worker's placeholder.
  if (segment.status === 'UNKNOWN' && result?.status === 'unknown' &&
      result.evidence === MISSING_RESULT_AFTER_EXPIRY && result.eventId === undefined) return result;
}

export function canSettleTikTokPrePublishStop(segment: Pick<SendSegment, 'permitHash' | 'status' | 'result'>): boolean {
  return !!segment.permitHash && (segment.status === 'AUTHORIZED' || !!readMissingResultAfterExpiry(segment));
}

/** Restore the deadline that was replaced by this segment's lease recovery, while it still owns the change. */
export function cooldownBeforeLocalVideoExpiry(
  segment: Pick<SendSegment, 'status' | 'result'>, account: AccountWriteState
): Date | null | undefined {
  const cooldown = readMissingResultAfterExpiry(segment)?.expiryCooldown;
  if (!cooldown || account.activeExecutionId || account.revision !== cooldown.revision ||
      account.nextWriteNotBefore?.getTime() !== Date.parse(cooldown.imposed)) return undefined;
  if (cooldown.prior === null) return null;
  const prior = Date.parse(cooldown.prior);
  return Number.isFinite(prior) ? new Date(prior) : undefined;
}

export function sendRetryFloor(segments: Pick<SendSegment, 'status' | 'result'>[], requested: Date): Date {
  return segments.reduce((floor, segment) => {
    const result = segment.result as { status?: string; failureCode?: string; stopped?: boolean; retryNotBefore?: string } | null;
    if (segment.status !== 'NOT_SUBMITTED' || result?.status !== 'definitely_not_submitted' || result.stopped !== true) return floor;
    const deadline = Date.parse(result.retryNotBefore ?? '');
    return deadline > floor.getTime() ? new Date(deadline) : floor;
  }, requested);
}

function localVideoOccupancySegments(segments: SendSegment[], now: Date, execution: SendExecution): SendSegment[] {
  if (execution.leaseExpiresAt > now) return [];
  return segments.filter(segment =>
    ['AUTHORIZED', 'UNKNOWN'].includes(segment.status) && segment.authorizedAt && segment.permitHash && segment.submitBefore
  );
}
// X must round-trip the grant and load its composer before it can consume the permit.
export const X_THREAD_MIN_PERMIT_MS = 30_000;

export function isNativeXThread(execution: SendExecution): boolean {
  return execution.kind === 'EXTENSION' && execution.platform === 'x' && execution.action === 'POST' &&
    (execution.context as { authorizationMode?: string } | null)?.authorizationMode === 'NATIVE_FLOW_V1' &&
    Array.isArray(execution.payload) && execution.payload.length > 1;
}

type ThreadSegment = Pick<SendSegment, 'segmentIndex' | 'status' | 'authorizedAt' | 'submitBefore' | 'permitHash' | 'result'>;

/** An untouched suffix follows a contiguous prefix of native X confirmations. */
export function untouchedXThreadSuffix(execution: SendExecution, segments: ThreadSegment[]): number | undefined {
  if (!isNativeXThread(execution) || !Array.isArray(execution.payload) ||
      segments.length !== execution.payload.length) return;
  const index = segments.filter(segment => segment.status === 'CONFIRMED').length;
  if (index === 0 || index === segments.length || !segments.every(segment => segment.segmentIndex < index
    ? segment.status === 'CONFIRMED' && /^[1-9][0-9]*$/.test((segment.result as { platformId?: string } | null)?.platformId ?? '')
    : segment.status === 'PENDING' && !segment.authorizedAt && !segment.submitBefore && !segment.permitHash && segment.result == null)) return;
  return index;
}

/** Only an untouched suffix may wait beyond the original preparation deadline. */
export async function pacedXThreadContinuation(
  tx: Prisma.TransactionClient, execution: SendExecution,
  segments: ThreadSegment[],
  account: AccountWriteState | null, now: Date
) {
  if (execution.status !== 'SENDING' || account?.activeExecutionId !== execution.id ||
      !account.rolloutReady || !account.nextWriteNotBefore) return;
  const index = untouchedXThreadSuffix(execution, segments);
  if (index === undefined) return;

  const settings = await tx.settings.findUnique({ where: { key: 'platform_pacing' }, select: { value: true } });
  const pacing = sanitizePlatformPacing(settings?.value);
  // Later segments use the platform write floor. The confirmed Post's gap is already in the stored clock.
  const gapMs = Math.ceil(resolvePacingRangeMs(pacing, execution.platform, 'write')[0]);
  const accountFloor = accountWriteNotBefore(account, gapMs) ?? account.nextWriteNotBefore;
  // Reopening records a fresh preparation start without rewriting the account cooldown.
  const floor = new Date(Math.max(accountFloor.getTime(), execution.lastProgressAt?.getTime() ?? 0));
  const window = resolvePacingWindow(pacing, execution.platform);
  const timing = window ? writeWindowPreparation(window, floor, SEND_PREPARATION_LIMIT_MS, now, X_THREAD_MIN_PERMIT_MS)
    : { notBefore: floor, deadline: floor.getTime() + SEND_PREPARATION_LIMIT_MS, windowEnd: undefined };
  return { index, ...timing, reason: timing.notBefore > floor ? 'PLATFORM_WRITE_WINDOW_CLOSED' : 'ACCOUNT_WRITE_INTERVAL' };
}

function expiredUnexposedPartialThread(
  execution: SendExecution, segments: SendSegment[], now: Date,
  deadline = execution.createdAt.getTime() + SEND_PREPARATION_LIMIT_MS
): boolean {
  return execution.kind === 'EXTENSION' && execution.leaseExpiresAt <= now && deadline <= now.getTime() &&
    segments.some(segment => segment.status === 'CONFIRMED') &&
    segments.some(segment => segment.status === 'PENDING') &&
    segments.every(segment => segment.status === 'CONFIRMED' || (segment.status === 'PENDING' &&
      !segment.authorizedAt && !segment.submitBefore && !segment.permitHash &&
      (segment.result as { status?: string } | null)?.status !== 'draft_exposed'));
}

/** Expiring app authority releases the account, never the uncertain content. */
function expiredXDraftBoundary(execution: SendExecution, segments: SendSegment[], now: Date): Date | null {
  if (execution.kind !== 'EXTENSION' || execution.platform !== 'x' || execution.leaseExpiresAt > now ||
      execution.createdAt.getTime() + SEND_PREPARATION_LIMIT_MS > now.getTime()) return null;
  const unpermitted = (segment: SendSegment) => !segment.authorizedAt && !segment.submitBefore && !segment.permitHash;
  if (!segments.some(segment => unpermitted(segment) && (segment.status === 'UNKNOWN' ||
      segment.status === 'PENDING' && (segment.result as { status?: string } | null)?.status === 'draft_exposed'))) return null;
  if (!segments.every(segment => segment.status === 'CONFIRMED' || segment.status === 'NOT_SUBMITTED' ||
      unpermitted(segment) && ['PENDING', 'UNKNOWN'].includes(segment.status) ||
      ['AUTHORIZED', 'UNKNOWN'].includes(segment.status) && segment.submitBefore &&
        Number.isFinite(segment.submitBefore.getTime()) && segment.submitBefore <= now)) return null;
  return new Date(Math.max(execution.leaseExpiresAt.getTime(), execution.createdAt.getTime() + SEND_PREPARATION_LIMIT_MS,
    ...segments.filter(segment => segment.submitBefore && Number.isFinite(segment.submitBefore.getTime())).map(segment => segment.submitBefore!.getTime())));
}

export function confirmationCooldown(account: AccountWriteState, now: Date, gapMs: number): Date {
  return new Date(Math.max(account.nextWriteNotBefore?.getTime() ?? 0, now.getTime() + gapMs));
}

function expiredPermitSegments(segments: SendSegment[], now: Date): SendSegment[] {
  if (segments.some(segment => segment.status === 'PENDING' &&
      (segment.result as { status?: string } | null)?.status === 'draft_exposed')) return [];
  const permits = segments.filter(segment => ['AUTHORIZED', 'UNKNOWN'].includes(segment.status));
  return permits.every(segment => segment.submitBefore && segment.submitBefore <= now) ? permits : [];
}

/** Reconciliation fences further starts, but may still hold a permit or an exposed draft. */
export async function uncertainWriterExpiredIn(
  tx: Prisma.TransactionClient, execution: SendExecution, now: Date
): Promise<boolean> {
  if (execution.status !== 'RECONCILING') return false;
  const segments = await tx.sendSegment.findMany({ where: {
    organizationId: execution.organizationId, executionId: execution.id,
  } });
  return !!expiredXDraftBoundary(execution, segments, now) || expiredUnexposedPartialThread(execution, segments, now) ||
    (isLongNativeMediaExecution(execution) ? localVideoOccupancySegments(segments, now, execution) : expiredPermitSegments(segments, now))
      .some(segment => segment.status === 'UNKNOWN');
}

/** Clear only an expired reconciliation mutex, preserving the original task and held quota. */
export async function releaseExpiredAccountWriterIn(
  tx: Prisma.TransactionClient, account: AccountWriteState, now: Date
): Promise<AccountWriteState> {
  if (!account.activeExecutionId || !account.rolloutReady) return account;
  const execution = await tx.sendExecution.findFirst({ where: {
    organizationId: account.organizationId, id: account.activeExecutionId,
    canonicalAccountKey: account.canonicalAccountKey,
  } });
  if (!execution) return account;

  const expiredSender = execution.kind === 'EXTENSION' && execution.status === 'SENDING' &&
    execution.leaseExpiresAt <= now;
  if (!expiredSender && execution.status !== 'RECONCILING') return account;

  const segments = await tx.sendSegment.findMany({
    where: { organizationId: account.organizationId, executionId: execution.id },
  });
  const draftBoundary = expiredXDraftBoundary(execution, segments, now);
  const localVideo = isLongNativeMediaExecution(execution);
  const permits = localVideo ? localVideoOccupancySegments(segments, now, execution) : draftBoundary
    ? segments.filter(segment => ['AUTHORIZED', 'UNKNOWN'].includes(segment.status) && segment.submitBefore)
    : expiredPermitSegments(segments, now);
  const continuation = expiredSender ? await pacedXThreadContinuation(tx, execution, segments, account, now) : undefined;
  const interruptedThread = expiredUnexposedPartialThread(execution, segments, now, continuation?.deadline);
  const unreportedPermitIds = expiredSender || draftBoundary
    ? permits.filter(segment => segment.status === 'AUTHORIZED').map(segment => segment.id) : [];
  if (expiredSender) {
    if (!interruptedThread && !draftBoundary && !unreportedPermitIds.length) return account;
    const intent = await tx.sendIntent.findFirst({
      where: { id: execution.sendIntentId, organizationId: account.organizationId,
        activeExecutionId: execution.id, fencingVersion: execution.fencingVersion, status: 'SENDING' },
      select: { id: true },
    });
    if (!intent) return account;
  } else if (!interruptedThread && !draftBoundary && !permits.some(segment => segment.status === 'UNKNOWN')) return account;
  if (draftBoundary && !expiredSender && !await tx.sendIntent.findFirst({ where: {
    id: execution.sendIntentId, organizationId: account.organizationId, activeExecutionId: execution.id,
    fencingVersion: execution.fencingVersion, status: 'RECONCILING',
  }, select: { id: true } })) return account;

  // Preserve confirmed cooldowns. Expiry is not a confirmed publication.
  const stoppedAt = draftBoundary ?? (expiredSender
    ? localVideo || !permits.length ? execution.leaseExpiresAt : new Date(Math.max(...permits.map(s => s.submitBefore!.getTime())))
    : execution.lastProgressAt);
  const nextWriteNotBefore = draftBoundary || permits.length
    ? confirmationCooldown(account, stoppedAt ?? now, SEND_RETRY_DELAY_MS)
    : account.nextWriteNotBefore;
  const changed = await tx.accountWriteState.updateMany({ where: {
    id: account.id, organizationId: account.organizationId,
    activeExecutionId: execution.id, revision: account.revision,
  }, data: { activeExecutionId: null, nextWriteNotBefore, revision: { increment: 1 } } });
  if (changed.count !== 1) throw Object.assign(new Error('ACCOUNT_WRITE_STATE_CHANGED'), { code: 'P2034' });
  if (draftBoundary) {
    const exposed = segments.filter(segment => segment.status === 'PENDING' &&
      (segment.result as { status?: string } | null)?.status === 'draft_exposed').map(segment => segment.id);
    if (exposed.length) await tx.sendSegment.updateMany({
      where: { id: { in: exposed }, executionId: execution.id, status: 'PENDING' },
      data: { status: 'UNKNOWN', result: sendJson({ status: 'unknown',
        evidence: 'The X draft exceeded the browser lease and preparation deadline. Account occupancy expired; publication remains unconfirmed. Code: SEND_X_DRAFT_PREPARATION_EXPIRED.',
      }) },
    });
  }
  if (unreportedPermitIds.length) {
    const expiryCooldown = localVideo && nextWriteNotBefore &&
        nextWriteNotBefore.getTime() > (account.nextWriteNotBefore?.getTime() ?? -Infinity)
      ? { prior: account.nextWriteNotBefore?.toISOString() ?? null,
          imposed: nextWriteNotBefore.toISOString(), revision: account.revision + 1 }
      : undefined;
    await tx.sendSegment.updateMany({
      where: { id: { in: unreportedPermitIds }, executionId: execution.id, status: 'AUTHORIZED' },
      data: { status: 'UNKNOWN', result: sendJson({
        status: 'unknown',
        evidence: MISSING_RESULT_AFTER_EXPIRY,
        ...(expiryCooldown ? { expiryCooldown } : {}),
      }) },
    });
  }
  if (expiredSender) {
    await tx.sendExecution.update({
      where: { id: execution.id }, data: { status: 'RECONCILING', lastProgressAt: stoppedAt ?? now },
    });
    await tx.sendIntent.update({
      where: { id: execution.sendIntentId }, data: { status: 'RECONCILING', revision: { increment: 1 } },
    });
  }
  console.log('[sending-writer] released expired reconciliation occupancy', {
    organizationId: account.organizationId, executionId: execution.id, accountId: account.id,
  });
  return { ...account, activeExecutionId: null, nextWriteNotBefore, revision: account.revision + 1 };
}

/** Both the persisted prior-write clock and the current operation floor must elapse. */
export function accountWriteNotBefore(
  account: { nextWriteNotBefore?: Date | null; lastConfirmedAt?: Date | null },
  gapMs: number
): Date | null {
  const next = Math.max(
    account.nextWriteNotBefore?.getTime() ?? 0,
    account.lastConfirmedAt ? account.lastConfirmedAt.getTime() + gapMs : 0
  );
  return next > 0 ? new Date(next) : null;
}
