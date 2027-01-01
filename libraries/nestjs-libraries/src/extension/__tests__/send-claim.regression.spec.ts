import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { postSendHash, SEND_PREPARATION_LIMIT_MS, releaseExpiredAccountWriterIn, uncertainWriterExpiredIn } from '../send-coordination.utils';
import { withPublishNowRequestedAt } from '../send-dispatch';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ForbiddenException } from '@nestjs/common';
import { setupSend, sendNow } from './support/send-fixture';
import { SendExecutionService } from '../send-execution.service';
import { controlledReplySettings, CONTROLLED_REPLY_PLATFORMS } from '../controlled-platforms';
import { confirmSendPreflight } from '../send-preflight';

const auth = { org: 'org', user: 'user', nodeId: 'node', token: 'token' };
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(sendNow);
  vi.stubEnv('ACCOUNT_BOUND_SENDING_ENABLED', 'true');
  vi.stubEnv('SEND_EXECUTION_CREDENTIAL_KEY', 'review-key-at-least-thirty-two-characters');
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

function fixture(quotaLimit?: number) {
  const f = setupSend();
  if (quotaLimit !== undefined) {
    const resolvePlan = f.quotas.resolve.getMockImplementation()!;
    f.quotas.resolve.mockImplementation(async (...args) => {
      const plan = await resolvePlan(...args);
      return { ...plan, budgets: plan.budgets.map(b => ({ ...b, limit: quotaLimit })) };
    });
  }
  f.db.seed('extensionNode', {
    id: 'node', nodeId: 'node', organizationId: 'org', credentialVersion: 1,
    capabilities: { x: { post: true, reply: true, strictAccountVerification: true } },
  });
  f.db.seed('extensionNodeSession', {
    extensionNodeId: 'node', organizationId: 'org', platform: 'x',
    integrationId: 'account', verificationStatus: 'VERIFIED',
    verificationExpiresAt: new Date(sendNow.getTime() + 300_000), sessionRevision: 1,
    probeId: 'old', accountIdentity: { id: '123', namespace: 'x.rest_id' },
  });
  const nodes = { authenticateIn: vi.fn(async (_tx, org, user, nodeId) => {
    if (org !== 'org' || user !== 'user') throw new ForbiddenException('NODE_AUTHENTICATION_REQUIRED');
    return f.db.rows('extensionNode').find((n) => n.nodeId === nodeId);
  }) };
  const executions = new SendExecutionService(f.db as any, nodes as any, f.service);
  let sequence = 0;
  const claim = (requestId = `poll-${++sequence}`, rootPostId?: string) =>
    executions.claim(auth, { requestId, action: 'POST', ...(rootPostId ? { rootPostId } : {}) });
  const proof = async (item: any, index = 0) => {
    const challenge = await executions.preflight(auth, item.executionId, index, item.leaseToken);
    const session = f.db.rows('extensionNodeSession')[0];
    const previous = session.probeId;
    session.probeId = `probe-${++sequence}`;
    await f.db.$transaction((tx: any) => confirmSendPreflight(tx, f.db.rows('extensionNode')[0], {
      platform: 'x', id: '123', identityNamespace: 'x.rest_id', loggedIn: true,
      evidenceKind: 'LIVE_COOKIE_ID', probeId: session.probeId,
      identityObservedAt: new Date().toISOString(), preflightChallenge: challenge.challenge,
    }, session, previous, new Date()));
    return challenge;
  };
  return { ...f, executions, claim, proof };
}

it.each(['account', 'relation', 'owner', 'session-actor'])('does not reserve after claim authorization is lost: %s', async (kind) => {
  const f = fixture(); await f.create();
  if (kind === 'account') f.db.rows('integration')[0].disabled = true;
  if (kind === 'relation') f.db.rows('integrationProject')[0].disabled = true;
  if (kind === 'owner') f.db.rows('userOrganization')[0].disabled = true;
  if (kind === 'session-actor') f.db.rows('extensionNodeSession')[0].accountIdentity.id = '999';
  expect((await f.claim()).items).toEqual([]);
  expect(f.db.rows('sendExecution')).toHaveLength(0);
  expect(f.db.rows('sendQuotaReservation')).toHaveLength(0);
});

it('does not reserve a task whose persisted project fails authorization', async () => {
  const f = fixture(); await f.create();
  f.projects.assertProjectActive.mockRejectedValue(new ForbiddenException('PROJECT_INACTIVE'));
  expect((await f.claim()).items).toEqual([]);
  expect(f.db.rows('sendExecution')).toHaveLength(0);
});

it('fails closed for new claims and permits while policy cannot be verified, allowing outcome settlement', async () => {
  const f = fixture(); await f.create();
  const item = (await f.claim()).items[0]; await f.proof(item);
  f.policies.getSystem.mockRejectedValue(new Error('SEND_POLICY_INVALID'));
  await expect(f.claim()).rejects.toThrow('SEND_POLICY_INVALID');
  await expect(f.executions.start(auth, item.executionId, 0, item.leaseToken)).rejects.toThrow('SEND_POLICY_INVALID');
  expect(f.db.rows('sendQuotaReservation')).toHaveLength(0);
  f.policies.getSystem.mockResolvedValue({ mode: 'REQUIRED', revision: 0, lastRequiredRevision: 0 });
  await f.executions.start(auth, item.executionId, 0, item.leaseToken);
  f.policies.getSystem.mockRejectedValue(new Error('SEND_POLICY_INVALID'));
  await f.executions.outcome(auth, item.executionId, 0, item.leaseToken, { status: 'unknown', eventId: 'unknown' });
  expect(f.db.rows('sendQuotaReservation')[0].state).toBe('HELD');
});

it('replays a live preflight challenge without clearing its verified evidence', async () => {
  const f = fixture(); await f.create();
  const item = (await f.claim()).items[0];
  const first = await f.proof(item);
  const again = await f.executions.preflight(auth, item.executionId, 0, item.leaseToken);
  expect(again.challenge).toBe(first.challenge);
  expect(f.db.rows('sendSegment')[0].evidenceSessionRevision).toBe(1);
  const permits = await Promise.all([
    f.executions.start(auth, item.executionId, 0, item.leaseToken),
    f.executions.start(auth, item.executionId, 0, item.leaseToken),
  ]);
  expect(permits.filter((p) => p.granted)).toHaveLength(1);
  expect(f.db.rows('sendQuotaReservation')).toHaveLength(1);
});

it('rotates only expired challenges and never reauthorizes a spent segment', async () => {
  const f = fixture(); await f.create();
  const item = (await f.claim()).items[0];
  const first = await f.proof(item);
  vi.setSystemTime(new Date(sendNow.getTime() + 31_000));
  const next = await f.executions.preflight(auth, item.executionId, 0, item.leaseToken);
  expect(next.challenge).not.toBe(first.challenge);
  expect(f.db.rows('sendSegment')[0].evidenceSessionRevision).toBeNull();
  await f.proof(item);
  await f.executions.start(auth, item.executionId, 0, item.leaseToken);
  await expect(f.executions.preflight(auth, item.executionId, 0, item.leaseToken)).rejects.toThrow('SEGMENT_NOT_PENDING');
});

it('parks an unclaimed Reddit Plan post and reserves an independent X post', async () => {
  const f = fixture();
  await f.create('reddit-root', 'EXTENSION');
  await f.create('x-root', 'EXTENSION');
  const post = f.db.rows('post').find(row => row.id === 'reddit-root');
  Object.assign(post, { providerIdentifier: 'reddit', operationPlanId: 'plan', integrationId: 'reddit-account',
    settings: JSON.stringify({ subreddit: [{ value: { subreddit: 'test', title: 'Title', type: 'self' } }] }) });
  const intent = f.db.rows('sendIntent').find(row => row.rootPostId === post.id);
  Object.assign(intent, { platform: 'reddit', integrationId: 'reddit-account', canonicalAccountKey: 'reddit-key',
    context: { ...intent.context, explicitAccountSelection: 'reddit-account' }, target: { id: 't2_abc', idNamespace: 'reddit.user_id' } });
  f.db.seed('integration', { id: 'reddit-account', organizationId: 'org', providerIdentifier: 'reddit',
    internalId: 't2_abc', identityNamespace: 'reddit.user_id', disabled: false, deletedAt: null });
  f.db.seed('integrationProject', { id: 'reddit-rel', organizationId: 'org', projectId: 'project',
    integrationId: 'reddit-account', disabled: false });
  f.db.seed('accountWriteState', { id: 'reddit-key', organizationId: 'org', integrationId: 'reddit-account',
    canonicalAccountKey: 'reddit-key', rolloutReady: true, revision: 0, activeExecutionId: null });
  f.db.rows('extensionNode')[0].capabilities.reddit = { post: true, reply: true, strictAccountVerification: true };
  f.db.seed('extensionNodeSession', { extensionNodeId: 'node', organizationId: 'org', platform: 'reddit',
    integrationId: 'reddit-account', verificationStatus: 'VERIFIED',
    verificationExpiresAt: new Date(sendNow.getTime() + 300_000), sessionRevision: 1,
    accountIdentity: { id: 't2_abc', namespace: 'reddit.user_id' } });
  const result = await f.claim();
  expect(result.items[0]?.segments[0].id).toBe('x-root');
  expect(JSON.parse(post.settings).redditTargetPending).toMatchObject({ reason: 'flair-pending', candidate: 'test' });
  expect(f.db.rows('sendExecution').filter(row => row.sendIntentId === intent.id)).toHaveLength(0);
});

it('filters unsupported CURRENT_SESSION platforms before the candidate limit', async () => {
  const f = fixture();
  for (let i = 0; i < 26; i++) await f.create(`root-${String(i).padStart(3, '0')}`);
  for (const post of f.db.rows('post').slice(0, 25)) {
    Object.assign(post, { providerIdentifier: 'medium', integrationId: null,
      accountSelectionMode: 'CURRENT_SESSION', accountResolution: 'AWAITING_CURRENT_ACTOR' });
    Object.assign(f.db.rows('sendIntent').find((r) => r.id === post.sendIntentId), {
      platform: 'medium', integrationId: null, canonicalAccountKey: null, target: null,
    });
  }
  expect((await f.claim()).items[0]?.segments[0].id).toBe('root-025');
});

it('continues after the scan budget, replays empty receipts without moving, and wraps to recovered tasks', async () => {
  const f = fixture();
  for (let i = 0; i < 102; i++) await f.create(`root-${String(i).padStart(3, '0')}`);
  for (const post of f.db.rows('post').slice(0, 101)) {
    post.projectId = 'blocked';
    f.db.rows('sendIntent').find((r) => r.id === post.sendIntentId).projectId = 'blocked';
  }
  f.projects.assertProjectActive.mockImplementation(async (_org, project) => {
    if (project === 'blocked') throw new ForbiddenException('PROJECT_INACTIVE');
  });
  expect((await f.claim('empty')).items).toEqual([]);
  const cursor = structuredClone(f.db.rows('sendClaimCursor'));
  expect((await f.claim('empty')).items).toEqual([]);
  expect(f.db.rows('sendClaimCursor')).toEqual(cursor);
  expect((await f.claim('next')).items[0]?.segments[0].id).toBe('root-101');
  f.db.rows('post')[0].projectId = 'project';
  f.db.rows('sendIntent')[0].projectId = 'project';
  expect((await f.claim('wrap')).items[0]?.segments[0].id).toBe('root-000');
});

it('keeps direct claims independent of the polling cursor and deduplicates simultaneous requests', async () => {
  const f = fixture(); await f.create('one'); await f.create('two');
  const results = await Promise.all([f.claim('same', 'two'), f.claim('same', 'two')]);
  expect(results[0].items[0].executionId).toBe(results[1].items[0].executionId);
  expect(f.db.rows('sendExecution')).toHaveLength(1);
  expect(f.db.rows('sendClaimCursor')).toHaveLength(0);
  expect((await f.claim('poll')).items[0]?.segments[0].id).toBe('one');
});

it('records an authenticated removal monotonically without altering committed quota or releasing UNKNOWN', async () => {
  const f = fixture(); await f.create();
  const item = (await f.claim()).items[0]; await f.proof(item);
  await f.executions.start(auth, item.executionId, 0, item.leaseToken);
  const confirmed = { status: 'confirmed' as const, eventId: 'sent', platformId: 'tweet', url: 'https://x.com/alice/status/123' };
  await f.executions.outcome(auth, item.executionId, 0, item.leaseToken, confirmed);
  const buckets = structuredClone(f.db.rows('sendQuotaBucket'));
  const removal = { ...confirmed, eventId: 'removed', removal: 'gone' as const,
    evidence: 'Verified original resource is gone', url: 'https://x.com/other/status/999' };
  await f.executions.outcome(auth, item.executionId, 0, item.leaseToken, removal);
  await f.executions.outcome(auth, item.executionId, 0, item.leaseToken, removal);
  expect(f.db.rows('sendQuotaBucket')).toEqual(buckets);
  expect(f.db.rows('post')[0]).toMatchObject({ state: 'PUBLISHED', releaseURL: confirmed.url, removedReason: 'gone' });
  expect(f.db.rows('sendIntent')[0].status).toBe('SUCCEEDED');
  await expect(f.executions.outcome(auth, item.executionId, 0, item.leaseToken, { ...removal, evidence: 'changed' }))
    .rejects.toThrow('SEND_OUTCOME_EVENT_CONFLICT');
  await expect(f.executions.outcome(auth, item.executionId, 0, item.leaseToken,
    { ...removal, eventId: 'wrong-resource', platformId: 'other' })).rejects.toThrow('CONFIRMED_REMOVAL_EVIDENCE_REQUIRED');
  await expect(f.executions.outcome({ ...auth, user: 'other' }, item.executionId, 0, item.leaseToken, removal))
    .rejects.toThrow('NODE_AUTHENTICATION_REQUIRED');
});

it('does not interpret removal evidence as confirmation or release for an UNKNOWN submission', async () => {
  const f = fixture(); await f.create();
  const item = (await f.claim()).items[0]; await f.proof(item);
  await f.executions.start(auth, item.executionId, 0, item.leaseToken);
  await f.executions.outcome(auth, item.executionId, 0, item.leaseToken, { status: 'unknown', eventId: 'lost' });
  await expect(f.executions.outcome(auth, item.executionId, 0, item.leaseToken, {
    status: 'confirmed', eventId: 'gone', platformId: 'tweet', removal: 'gone', evidence: 'Resource not found',
  })).rejects.toThrow('CONFIRMED_REMOVAL_EVIDENCE_REQUIRED');
  expect(f.db.rows('sendQuotaReservation')[0].state).toBe('HELD');
  expect(f.db.rows('accountWriteState')[0].activeExecutionId).toBe(item.executionId);
  expect((await f.claim()).items).toEqual([]);
});

it('skips malformed candidate media without retaining a partial execution or blocking later content', async () => {
  const f = fixture(); await f.create('bad'); await f.create('good');
  f.db.rows('post')[0].image = '[{}]';
  const item = (await f.claim()).items[0];
  expect(item.segments[0].id).toBe('good');
  expect(f.db.rows('sendExecution')).toHaveLength(1);
  expect(f.db.rows('sendIntent')[0]).toMatchObject({ status: 'QUEUED', activeExecutionId: null });
  expect(f.db.rows('sendQuotaReservation')).toHaveLength(0);
});

it('allows only one execution when two nodes race for the same content', async () => {
  const f = fixture(); await f.create('root');
  f.db.seed('extensionNode', { ...f.db.rows('extensionNode')[0], id: 'second-node', nodeId: 'second-node' });
  f.db.seed('extensionNodeSession', { ...f.db.rows('extensionNodeSession')[0], extensionNodeId: 'second-node' });
  const results = await Promise.all([
    f.claim('first'),
    f.executions.claim({ ...auth, nodeId: 'second-node' }, { requestId: 'second', action: 'POST' }),
  ]);
  expect(results.flatMap(result => result.items)).toHaveLength(1);
  expect(f.db.rows('sendExecution')).toHaveLength(1);
  expect(f.db.rows('sendQuotaReservation')).toHaveLength(0);
});

it('revisits recovered old tasks even while newly created work keeps extending the queue', async () => {
  const f = fixture(); await f.create('old'); await f.create('ready');
  f.db.rows('post')[0].projectId = 'blocked';
  f.db.rows('sendIntent')[0].projectId = 'blocked';
  f.projects.assertProjectActive.mockImplementation(async (_org, project) => {
    if (project === 'blocked') throw new ForbiddenException('PROJECT_INACTIVE');
  });
  expect((await f.claim()).items[0].segments[0].id).toBe('ready');
  vi.setSystemTime(new Date(sendNow.getTime() + 1_000));
  await f.create('newer');
  f.db.rows('post')[2].publishDate = new Date();
  f.db.rows('post')[0].projectId = 'project';
  f.db.rows('sendIntent')[0].projectId = 'project';
  expect((await f.claim()).items[0].segments[0].id).toBe('old');
});

it('starts a fresh cycle immediately after an empty queue receives newly created work', async () => {
  const f = fixture();
  expect((await f.claim('empty')).items).toEqual([]);
  vi.setSystemTime(new Date(sendNow.getTime() + 1_000));
  await f.create('new');
  expect((await f.claim('empty')).items).toEqual([]);
  expect((await f.claim('fresh')).items[0].segments[0].id).toBe('new');
});


it('honors possible-write cooldown, then gives the next post the expired UNKNOWN capacity without reopening the original', async () => {
  const f = fixture(1); await f.create();
  const old = (await f.claim('old-claim')).items[0]; await f.proof(old);
  await f.executions.start(auth, old.executionId, 0, old.leaseToken);
  await f.executions.outcome(auth, old.executionId, 0, old.leaseToken, { status: 'unknown', eventId: 'lost' });
  await f.create('independent');
  expect((await f.claim('fresh-permit')).items).toEqual([]);
  vi.setSystemTime(new Date(sendNow.getTime() + 31000));
  expect(await f.claim('expired-permit')).toMatchObject({ items: [], reason: 'ACCOUNT_COOLDOWN_ACTIVE' });
  vi.setSystemTime(new Date(sendNow.getTime() + 180_001));
  const next = (await f.claim('after-cooldown')).items[0];
  expect(next?.segments[0].id).toBe('independent');
  expect(f.db.rows('sendIntent').find(row => row.id === old.sendIntentId)).toMatchObject({ status: 'RECONCILING', activeExecutionId: old.executionId });
  expect(f.db.rows('sendSegment').find(row => row.executionId === old.executionId).status).toBe('UNKNOWN');
  expect(f.db.rows('sendQuotaReservation')).toHaveLength(1);
  expect(f.db.rows('sendQuotaReservation')[0]).toMatchObject({ executionId: old.executionId, state: 'HELD' });
  expect(f.db.rows('accountWriteState')[0]).toMatchObject({ activeExecutionId: null, rolloutReady: true });
  await expect(f.service.retry('org', 'root', 'user')).rejects.toThrow();
});


async function replyStatusFixture() {
  const f = fixture(); await f.create();
  const item = (await f.claim()).items[0];
  Object.assign(f.db.rows('sendExecution')[0], { action: 'REPLY', status: 'RECONCILING' });
  Object.assign(f.db.rows('sendIntent')[0], { action: 'REPLY', status: 'RECONCILING' });
  f.db.rows('post')[0].source = 'engage';
  f.db.seed('engageOpportunity', { id: 'opportunity', externalPostUrl: 'https://x.com/noahkagan/status/123' });
  f.db.seed('engageSentReply', { id: 'saved-reply', organizationId: 'org', projectId: 'project', postId: 'root', opportunityId: 'opportunity', createdAt: sendNow });
  return { ...f, item };
}

const xhsNoteId = '6b2f7f26000000001203d55c';
const xhsReview = {
  eventId: 'manual-comment', status: 'confirmed' as const, expectedResolutionRevision: 0,
  verifiedAccountId: 'alice', platformId: '6b363d22000000002c0371ba', text: 'Full reply',
  targetUrl: 'https://www.xiaohongshu.com/explore/' + xhsNoteId + '?xsec_token=fixture',
  evidence: 'The original sender verified the manually published comment.',
};

const commentCases = {
  x: ['x.rest_id', '123', '1', 'https://x.com/bob/status/1', '2', 'https://x.com/alice/status/2'],
  reddit: ['reddit.user_id', 'abc123', 't3_abc', 'https://www.reddit.com/r/test/comments/abc/thread/', 't1_xyz', 'https://www.reddit.com/r/test/comments/abc/thread/xyz/'],
  linkedin: ['linkedin.fs_miniProfile', 'ACoAlice', '1', 'https://www.linkedin.com/feed/update/urn:li:activity:1',
    'urn:li:comment:(activity:1,2)', 'https://www.linkedin.com/feed/update/urn:li:activity:1/?commentUrn=urn:li:comment:(activity:1,2)'],
  medium: ['medium.handle', 'alice', 'abcdef123456', 'https://medium.com/p/abcdef123456', 'abcdef123457', 'https://medium.com/@alice/response-abcdef123457'],
  quora: ['quora.user_id', '123', '1', 'https://www.quora.com/question/answer/Bob', '2', 'https://www.quora.com/question/answer/Bob?comment_id=2'],
  hackernews: ['hackernews.handle', 'alice', '1', 'https://news.ycombinator.com/item?id=1', '2', 'https://news.ycombinator.com/item?id=2'],
  devto: ['devto.user_id', '123', '1', 'https://dev.to/bob/article', 'abc123', 'https://dev.to/alice/comment/abc123'],
  toutiao: ['toutiao.user_id', '123', '1', 'https://www.toutiao.com/w/1/', '2'],
  youtube: ['youtube.channel_id', 'UC' + 'a'.repeat(22), '5tigibIvyFo', 'https://www.youtube.com/watch?v=5tigibIvyFo', 'comment_1', 'https://www.youtube.com/watch?v=5tigibIvyFo&lc=comment_1'],
  tiktok: ['tiktok.user_id', '123456', '7716527102622846216', 'https://www.tiktok.com/@bob/video/7716527102622846216',
    '7716527102622846217', 'https://www.tiktok.com/@bob/video/7716527102622846216?comment=7716527102622846217'],
  douyin: ['douyin.user_id', '123456', '7716527102622846216', 'https://www.douyin.com/note/7716527102622846216', '7716527102622846217'],
  xiaohongshu: ['xiaohongshu.account', 'alice', xhsNoteId, xhsReview.targetUrl, xhsReview.platformId],
} satisfies Record<typeof CONTROLLED_REPLY_PLATFORMS[number], [string, string, string, string, string, string?]>;

async function replyReviewFixture(platform: typeof CONTROLLED_REPLY_PLATFORMS[number], parent?: [string, string]) {
  const [idNamespace, id, originalId, originalUrl, platformId, url] = commentCases[platform];
  const [parentId, targetUrl] = parent ?? [originalId, originalUrl];
  const body = { ...xhsReview, verifiedAccountId: id, targetUrl, platformId, ...(url ? { url } : {}) };
  const f = fixture();
  await f.create();
  const item = (await f.claim()).items[0];
  await f.proof(item);
  await f.executions.start(auth, item.executionId, 0, item.leaseToken);
  const post = f.db.rows('post')[0];
  const target = { id, idNamespace, handle: 'alice' };
  const settings = JSON.stringify(controlledReplySettings(platform, parentId, targetUrl));
  Object.assign(post, { source: 'engage', providerIdentifier: platform, content: xhsReview.text, settings });
  const execution = f.db.rows('sendExecution')[0];
  const scope = { platform, action: 'REPLY', target };
  Object.assign(execution, scope);
  Object.assign(f.db.rows('sendIntent')[0], scope);
  Object.assign(execution.payload[0], { text: xhsReview.text, settings, contentHash: postSendHash(post) });
  f.db.rows('sendSegment')[0].contentHash = postSendHash(post);
  f.db.rows('extensionNode')[0].registeredByUserId = 'user';
  f.db.seed('engageOpportunity', { id: 'opportunity', externalPostUrl: targetUrl, externalPostId: parentId });
  f.db.seed('engageSentReply', { id: 'reply', organizationId: 'org', projectId: 'project', postId: 'root', opportunityId: 'opportunity' });
  await f.executions.outcome(auth, item.executionId, 0, item.leaseToken, {
    eventId: 'observed', status: 'unknown', platformId, ...(url ? { url } : {}), evidence: 'Observed after an unconfirmed send.',
  });
  vi.setSystemTime(new Date(sendNow.getTime() + 180_000));
  const review = (input: Parameters<typeof f.service.verifySavedReply>[4] = body, user = 'user') => f.service.verifySavedReply('org', user, item.executionId, 'reply', input);
  return { ...f, review, body };
}

it.each(CONTROLLED_REPLY_PLATFORMS)('settles a saved %s comment once for the original node user', async platform => {
  const { db, review, body } = await replyReviewFixture(platform);
  const result = { status: 'confirmed', platformId: body.platformId, ...(body.url ? { url: body.url } : {}) };
  await expect(review({ ...body, url: 'https://other.example/comment' })).rejects.toThrow();
  await expect(review({ ...body, verifiedAccountId: 'other' })).rejects.toThrow();
  await expect(review({ ...body, platformId: 'wrong' })).rejects.toThrow();
  expect(await review()).toEqual(result);
  expect(await review()).toEqual(result);
  expect(db.rows('post')[0]).toMatchObject({ state: 'PUBLISHED', releaseId: body.platformId, releaseURL: body.url ?? null });
  expect(db.rows('sendExecution')[0]).toMatchObject({ status: 'SUCCEEDED', resolutionRevision: 1 });
  expect(db.rows('sendSegment')[0]).toMatchObject({ status: 'CONFIRMED' });
  expect(db.rows('sendQuotaBucket')[0]).toMatchObject({ heldUnits: 0, confirmedUnits: 1 });
  expect(db.rows('sendOutcomeEvent').map(event => event.evidence.status)).toEqual(['unknown', 'confirmed']);
});

it('blocks a legacy Medium review from replacing the original sender’s saved evidence', async () => {
  const { db, review, body } = await replyReviewFixture('medium');
  db.seed('userOrganization', { organizationId: 'org', userId: 'other', disabled: false });
  await expect(review({
    eventId: 'legacy-review', status: 'confirmed', expectedResolutionRevision: 0,
    text: body.text, targetUrl: body.targetUrl, evidence: 'Medium response verified.',
    url: 'https://medium.com/@alice/response-0123456789ab',
  }, 'other')).rejects.toThrow('SEND_PUBLICATION_REVIEW_REQUIRED');
  expect(db.rows('sendSegment')[0].result.platformId).toBe(body.platformId);
  expect(await review()).toMatchObject({ status: 'confirmed', platformId: body.platformId });
});

it('accepts a bare Reddit post ID from collection', async () => {
  const { review } = await replyReviewFixture('reddit', ['abc', commentCases.reddit[3]]);
  expect(await review()).toMatchObject({ status: 'confirmed' });
});

it.each(['lnkd.in', 'www.linkedin.com'])('binds a %s shortlink to its exact saved comment', async host => {
  const { review, body } = await replyReviewFixture('linkedin', ['p-gY3kD49h', 'https://' + host + '/p/gY3kD49h/']);
  await expect(review({ ...body, url: body.url?.replace('activity:1', 'activity:9') })).rejects.toThrow();
  expect(await review()).toMatchObject({ status: 'confirmed' });
});

it.each([null, 'before_rename'])('checks X by stable ID and saved URL with display handle %s', async handle => {
  const { db, review, body } = await replyReviewFixture('x');
  db.rows('sendExecution')[0].target.handle = handle;
  db.rows('sendIntent')[0].target.handle = handle;
  await expect(review({ ...body, url: 'https://x.com/other/status/2' })).rejects.toThrow('SEND_REPLY_VERIFICATION_NOT_SETTLED');
  expect(await review()).toMatchObject({ status: 'confirmed' });
});

it.each(['douyin', 'toutiao'] as const)('binds a %s locator to the frozen parent and comment', async platform => {
  const { db, review, body } = await replyReviewFixture(platform);
  const url = body.targetUrl + '#comment-' + body.platformId;
  for (const wrong of [body.targetUrl, url + '1', url + '#extra', url.replace('www.', 'evil.'),
    url.replace(body.targetUrl, body.targetUrl.replace('/note/', '/video/').replace('/w/1/', '/w/3/'))]) {
    await expect(review({ ...body, url: wrong })).rejects.toThrow('SEND_REPLY_VERIFICATION_SCOPE_MISMATCH');
  }
  expect(await review({ ...body, url })).toEqual({ status: 'confirmed', platformId: body.platformId, url });
  expect(db.rows('post')[0]).toMatchObject({ state: 'PUBLISHED', releaseId: body.platformId, releaseURL: url });
});

it('binds the Xiaohongshu comment anchor to the saved ID and the original note after link rotation', async () => {
  const { db, review, body } = await replyReviewFixture('xiaohongshu');
  const url = body.targetUrl.replace('fixture', 'fresh') + '#comment-' + body.platformId;
  for (const wrong of [url.replace(xhsNoteId, '1'.repeat(24)), url.replace(body.platformId, '2'.repeat(24)),
    url.replace('www.xiaohongshu.com', 'example.com'), url + '#extra']) {
    await expect(review({ ...body, url: wrong })).rejects.toThrow('SEND_REPLY_VERIFICATION_SCOPE_MISMATCH');
  }
  expect(await review({ ...body, url })).toEqual({ status: 'confirmed', platformId: body.platformId, url });
  expect(db.rows('post')[0]).toMatchObject({ state: 'PUBLISHED', releaseId: body.platformId, releaseURL: url });
});

it('rejects a different sender, account, note, text, comment, revision or live permit without settling', async () => {
  const { db, review } = await replyReviewFixture('xiaohongshu');
  db.seed('userOrganization', { organizationId: 'org', userId: 'other', disabled: false });
  await expect(review(xhsReview, 'other')).rejects.toThrow('SEND_REPLY_REVIEW_PERMISSION_REQUIRED');
  for (const change of [
    { verifiedAccountId: 'other' }, { text: 'Full reply ' }, { targetUrl: xhsReview.targetUrl.replace(xhsNoteId, 'a'.repeat(24)) },
    { platformId: 'b'.repeat(24) }, { platformId: xhsNoteId }, { expectedResolutionRevision: 1 }, { url: xhsReview.targetUrl },
  ]) {
    await expect(review({ ...xhsReview, ...change })).rejects.toThrow();
  }
  const segment = db.rows('sendSegment')[0];
  segment.result = { status: 'unknown' };
  await expect(review()).rejects.toThrow('SEND_REPLY_VERIFICATION_NOT_SETTLED');
  segment.result = { status: 'unknown', platformId: xhsReview.platformId };
  segment.submitBefore = new Date(Date.now() + 1);
  await expect(review()).rejects.toThrow('SEND_REPLY_VERIFICATION_NOT_SETTLED');
  expect(db.rows('sendSegment')[0].status).toBe('UNKNOWN');
  expect(db.rows('sendQuotaBucket')[0].confirmedUnits).toBe(0);
});

it.each(['poll', 'direct'])('claims and starts independent work past a settled historical browser reply: %s', async kind => {
  const f = fixture(); await f.create();
  const claimedAt = new Date(sendNow.getTime() - 60_000);
  f.db.seed('post', { id: 'historical-reply', organizationId: 'org', projectId: 'project',
    state: 'QUEUE', executionProtocol: 'LEGACY', source: 'engage', publishMethod: 'EXTENSION',
    providerIdentifier: 'x', parentPostId: null, releaseId: 'old-lease', claimedAt, publishDate: claimedAt });
  f.db.seed('sendMutationReceipt', { id: 'old-unsent', organizationId: 'org', userId: 'previous-browser',
    operation: 'autonomous-side-effect', createdAt: new Date(claimedAt.getTime() + 1_000),
    result: { status: 'NOT_SUBMITTED', revision: 2, source: 'BROWSER', platform: 'x', browserUserId: 'previous-browser',
      integrationId: 'browser:previous-browser:x', action: 'COMMENT', postIds: ['historical-reply'],
      recurring: false, occurrenceKey: 'single' } });
  const item = (await f.claim(`legacy-${kind}`, kind === 'direct' ? 'root' : undefined)).items[0];
  expect(item?.segments[0].id).toBe('root');
  await f.proof(item);
  expect(await f.executions.start(auth, item.executionId, 0, item.leaseToken)).toMatchObject({ granted: true });
  expect(f.db.rows('post').find(row => row.id === 'historical-reply').releaseId).toBe('old-lease');
  expect(f.db.rows('sendIntent').filter(row => row.rootPostId === 'historical-reply')).toEqual([]);
});

it('returns sanitized original reply context for an authenticated historical execution without changing its state', async () => {
  const f = await replyStatusFixture();
  const before = structuredClone(f.db.rows('sendExecution'));
  const status = await f.executions.status(auth, f.item.executionId, f.item.leaseToken);
  expect(status).toMatchObject({ status: 'RECONCILING', reply: {
    sentReplyId: 'saved-reply', opportunityId: 'opportunity', targetUrl: 'https://x.com/noahkagan/status/123', createdAt: sendNow,
  } });
  expect(Object.keys(status.reply!)).toEqual(['sentReplyId', 'opportunityId', 'targetUrl', 'createdAt']);
  expect(status).not.toHaveProperty('leaseToken');
  expect(status).not.toHaveProperty('leaseTokenHash');
  expect(f.db.rows('sendExecution')).toEqual(before);
});

it('leaves ordinary post execution status free of reply context', async () => {
  const f = fixture(); await f.create(); const item = (await f.claim()).items[0];
  expect(await f.executions.status(auth, item.executionId, item.leaseToken)).not.toHaveProperty('reply');
});

it.each(['reply-organization', 'reply-project', 'post-project', 'root-binding'])('does not expose reply context across a mismatched scope: %s', async kind => {
  const f = await replyStatusFixture();
  if (kind === 'reply-organization') f.db.rows('engageSentReply')[0].organizationId = 'other';
  if (kind === 'reply-project') f.db.rows('engageSentReply')[0].projectId = 'other';
  if (kind === 'post-project') f.db.rows('post')[0].projectId = 'other';
  if (kind === 'root-binding') f.db.rows('post')[0].sendIntentId = 'other';
  await expect(f.executions.status(auth, f.item.executionId, f.item.leaseToken)).rejects.toThrow('SEND_REPLY_SCOPE_MISMATCH');
});

it('requires the original lease before returning reply context', async () => {
  const f = await replyStatusFixture();
  await expect(f.executions.status(auth, f.item.executionId, 'wrong-lease')).rejects.toThrow('SEND_LEASE_AUTHENTICATION_FAILED');
});

it('claims an unrelated post after a reply lease and its unreported permit have expired', async () => {
  const f = fixture(1);
  await f.create('old');
  await f.create('next');
  const old = (await f.claim('old-claim', 'old')).items[0];
  await f.proof(old);
  await f.executions.start(auth, old.executionId, 0, old.leaseToken);
  f.db.rows('sendExecution')[0].action = 'REPLY';
  f.db.rows('sendIntent').find(intent => intent.rootPostId === 'old').action = 'REPLY';

  vi.setSystemTime(new Date(sendNow.getTime() + 210_000));
  expect((await f.claim('next-claim', 'next')).items[0]?.segments[0].id).toBe('next');
  expect(f.db.rows('sendExecution').find(execution => execution.id === old.executionId).status).toBe('RECONCILING');
  expect(f.db.rows('sendIntent').find(intent => intent.rootPostId === 'old')).toMatchObject({
    status: 'RECONCILING', activeExecutionId: old.executionId,
  });
  expect(f.db.rows('sendSegment').find(segment => segment.executionId === old.executionId).status).toBe('UNKNOWN');
  expect(f.db.rows('sendQuotaReservation')[0].state).toBe('HELD');
  expect(f.db.rows('post').find(post => post.id === 'old').state).toBe('QUEUE');

  await f.executions.outcome(auth, old.executionId, 0, old.leaseToken, {
    eventId: 'late-confirmation', status: 'confirmed', platformId: 'old-reply',
  });
  expect(f.db.rows('post').find(post => post.id === 'old').state).toBe('PUBLISHED');
});

it.each(['lease', 'permit'])('keeps the account writer while its %s is still valid', async live => {
  const f = fixture();
  await f.create('old');
  await f.create('next');
  const old = (await f.claim('old-claim', 'old')).items[0];
  await f.proof(old);
  await f.executions.start(auth, old.executionId, 0, old.leaseToken);
  if (live === 'permit') f.db.rows('sendExecution')[0].leaseExpiresAt = new Date(sendNow.getTime() + 10_000);
  vi.setSystemTime(new Date(sendNow.getTime() + (live === 'lease' ? 40_000 : 20_000)));
  expect(await f.claim('next-claim', 'next')).toMatchObject({ items: [], reason: 'ACCOUNT_EXECUTION_ACTIVE' });
  expect(f.db.rows('accountWriteState')[0].activeExecutionId).toBe(old.executionId);
  expect(f.db.rows('sendSegment')[0].status).toBe('AUTHORIZED');
});

it('preserves the possible write cooldown after recovering an unreported expired permit', async () => {
  const f = fixture();
  await f.create('old');
  await f.create('next');
  const old = (await f.claim('old-claim', 'old')).items[0];
  await f.proof(old);
  const plan = await f.quotas.resolve(f.db as any, f.db.rows('sendIntent')[0], f.db.rows('accountWriteState')[0], 0, sendNow);
  f.quotas.resolve.mockResolvedValue({ ...plan, gapMs: 180_000 });
  const permit = await f.executions.start(auth, old.executionId, 0, old.leaseToken);
  if (!permit.granted) throw new Error('Expected a send permit');
  vi.setSystemTime(new Date(sendNow.getTime() + 121_000));
  expect(await f.claim('next-claim', 'next')).toMatchObject({ items: [], reason: 'ACCOUNT_COOLDOWN_ACTIVE' });
  expect(f.db.rows('accountWriteState')[0]).toMatchObject({ activeExecutionId: null,
    nextWriteNotBefore: new Date(Date.parse(permit.submitBefore) + 180_000) });
  expect(f.db.rows('sendQuotaReservation')[0].state).toBe('HELD');
});

it('sweeps an expired authorization with no new task to claim', async () => {
  const f = fixture(); await f.create('old');
  const old = (await f.claim('old', 'old')).items[0];
  await f.proof(old);
  await f.executions.start(auth, old.executionId, 0, old.leaseToken);
  vi.setSystemTime(new Date(sendNow.getTime() + 180_000));
  await f.service.recoverExpiredAccountWriters();
  expect(f.db.rows('accountWriteState')[0].activeExecutionId).toBeNull();
  expect(f.db.rows('sendExecution')[0].status).toBe('RECONCILING');
  expect(f.db.rows('sendQuotaReservation')[0].state).toBe('HELD');
});

it('reviews an expired authorized reply on direct retry without a competing task', async () => {
  const f = fixture(); await f.create('old');
  const old = (await f.claim('old', 'old')).items[0];
  await f.proof(old);
  await f.executions.start(auth, old.executionId, 0, old.leaseToken);
  f.db.rows('sendExecution')[0].action = 'REPLY';
  f.db.rows('sendIntent')[0].action = 'REPLY';
  f.db.seed('engageSentReply', { id: 'reply', organizationId: 'org', projectId: 'project', postId: 'old' });
  vi.setSystemTime(new Date(sendNow.getTime() + 210_000));
  expect(await f.service.retryUnconfirmedReply('org', 'user', old.executionId, 'reply', {
    requestId: 'review', expectedResolutionRevision: 0,
  })).toMatchObject({ status: 'review-required' });
  expect(await f.service.retryUnconfirmedReply('org', 'user', old.executionId, 'reply', {
    requestId: 'confirmed-review', expectedResolutionRevision: 0, confirmDuplicateRisk: true,
  })).toEqual({ status: 'requeued' });
});

it.each(['POST', 'REPLY'] as const)('keeps the possible write cooldown when directly retrying an UNKNOWN %s', async action => {
  const f = fixture(); await f.create('old'); await f.create('next');
  const old = (await f.claim('old', 'old')).items[0];
  const plan = await f.quotas.resolve(f.db as any, f.db.rows('sendIntent')[0], f.db.rows('accountWriteState')[0], 0, sendNow);
  f.quotas.resolve.mockResolvedValue({ ...plan, gapMs: 180_000 });
  await f.proof(old);
  const permit = await f.executions.start(auth, old.executionId, 0, old.leaseToken);
  if (!permit.granted) throw new Error('Expected a send permit');
  if (action === 'REPLY') {
    f.db.rows('sendExecution')[0].action = action;
    f.db.rows('sendIntent')[0].action = action;
    f.db.seed('engageSentReply', { id: 'reply', organizationId: 'org', projectId: 'project', postId: 'old' });
  }
  await f.executions.outcome(auth, old.executionId, 0, old.leaseToken, { eventId: 'lost', status: 'unknown' });
  vi.setSystemTime(new Date(sendNow.getTime() + 180_000));
  const request = { requestId: 'manual-retry', confirmDuplicateRisk: true, expectedResolutionRevision: 0 };
  const result = action === 'REPLY'
    ? await f.service.retryUnconfirmedReply('org', 'user', old.executionId, 'reply', { ...request, confirmDuplicateRisk: true })
    : await f.service.retryUnconfirmedPost('org', 'user', old.executionId, 'old', request);
  expect(result.status).toBe(action === 'REPLY' ? 'requeued' : 'QUEUED');
  expect(f.db.rows('accountWriteState')[0]).toMatchObject({ activeExecutionId: null,
    nextWriteNotBefore: new Date(sendNow.getTime() + 180_000) });
  expect(await f.claim('next', 'next')).toMatchObject({ items: [expect.objectContaining({ segments: [expect.objectContaining({ id: 'next' })] })] });
});

it('paces every native X thread segment even when the gap exceeds the original preparation window', async () => {
  const f = fixture(10);
  await f.create('paced-thread');
  const root = f.db.rows('post')[0];
  let parentId = root.id;
  for (let index = 1; index < 4; index++) {
    const id = `part-${index + 1}`;
    f.db.seed('post', { ...root, id, parentPostId: parentId });
    parentId = id;
  }
  const gapMs = 30 * 60_000;
  const resolvePlan = f.quotas.resolve.getMockImplementation()!;
  f.quotas.resolve.mockImplementation(async (...args) => ({ ...await resolvePlan(...args), gapMs }));
  const native = { authorizationMode: 'NATIVE_FLOW_V1' } as const;
  const item = (await f.executions.claim(auth, { requestId: 'paced', action: 'POST', ...native })).items[0];
  expect(item.segments).toHaveLength(4);

  for (let index = 0; index < 4; index++) {
    await f.proof(item, index);
    const permit = await f.executions.start(auth, item.executionId, index, item.leaseToken, native);
    expect(permit).toMatchObject({ granted: true, submitBefore: new Date(Date.now() + 600_000).toISOString() });
    await expect(f.executions.start(auth, item.executionId, index, item.leaseToken, native))
      .resolves.toEqual({ granted: false, status: 'AUTHORIZED' });

    vi.setSystemTime(Date.now() + 8_000);
    await f.executions.outcome(auth, item.executionId, index, item.leaseToken, {
      eventId: `confirmed-${index}`, status: 'confirmed', platformId: String(index + 100),
    });
    if (index === 3) break;

    const nextWrite = Date.now() + gapMs;
    vi.setSystemTime(nextWrite - 1_000);
    await f.service.recoverExpiredAccountWriters();
    expect(await f.service.businessSummary('org', 'user', root.id)).toMatchObject({
      status: 'SENDING', hasConfirmedSegments: true, allowedActions: { retry: { allowed: false } },
      timing: { reason: 'ACCOUNT_WRITE_INTERVAL', nextSendNotBefore: new Date(nextWrite) },
    });
    await f.proof(item, index + 1);
    await expect(f.executions.start(auth, item.executionId, index + 1, item.leaseToken, native))
      .rejects.toThrow('ACCOUNT_WRITE_INTERVAL');
    vi.setSystemTime(nextWrite);
  }

  expect(f.db.rows('sendExecution')[0].status).toBe('SUCCEEDED');
  expect(f.db.rows('sendSegment').map(segment => segment.status)).toEqual(Array(4).fill('CONFIRMED'));
});

it.each([
  { change: 'the interval increases', gap: [90, 90], start: '11:00', end: '18:00',
    reason: 'ACCOUNT_WRITE_INTERVAL', resume: '2026-10-15T13:30:08Z' },
  { change: 'the window closes during the interval', gap: [3, 5], start: '11:55', end: '12:03',
    reason: 'PLATFORM_WRITE_WINDOW_CLOSED', resume: '2026-10-16T11:55:00Z', closes: '2026-10-16T12:03:00Z' },
  { change: 'the window closes during preparation', gap: [3, 5], start: '11:00', end: '12:40',
    reason: 'PLATFORM_WRITE_WINDOW_CLOSED', resume: '2026-10-16T11:00:00Z' },
])('keeps an untouched native X suffix pending when $change', async ({ gap, start, end, reason, resume, closes }) => {
  const f = fixture();
  f.quotas.resolve.mockRestore();
  await f.create('thread');
  const root = f.db.rows('post')[0];
  f.db.seed('post', { ...root, id: 'child', parentPostId: root.id });
  f.db.seed('settings', { key: 'platform_pacing', value: {
    default: { write: [3, 5], read: [1, 2], window: { windowStart: start, windowEnd: end, timezone: 'UTC' } },
  } });
  f.db.seed('settings', { key: 'extension_publish.min_gap', value: { default: 30 } });
  const native = { authorizationMode: 'NATIVE_FLOW_V1' } as const;
  const item = (await f.executions.claim(auth, { requestId: 'thread', action: 'POST', ...native })).items[0];
  await f.proof(item);
  await expect(f.executions.start(auth, item.executionId, 0, item.leaseToken, native)).resolves.toMatchObject({ granted: true });

  vi.setSystemTime(new Date(sendNow.getTime() + 8_000));
  await f.executions.outcome(auth, item.executionId, 0, item.leaseToken, {
    eventId: 'first-confirmed', status: 'confirmed', platformId: '100',
  });
  f.db.rows('settings').find(s => s.key === 'platform_pacing').value.default.write = gap;

  vi.setSystemTime(new Date(sendNow.getTime() + 65 * 60_000));
  await f.service.recoverExpiredAccountWriters();
  expect(await f.executions.status(auth, item.executionId, item.leaseToken)).toMatchObject({
    status: 'SENDING', nextWriteNotBefore: new Date(resume), segments: [{ status: 'CONFIRMED' }, { status: 'PENDING' }],
  });
  expect(await f.service.businessSummary('org', 'user', root.id)).toMatchObject({
    status: 'SENDING', allowedActions: { retry: { allowed: false } },
    timing: { reason, nextSendNotBefore: new Date(resume) },
  });
  await f.proof(item, 1);
  await expect(f.executions.start(auth, item.executionId, 1, item.leaseToken, native)).rejects.toThrow(reason);
  const [rootSegment, child] = f.db.rows('sendSegment');
  expect(rootSegment.status).toBe('CONFIRMED');
  expect(child).toMatchObject({ status: 'PENDING' });
  expect(child.permitHash).toBeFalsy();

  let startsAt = Date.parse(resume);
  let closesAt = closes ? Date.parse(closes) : undefined;
  if (closesAt !== undefined) {
    vi.setSystemTime(closesAt - 1_200);
    await f.proof(item, 1);
    await expect(f.executions.start(auth, item.executionId, 1, item.leaseToken, native))
      .rejects.toThrow('PLATFORM_WRITE_WINDOW_CLOSED');
    const nextDay = 24 * 60 * 60_000;
    startsAt += nextDay;
    closesAt += nextDay;
    expect(await f.executions.status(auth, item.executionId, item.leaseToken)).toMatchObject({
      status: 'SENDING', nextWriteNotBefore: new Date(startsAt), segments: [{ status: 'CONFIRMED' }, { status: 'PENDING' }],
    });
    expect(f.db.rows('sendQuotaReservation').some(reservation => reservation.segmentIndex === 1)).toBe(false);
    startsAt = closesAt - 30_000;
  }
  vi.setSystemTime(startsAt);
  await f.proof(item, 1);
  await expect(f.executions.start(auth, item.executionId, 1, item.leaseToken, native)).resolves.toMatchObject({
    granted: true, ...(closesAt === undefined ? {} : { submitBefore: new Date(closesAt).toISOString() }),
  });
  await f.executions.outcome(auth, item.executionId, 1, item.leaseToken, {
    eventId: 'second-confirmed', status: 'confirmed', platformId: '101',
  });
  expect(f.db.rows('sendExecution')[0].status).toBe('SUCCEEDED');
  expect(f.db.rows('sendOutcomeEvent').map(event => event.eventId)).toEqual(['first-confirmed', 'second-confirmed']);
});

it('releases the paced native X thread after the next part preparation window expires', async () => {
  const f = fixture();
  await f.create('old');
  f.db.seed('settings', { key: 'platform_pacing', value: { default: { write: [1, 1], read: [1, 2] } } });
  const root = f.db.rows('post')[0];
  f.db.seed('post', { ...root, id: 'child', parentPostId: root.id });
  const native = { authorizationMode: 'NATIVE_FLOW_V1' } as const;
  const item = (await f.executions.claim(auth, { requestId: 'paced-timeout', action: 'POST', ...native })).items[0];
  await f.proof(item);
  await f.executions.start(auth, item.executionId, 0, item.leaseToken, native);
  await f.executions.outcome(auth, item.executionId, 0, item.leaseToken, {
    eventId: 'first-confirmed', status: 'confirmed', platformId: '100',
  });
  const deadline = f.db.rows('accountWriteState')[0].nextWriteNotBefore.getTime() + SEND_PREPARATION_LIMIT_MS;
  vi.setSystemTime(deadline - 1);
  await f.service.recoverExpiredAccountWriters();
  expect(f.db.rows('sendExecution')[0].status).toBe('SENDING');

  vi.setSystemTime(deadline);
  await f.service.recoverExpiredAccountWriters();
  expect(f.db.rows('sendExecution')[0].status).toBe('RECONCILING');
  expect(f.db.rows('accountWriteState')[0].activeExecutionId).toBeNull();
  expect(f.db.rows('sendSegment').map(segment => segment.status)).toEqual(['CONFIRMED', 'PENDING']);
  await expect(f.executions.preflight(auth, item.executionId, 1, item.leaseToken)).rejects.toThrow('STALE_SEND_EXECUTION');
});

it('releases a partial thread after the preparation cap while preserving its confirmed segment', async () => {
  const f = fixture(2); await f.create('old'); await f.create('next');
  const root = f.db.rows('post').find(post => post.id === 'old');
  f.db.seed('post', { ...root, id: 'child', parentPostId: 'old' });
  const old = (await f.claim('old', 'old')).items[0];
  await f.proof(old);
  await f.executions.start(auth, old.executionId, 0, old.leaseToken);
  await f.executions.outcome(auth, old.executionId, 0, old.leaseToken, {
    eventId: 'first-confirmed', status: 'confirmed', platformId: 'first-segment',
  });
  vi.setSystemTime(new Date(sendNow.getTime() + 1_800_001));
  f.db.rows('extensionNodeSession')[0].verificationExpiresAt = new Date(Date.now() + 60_000);
  expect((await f.claim('next', 'next')).items[0]?.segments[0].id).toBe('next');
  expect(f.db.rows('sendIntent').find(intent => intent.rootPostId === 'old')).toMatchObject({
    status: 'RECONCILING', hasConfirmedSegments: true,
  });
  expect(f.db.rows('sendSegment').slice(0, 2).map(segment => segment.status)).toEqual(['CONFIRMED', 'PENDING']);
  await expect(f.executions.renew(auth, old.executionId, old.leaseToken)).rejects.toThrow('SEND_LEASE_NOT_RENEWABLE');
});

it('does not authorize the next segment when the old node is first to recover its expired partial thread', async () => {
  const f = fixture(); await f.create('old'); await f.create('next');
  const root = f.db.rows('post').find(post => post.id === 'old');
  f.db.seed('post', { ...root, id: 'child', parentPostId: 'old' });
  const old = (await f.claim('old', 'old')).items[0];
  await f.proof(old);
  await f.executions.start(auth, old.executionId, 0, old.leaseToken);
  await f.executions.outcome(auth, old.executionId, 0, old.leaseToken, {
    eventId: 'first-confirmed', status: 'confirmed', platformId: 'first-segment',
  });
  vi.setSystemTime(new Date(sendNow.getTime() + 1_800_001));
  f.db.rows('extensionNodeSession')[0].verificationExpiresAt = new Date(Date.now() + 60_000);
  await f.proof(old, 1);
  f.quotas.resolve.mockResolvedValueOnce({ gapMs: 60_000, budgets: [] });
  await expect(f.executions.start(auth, old.executionId, 1, old.leaseToken))
    .resolves.toMatchObject({ granted: false, status: 'RECONCILING' });
  expect(f.db.rows('sendQuotaReservation')).toHaveLength(1);
  expect(f.db.rows('sendIntent').find(intent => intent.rootPostId === 'old')).toMatchObject({
    status: 'RECONCILING', hasConfirmedSegments: true,
  });
  expect(f.db.rows('sendSegment').slice(0, 2).map(segment => segment.status)).toEqual(['CONFIRMED', 'PENDING']);
  expect((await f.claim('next', 'next')).items[0]?.segments[0].id).toBe('next');
});

it('skips a numeric media ID and claims the next post without passing invalid input to Prisma', async () => {
  const f = fixture(); await f.create('a-malformed'); await f.create('z-healthy');
  f.db.rows('post')[0].image = '[{"id":123}]';
  const findMedia = vi.fn().mockRejectedValue(new TypeError('Media.id must be a string'));
  f.db.media = { findFirst: findMedia };
  expect((await f.claim()).items[0]?.segments[0].id).toBe('z-healthy');
  expect(findMedia).not.toHaveBeenCalled();
});

it('returns a retryable claim conflict instead of a raw transaction error', async () => {
  const f = fixture(); await f.create();
  const tx = vi.spyOn(f.db, '$transaction').mockRejectedValue(Object.assign(new Error('Write conflict'), { code: 'P2034' }));
  const claim = f.claim();
  await Promise.all([
    expect(claim).rejects.toMatchObject({ status: 409, response: { code: 'CLAIM_BUSY' } }),
    vi.advanceTimersByTimeAsync(1000),
  ]);
  expect(tx).toHaveBeenCalledTimes(4);
});

it('keeps the longer account cooldown when an older confirmation arrives late', async () => {
  const f = fixture(); await f.create('old');
  const old = (await f.claim('old', 'old')).items[0];
  await f.proof(old);
  await f.executions.start(auth, old.executionId, 0, old.leaseToken);
  const deadline = new Date(sendNow.getTime() + 30 * 60_000);
  f.db.rows('accountWriteState')[0].nextWriteNotBefore = deadline;
  await f.executions.outcome(auth, old.executionId, 0, old.leaseToken, {
    eventId: 'late', status: 'confirmed', platformId: 'posted',
  });
  expect(f.db.rows('accountWriteState')[0].nextWriteNotBefore).toEqual(deadline);
});

it('identifies an expired X draft and lets a superadmin record verified publication without resending', async () => {
  const f = fixture(); await f.create('old'); await f.create('next');
  const old = (await f.claim('old', 'old')).items[0];
  await f.executions.draftExposure(auth, old.executionId, 0, old.leaseToken);
  const publication = {
    status: 'confirmed' as const, eventId: 'verified', platformId: '321', url: 'https://x.com/alice/status/321', verifiedAccountId: '123',
    evidence: 'Checked the original platform publication against the stored account and content.',
  };
  await expect(f.service.reconcile('org', 'user', old.executionId, 0, 0, publication))
    .rejects.toThrow('SEND_RECONCILIATION_PERMISSION_REQUIRED');
  f.db.seed('user', { id: 'user', isSuperAdmin: true });
  await expect(f.service.reconcile('org', 'user', old.executionId, 0, 0, publication))
    .rejects.toThrow('SEND_X_DRAFT_REVIEW_NOT_SETTLED');
  vi.setSystemTime(new Date(sendNow.getTime() + 180_000));
  expect((await f.service.businessSummary('org', 'user', 'next')).timing).toMatchObject({
    reason: 'ACCOUNT_REVIEW_REQUIRED', blockingExecutionId: old.executionId,
  });
  expect(f.db.rows('accountWriteState')[0].activeExecutionId).toBe(old.executionId);
  await expect(f.service.reconcile('org', 'user', old.executionId, 0, 0, {
    ...publication, url: 'https://x.com/bob/status/999',
  })).rejects.toThrow('INVALID_X_DRAFT_PUBLICATION_RECEIPT');
  const plan = await f.quotas.resolve(f.db as any, f.db.rows('sendIntent')[0], f.db.rows('accountWriteState')[0], 0, new Date());
  f.quotas.resolve.mockResolvedValue({ ...plan, budgets: plan.budgets.map(budget => ({ ...budget, limit: 0 })) });
  await expect(f.service.reconcile('org', 'user', old.executionId, 0, 0, publication))
    .resolves.toMatchObject({ status: 'confirmed' });
  await expect(f.service.reconcile('org', 'user', old.executionId, 0, 0, publication))
    .resolves.toMatchObject({ status: 'confirmed' });
  expect(f.db.rows('accountWriteState')[0]).toMatchObject({
    activeExecutionId: null, nextWriteNotBefore: new Date(Date.now() + plan.gapMs),
  });
  expect(f.db.rows('sendQuotaBucket')[0]).toMatchObject({ confirmedUnits: 1, heldUnits: 0 });
  expect(f.db.rows('sendQuotaReservation')).toHaveLength(1);
  expect(f.db.rows('sendQuotaReservation')[0].state).toBe('COMMITTED');
  expect(f.db.rows('post').find(post => post.id === 'old').state).toBe('PUBLISHED');
});

it.each(['alice', null])('verifies a renamed X account using the administrator-checked stable ID (saved handle: %s)', async handle => {
  const f = fixture(); await f.create('old');
  const old = (await f.claim('old', 'old')).items[0];
  f.db.rows('sendExecution')[0].target.handle = handle;
  await f.executions.draftExposure(auth, old.executionId, 0, old.leaseToken);
  f.db.seed('user', { id: 'user', isSuperAdmin: true });
  vi.setSystemTime(new Date(sendNow.getTime() + 180_000));
  const publication = {
    status: 'confirmed' as const, eventId: 'verified-renamed', platformId: '321', url: 'https://x.com/new_name/status/321',
    evidence: 'Verified the author ID and the exact draft publication on X.',
  };
  await expect(f.service.reconcile('org', 'user', old.executionId, 0, 0, {
    ...publication, verifiedAccountId: '999',
  })).rejects.toThrow('INVALID_X_DRAFT_PUBLICATION_RECEIPT');
  await expect(f.service.reconcile('org', 'user', old.executionId, 0, 0, {
    ...publication, verifiedAccountId: '123',
  })).resolves.toMatchObject({ status: 'confirmed' });
});

it('settles an expired exposed X draft already in reconciliation only after a verified stop', async () => {
  const f = fixture(); await f.create('old');
  const old = (await f.claim('old', 'old')).items[0];
  await f.executions.draftExposure(auth, old.executionId, 0, old.leaseToken);
  f.db.rows('sendExecution')[0].status = 'RECONCILING';
  f.db.rows('sendIntent')[0].status = 'RECONCILING';
  f.db.seed('user', { id: 'user', isSuperAdmin: true });
  vi.setSystemTime(new Date(sendNow.getTime() + 180_000));
  const absent = {
    status: 'definitely_not_submitted' as const, eventId: 'verified-stop',
    evidence: 'Checked the target and closed the original browser draft.',
  };
  await expect(f.service.reconcile('org', 'user', old.executionId, 0, 0, absent))
    .rejects.toThrow('STOP_CONFIRMATION_REQUIRED');
  expect(f.db.rows('accountWriteState')[0].activeExecutionId).toBe(old.executionId);
  await expect(f.service.reconcile('org', 'user', old.executionId, 0, 0, { ...absent, stopped: true }))
    .resolves.toMatchObject({ status: 'definitely_not_submitted' });
  expect(f.db.rows('accountWriteState')[0].activeExecutionId).toBeNull();
  expect(f.db.rows('sendSegment')[0].status).toBe('NOT_SUBMITTED');
});


it('accounts for a no-permit X publication confirmed by the original browser node', async () => {
  const f = fixture(); await f.create('old');
  const old = (await f.claim('old', 'old')).items[0];
  await f.executions.draftExposure(auth, old.executionId, 0, old.leaseToken);
  await f.executions.outcome(auth, old.executionId, 0, old.leaseToken, { status: 'unknown', eventId: 'exposed-unknown' });
  const confirmation = { status: 'confirmed' as const, eventId: 'browser-found', platformId: '321', url: 'https://x.com/alice/status/321' };
  await f.executions.outcome(auth, old.executionId, 0, old.leaseToken, confirmation);
  await f.executions.outcome(auth, old.executionId, 0, old.leaseToken, confirmation);
  expect(f.db.rows('sendQuotaReservation')).toHaveLength(1);
  expect(f.db.rows('sendQuotaReservation')[0].state).toBe('COMMITTED');
  expect(f.db.rows('sendQuotaBucket')[0]).toMatchObject({ confirmedUnits: 1, heldUnits: 0 });
  expect(f.db.rows('accountWriteState')[0].nextWriteNotBefore).toEqual(new Date(sendNow.getTime() + 60_000));
});

it('accounts for a superseded no-permit X receipt while quarantining the retry', async () => {
  const f = fixture(); await f.create('old');
  const old = (await f.claim('old', 'old')).items[0];
  await f.executions.draftExposure(auth, old.executionId, 0, old.leaseToken);
  await f.executions.outcome(auth, old.executionId, 0, old.leaseToken, { status: 'unknown', eventId: 'unknown' });
  vi.setSystemTime(new Date(sendNow.getTime() + 180_000));
  await f.service.retryUnconfirmedPost('org', 'user', old.executionId, 'old', { confirmDuplicateRisk: true, requestId: 'retry', expectedResolutionRevision: 0 });
  await expect(f.executions.outcome(auth, old.executionId, 0, old.leaseToken, {
    status: 'confirmed', eventId: 'late-found', platformId: '321', url: 'https://x.com/alice/status/321',
  })).rejects.toThrow('SEND_OUTCOME_CONFLICT_REQUIRES_RECONCILIATION');
  expect(f.db.rows('sendQuotaReservation')).toHaveLength(1);
  expect(f.db.rows('sendQuotaReservation')[0].state).toBe('COMMITTED');
  expect(f.db.rows('accountWriteState')[0]).toMatchObject({ rolloutReady: false, nextWriteNotBefore: new Date(Date.now() + 60_000) });
});

it('requires stable author identity for an administrator to confirm an unpermitted X publication', async () => {
  const f = fixture(); await f.create('old'); const old = (await f.claim('old', 'old')).items[0];
  await f.executions.draftExposure(auth, old.executionId, 0, old.leaseToken);
  f.db.seed('user', { id: 'user', isSuperAdmin: true });
  vi.setSystemTime(new Date(sendNow.getTime() + 180_000));
  await expect(f.service.reconcile('org', 'user', old.executionId, 0, 0, {
    status: 'confirmed', eventId: 'handle-only', platformId: '321', url: 'https://x.com/alice/status/321',
    evidence: 'Checked the URL with the saved handle, without stable author ID.',
  })).rejects.toThrow('INVALID_X_DRAFT_PUBLICATION_RECEIPT');
  expect(f.db.rows('sendQuotaReservation')).toHaveLength(0);
  expect(f.db.rows('sendSegment')[0].status).toBe('PENDING');
});
it.each(['UNKNOWN'])('requires duplicate-risk acknowledgement before retrying an exposed no-permit X reply (%s)', async status => {
  const f = fixture(); await f.create('old'); const old = (await f.claim('old', 'old')).items[0];
  f.db.rows('sendExecution')[0].action = 'REPLY'; f.db.rows('sendIntent')[0].action = 'REPLY';
  f.db.rows('post')[0].source = 'engage';
  f.db.seed('engageSentReply', { id: 'reply', organizationId: 'org', projectId: 'project', postId: 'old' });
  await f.executions.draftExposure(auth, old.executionId, 0, old.leaseToken);
  if (status === 'UNKNOWN') await f.executions.outcome(auth, old.executionId, 0, old.leaseToken, { status: 'unknown', eventId: 'exposed-unknown' });
  vi.setSystemTime(new Date(sendNow.getTime() + 180_000));
  const request = { requestId: 'risk-review', expectedResolutionRevision: 0 };
  expect(await f.service.retryUnconfirmedReply('org', 'user', old.executionId, 'reply', request)).toMatchObject({ status: 'review-required' });
  expect(f.db.rows('sendIntent')[0].activeExecutionId).toBe(old.executionId);
  expect(await f.service.retryUnconfirmedReply('org', 'user', old.executionId, 'reply', { ...request, confirmDuplicateRisk: true })).toMatchObject({ status: 'requeued' });
});

it('does not repeatedly claim an uncertain Reddit Post awaiting Flair selection', async () => {
  const f = fixture(); await f.create('old');
  const old = (await f.claim('initial', 'old')).items[0];
  await f.executions.draftExposure(auth, old.executionId, 0, old.leaseToken);
  await f.executions.outcome(auth, old.executionId, 0, old.leaseToken, { status: 'unknown', eventId: 'unknown' });
  const intent = f.db.rows('sendIntent')[0];
  intent.platform = 'reddit'; intent.context = { redditFlairSelectionExecutionId: old.executionId };
  f.db.rows('post')[0].providerIdentifier = 'reddit';
  vi.setSystemTime(new Date(sendNow.getTime() + 180_000));
  await expect(f.service.rescheduleQueuedPost('org', 'old', 'user', new Date(), 0, 1, true,
    { integrationId: 'account', requestId: 'post-now' })).rejects.toThrow('REDDIT_FLAIR_OPTIONS_CHANGED');
  for (let i = 0; i < 3; i++) expect((await f.claim(`retry-poll-${i}`, 'old')).items).toEqual([]);
  expect(f.db.rows('sendExecution')).toHaveLength(1);
  expect(f.db.rows('sendIntent')[0]).toMatchObject({ status: 'RECONCILING', activeExecutionId: old.executionId });
});

it('commits a late no-permit receipt after an attended absence review', async () => {
  const f = fixture(); await f.create('old'); const old = (await f.claim('old', 'old')).items[0];
  await f.executions.draftExposure(auth, old.executionId, 0, old.leaseToken);
  await f.executions.outcome(auth, old.executionId, 0, old.leaseToken, { status: 'unknown', eventId: 'unknown' });
  vi.setSystemTime(new Date(sendNow.getTime() + 180_000));
  await f.service.reviewPostNotSent('org', 'user', old.executionId, 'old', { eventId: 'review', expectedResolutionRevision: 0, reviewedNotSent: true, draftsClosed: true });
  await expect(f.executions.outcome(auth, old.executionId, 0, old.leaseToken, { status: 'confirmed', eventId: 'late-found', platformId: '321', url: 'https://x.com/alice/status/321' }))
    .rejects.toThrow('SEND_OUTCOME_CONFLICT_REQUIRES_RECONCILIATION');
  expect(f.db.rows('sendQuotaReservation')[0].state).toBe('COMMITTED');
  expect(f.db.rows('sendQuotaBucket')[0]).toMatchObject({ confirmedUnits: 1, heldUnits: 0 });
});

it('claims explicit Post now before older ordinary work and keeps urgent requests FIFO', async () => {
 const f = fixture();
 await f.create('ordinary'); await f.create('urgent-later'); await f.create('urgent-first');
 f.db.rows('post')[1].sendTarget=withPublishNowRequestedAt(f.db.rows('post')[1].sendTarget,sendNow);
 f.db.rows('post')[2].sendTarget=withPublishNowRequestedAt(f.db.rows('post')[2].sendTarget,new Date(sendNow.getTime()-1));
 expect((await f.claim()).items[0]?.segments[0].id).toBe('urgent-first');
 f.db.rows('accountWriteState')[0].activeExecutionId = null;
 expect((await f.claim()).items[0]?.segments[0].id).toBe('urgent-later');
});
it('discovers newly prioritized work before continuing an ordinary cursor', async () => {
 const f = fixture(); await f.create('first'); await f.create('later'); await f.create('urgent');
 expect((await f.claim()).items[0]?.segments[0].id).toBe('first');
 vi.setSystemTime(new Date(sendNow.getTime()+1000));
 await f.service.rescheduleQueuedPost('org','urgent','user',new Date(),0,1,true);
 f.db.rows('accountWriteState')[0].activeExecutionId = null;
 expect((await f.claim()).items[0]?.segments[0].id).toBe('urgent');
});
it('eventually reaches eligible ordinary work after bounded scans of blocked urgent work', async () => {
 const f = fixture();
 for(let i=0;i<101;i++) {
  await f.create(`urgent-${String(i).padStart(3,'0')}`);
  Object.assign(f.db.rows('post')[i],{sendTarget:withPublishNowRequestedAt(f.db.rows('post')[i].sendTarget,sendNow),projectId:'blocked'});
 }
 await f.create('ordinary');
 f.projects.assertProjectActive.mockImplementation(async (_org, project) => {
  if(project==='blocked') throw new ForbiddenException('PROJECT_INACTIVE');
 });
 let found=(await f.claim('blocked-prefix-first')).items[0];
 if(!found) found=(await f.claim('blocked-prefix-next')).items[0];
 expect(found?.segments[0].id).toBe('ordinary');
});

it('keeps priority receipts idempotent and recovers an expired lease without duplicating its intent', async () => {
 const f=fixture(); await f.create('urgent');
 f.db.rows('post')[0].sendTarget=withPublishNowRequestedAt(f.db.rows('post')[0].sendTarget,sendNow);
 const first=(await f.executions.claim(auth, { requestId: 'first', action: 'POST', authorizationMode: 'NATIVE_FLOW_V1' })).items[0];
 expect((await f.executions.claim(auth, { requestId: 'first', action: 'POST', authorizationMode: 'NATIVE_FLOW_V1' })).items[0]?.executionId).toBe(first.executionId);
 expect((await f.claim('active')).items).toEqual([]);
 vi.setSystemTime(new Date(sendNow.getTime()+120001));
 expect(await f.executions.claim(auth, { requestId: 'first', action: 'POST', authorizationMode: 'NATIVE_FLOW_V1' })).toMatchObject({items:[],reason:'REPLAYED_EXECUTION_UNAVAILABLE'});
 const next=(await f.executions.claim(auth, { requestId: 'replacement', action: 'POST', authorizationMode: 'NATIVE_FLOW_V1' })).items[0];
 expect(next.executionId).not.toBe(first.executionId);
 expect(f.db.rows('sendIntent')).toHaveLength(1);
 expect(f.db.rows('sendExecution')[0].status).toBe('EXPIRED');
 expect(f.db.rows('sendQuotaReservation')).toHaveLength(0);
});
it('keeps targeted claims independent of the priority lane', async () => {
 const f=fixture(); await f.create('ordinary'); await f.create('urgent');
 f.db.rows('post')[1].sendTarget=withPublishNowRequestedAt(f.db.rows('post')[1].sendTarget,sendNow);
 expect((await f.claim('targeted','ordinary')).items[0]?.segments[0].id).toBe('ordinary');
 expect(f.db.rows('sendClaimCursor')).toHaveLength(0);
});
it('keeps REPLY discovery ordered by its original schedule even with a priority marker', async () => {
 const f=fixture(); await f.create('first'); await f.create('second');
 for(const row of f.db.rows('sendIntent')) row.action='REPLY';
 for(const row of f.db.rows('post')) row.settings=JSON.stringify({post:{replyToTweetId:'42'}});
 f.db.rows('post')[1].sendTarget=withPublishNowRequestedAt(f.db.rows('post')[1].sendTarget,sendNow);
 const result=await f.executions.claim(auth,{requestId:'reply',action:'REPLY'});
 expect(result.items[0]?.segments[0].id).toBe('first');
 expect(f.db.rows('sendClaimCursor').map(row=>row.action)).toEqual(['REPLY']);
});
it('continues past a rate-limited urgent platform to eligible urgent work on another platform', async () => {
 const f=fixture(); await f.create('blocked-x'); await f.create('linkedin');
 for(const row of f.db.rows('post')) row.sendTarget=withPublishNowRequestedAt(row.sendTarget,sendNow);
 const post=f.db.rows('post')[1],intent=f.db.rows('sendIntent')[1];
 Object.assign(post,{providerIdentifier:'linkedin',integrationId:'linkedin-account'});
 Object.assign(intent,{platform:'linkedin',integrationId:'linkedin-account',canonicalAccountKey:'linkedin-key',context:{...intent.context,explicitAccountSelection:'linkedin-account'},target:{id:'member',idNamespace:'linkedin.member_id'}});
 f.db.seed('integration',{...f.db.rows('integration')[0],id:'linkedin-account',providerIdentifier:'linkedin',internalId:'member',identityNamespace:'linkedin.member_id'});
 f.db.seed('integrationProject',{organizationId:'org',projectId:'project',integrationId:'linkedin-account',disabled:false});
 f.db.seed('accountWriteState',{organizationId:'org',integrationId:'linkedin-account',canonicalAccountKey:'linkedin-key',rolloutReady:true});
 f.db.seed('extensionNodeSession',{...f.db.rows('extensionNodeSession')[0],id:'linkedin-session',platform:'linkedin',integrationId:'linkedin-account',accountIdentity:{id:'member',namespace:'linkedin.member_id'}});
 f.db.rows('extensionNode')[0].capabilities.linkedin={post:true,reply:true,strictAccountVerification:true};
 f.db.rows('accountWriteState')[0].nextWriteNotBefore=new Date(Date.now()+60000);
 expect((await f.claim()).items[0]?.segments[0].id).toBe('linkedin');
 expect(f.db.rows('sendQuotaReservation')).toHaveLength(0);
});

it('rechecks recovered older urgent work before newer urgent work after a successful grant', async () => {
 const f=fixture(); await f.create('old'); await f.create('middle'); await f.create('new');
 for(const [index,row] of f.db.rows('post').entries()) row.sendTarget=withPublishNowRequestedAt(row.sendTarget,new Date(sendNow.getTime()-3+index));
 f.db.rows('post')[0].projectId='blocked'; f.db.rows('sendIntent')[0].projectId='blocked';
 f.projects.assertProjectActive.mockImplementation(async (_org, project)=>{
  if(project==='blocked') throw new ForbiddenException('PROJECT_INACTIVE');
 });
 expect((await f.claim()).items[0]?.segments[0].id).toBe('middle');
 f.db.rows('post')[0].projectId='project'; f.db.rows('sendIntent')[0].projectId='project';
 f.db.rows('accountWriteState')[0].activeExecutionId=null;
 expect((await f.claim()).items[0]?.segments[0].id).toBe('old');
});

it('applies manual Post now admission with real quota rules while retaining current account pacing and limits', async () => {
 const f=fixture(); await f.create('automatic');
 f.quotas.resolve.mockRestore();
 f.db.rows('sendIntent')[0].sendOrigin='AUTOMATION';
 expect(await f.claim('automatic-disabled')).toMatchObject({items:[],reason:'AUTOMATION_DISABLED'});
 await f.service.rescheduleQueuedPost('org','automatic','user',sendNow,0,1,true);
 f.db.rows('accountWriteState')[0].lastConfirmedAt=new Date(sendNow.getTime()-60000);
 expect(await f.claim('manual-early')).toMatchObject({items:[],reason:'ACCOUNT_COOLDOWN_ACTIVE'});
 f.db.rows('accountWriteState')[0].lastConfirmedAt=null;
 f.db.rows('accountWriteState')[0].dailyWriteLimit=0;
 expect(await f.claim('manual-full')).toMatchObject({items:[],reason:'SEND_QUOTA_EXHAUSTED'});
 expect(f.db.rows('sendExecution')).toHaveLength(0);
 f.db.rows('accountWriteState')[0].dailyWriteLimit=1;
 const item=(await f.claim('manual-due')).items[0];
 expect(item?.segments[0].id).toBe('automatic');
 await f.proof(item);
 f.db.rows('accountWriteState')[0].dailyWriteLimit=0;
 await expect(f.executions.start(auth,item.executionId,0,item.leaseToken)).rejects.toThrow('SEND_QUOTA_EXHAUSTED');
 expect(f.db.rows('sendQuotaReservation')).toHaveLength(0);
 expect(f.db.rows('sendIntent')[0].sendOrigin).toBe('AUTOMATION');
});
it('revalidates priority lane membership if scheduling changes during discovery', async () => {
 const f=fixture(); await f.create('urgent'); await f.create('ordinary');
 f.db.rows('post')[0].sendTarget=withPublishNowRequestedAt(f.db.rows('post')[0].sendTarget,sendNow);
 f.projects.assertProjectActive.mockImplementationOnce(async ()=>{
  f.db.rows('post')[0].sendTarget=withPublishNowRequestedAt(f.db.rows('post')[0].sendTarget,null);
 });
 expect((await f.claim()).items[0]?.segments[0].id).toBe('ordinary');
 expect(f.db.rows('sendExecution')).toHaveLength(1);
});

it('treats missing and malformed dispatch metadata as ordinary due work', async () => {
 const f=fixture(); await f.create('a-legacy'); await f.create('b-invalid');
 f.db.rows('post')[0].sendTarget = null;
 f.db.rows('post')[1].sendTarget = {dispatch:{mode:'now',requestedAt:'b-invalid'}};
 expect((await f.claim()).items[0]?.segments[0].id).toBe('a-legacy');
 f.db.rows('accountWriteState')[0].activeExecutionId=null;
 expect((await f.claim()).items[0]?.segments[0].id).toBe('b-invalid');
});

it('sorts the JSON priority subset before taking the discovery page', async () => {
 const f=fixture();
 for(let i=0;i<27;i++) {
  await f.create(`urgent-${String(i).padStart(2,'0')}`);
  const row=f.db.rows('post')[i];
  row.sendTarget=withPublishNowRequestedAt(row.sendTarget,new Date(sendNow.getTime()-i));
 }
 expect((await f.claim()).items[0]?.segments[0].id).toBe('urgent-26');
});

it('reads one priority snapshot for an entire polling claim across both scan lanes', async () => {
 const f=fixture();
 for(let i=0;i<101;i++) {
  await f.create(`blocked-${String(i).padStart(3,'0')}`);
  const row=f.db.rows('post')[i]; row.projectId='blocked';
  row.sendTarget=withPublishNowRequestedAt(row.sendTarget,sendNow);
 }
 await f.create('ordinary');
 f.projects.assertProjectActive.mockImplementation(async (_org,project)=>{
  if(project==='blocked') throw new ForbiddenException('PROJECT_INACTIVE');
 });
 const model=f.db.post, findMany=vi.fn(model.findMany);
 f.db.post={...model,findMany};
 expect((await f.claim('snapshot-first')).items).toEqual([]);
 const priorityReads=findMany.mock.calls.filter(([args])=>args.where?.sendTarget?.path?.[0]==='dispatch');
 expect(priorityReads).toHaveLength(1);
 expect(priorityReads[0][0]).not.toHaveProperty('take');
 expect((await f.claim('snapshot-next')).items[0]?.segments[0].id).toBe('ordinary');
});

it.each(['exposed','unknown'])('releases the account after the X preparation deadline while quarantining the original %s content', async phase => {
 const f=fixture(); await f.create('old'); await f.create('independent');
 const old=(await f.claim('old','old')).items[0];
 await f.executions.draftExposure(auth,old.executionId,0,old.leaseToken);
 expect(f.db.rows('sendExecution')[0].gapMs).toBe(60_000);
 if(phase==='unknown') await f.executions.outcome(auth,old.executionId,0,old.leaseToken,{status:'unknown',eventId:'lost'});
 const move=(offset:number)=>{
  vi.setSystemTime(new Date(sendNow.getTime()+offset));
  f.db.rows('extensionNodeSession')[0].verificationExpiresAt=new Date(Date.now()+60_000);
 };
 move(SEND_PREPARATION_LIMIT_MS-1);
 expect(await f.claim('too-early','independent')).toMatchObject({items:[],reason:'ACCOUNT_REVIEW_REQUIRED'});
 move(SEND_PREPARATION_LIMIT_MS+1);
 await f.service.rescheduleQueuedPost('org','independent','user',new Date(),0,1,true);
 expect(await f.claim('cooldown','independent')).toMatchObject({items:[],reason:'ACCOUNT_COOLDOWN_ACTIVE'});
 const cooldown=new Date(sendNow.getTime()+SEND_PREPARATION_LIMIT_MS+180_000);
 expect(f.db.rows('accountWriteState')[0]).toMatchObject({activeExecutionId:null,nextWriteNotBefore:cooldown});
 const original=f.db.rows('sendExecution').find(e=>e.id===old.executionId);
 expect(original.status).toBe('RECONCILING');
 expect(f.db.rows('sendIntent').find(i=>i.rootPostId==='old')).toMatchObject({status:'RECONCILING',activeExecutionId:old.executionId});
 expect(f.db.rows('sendSegment').find(s=>s.executionId===old.executionId).status).toBe('UNKNOWN');
 for(const key of ['authorizedAt','submitBefore','permitHash']) expect(f.db.rows('sendSegment').find(s=>s.executionId===old.executionId)[key]).toBeFalsy();
 expect(await uncertainWriterExpiredIn(f.db,original,new Date())).toBe(true);
 await expect(f.executions.renew(auth,old.executionId,old.leaseToken)).rejects.toThrow('SEND_LEASE_NOT_RENEWABLE');
 expect(await f.service.authorizeIn(f.db,original,0,{id:'123',idNamespace:'x.rest_id'},new Date())).toMatchObject({granted:false,status:'UNKNOWN'});
 expect(await f.executions.start(auth,old.executionId,0,old.leaseToken)).toMatchObject({granted:false,status:'UNKNOWN'});
 move(SEND_PREPARATION_LIMIT_MS+180_001);
 const next=(await f.claim('independent-ready','independent')).items[0];
 expect(next?.segments[0].id).toBe('independent');
 await f.proof(next);
 expect(await f.executions.start(auth,next.executionId,0,next.leaseToken)).toMatchObject({granted:true});
 expect((await f.claim('old-stays-quarantined','old')).items).toEqual([]);
 await f.executions.outcome(auth,old.executionId,0,old.leaseToken,{status:'unknown',eventId:'late-unknown'});
 expect(f.db.rows('accountWriteState')[0].activeExecutionId).toBe(next.executionId);
 await f.executions.outcome(auth,old.executionId,0,old.leaseToken,{status:'confirmed',eventId:'late-found',platformId:'321',url:'https://x.com/alice/status/321'});
 expect(f.db.rows('accountWriteState')[0].activeExecutionId).toBe(next.executionId);
 expect(f.db.rows('post').find(p=>p.id==='old').state).toBe('PUBLISHED');
});

it.each(['lease','permit'])('retains an old exposed X account while its %s is still valid at the preparation deadline', async live => {
 const f=fixture(); await f.create('old');
 const old=(await f.claim('old','old')).items[0];
 await f.executions.draftExposure(auth,old.executionId,0,old.leaseToken);
 const now=new Date(sendNow.getTime()+SEND_PREPARATION_LIMIT_MS+1);
 const execution=f.db.rows('sendExecution')[0],segment=f.db.rows('sendSegment')[0];
 if(live==='lease') execution.leaseExpiresAt=new Date(now.getTime()+60_000);
 else Object.assign(segment,{status:'AUTHORIZED',authorizedAt:sendNow,permitHash:'valid',submitBefore:new Date(now.getTime()+60_000)});
 expect((await releaseExpiredAccountWriterIn(f.db,f.db.rows('accountWriteState')[0],now)).activeExecutionId).toBe(old.executionId);
});


/** Model only the cursor CHECK; the existing harness owns transactional rollback. */
function enforceCursorActions(f: ReturnType<typeof fixture>, allowed: string[]) {
  const transact = f.db.$transaction.bind(f.db);
  vi.spyOn(f.db, '$transaction').mockImplementation((work: any, options: any) => transact(async (tx: any) => work(new Proxy(tx, {
    get(target, key) {
      if (key !== 'sendClaimCursor') return Reflect.get(target, key);
      const model = target.sendClaimCursor;
      return { ...model, create: async (args: any) => {
        if (!allowed.includes(args.data.action)) throw Object.assign(new Error('SendClaimCursor_action_check'), { code: '23514' });
        return model.create(args);
      } };
    },
  })), options));
}
function migrationCursorActions(name: string): string[] {
  const sql = readFileSync(resolve(__dirname, '../../database/prisma/migrations', name), 'utf8');
  const clause = name === 'add-send-claim-cursors.sql'
    ? sql.match(/"action" TEXT NOT NULL CHECK \("action" IN \(([^)]+)\)\)/)?.[1]
    : sql.match(/ADD CONSTRAINT "SendClaimCursor_action_check"\s+CHECK \("action" IN \(([^)]+)\)\)/)?.[1];
  expect(clause, `cursor CHECK in ${name}`).toBeTruthy();
  return [...clause!.matchAll(/'([^']+)'/g)].map(match => match[1]);
}
it('the original POST/REPLY-only cursor CHECK permits an empty automatic POST poll without a schema change', async () => {
  const f = fixture(); f.db.rows('extensionNodeSession').length = 0;
  enforceCursorActions(f, ['POST', 'REPLY']);
  expect((await f.claim('original-check')).items).toEqual([]);
  expect(f.db.rows('sendClaimCursor').map(cursor => cursor.action)).toEqual(['POST']);
  expect(f.db.rows('sendMutationReceipt')).toHaveLength(1);
  expect(f.db.rows('sendExecution')).toEqual([]);
});
it.each(['add-send-claim-cursors.sql', 'repair-send-safety-after-db-push.sql'])('unified automatic claim cursor writes satisfy unchanged %s for empty and urgent discovery', async migration => {
  const allowed = migrationCursorActions(migration);
  expect([...allowed].sort()).toEqual(['POST', 'REPLY'].sort());
  const empty = fixture(); empty.db.rows('extensionNodeSession').length = 0;
  enforceCursorActions(empty, allowed);
  expect((await empty.claim('empty-existing')).items).toEqual([]);
  expect(empty.db.rows('sendClaimCursor').map(cursor => cursor.action)).toEqual(['POST']);
  expect((await empty.executions.claim(auth, { requestId: 'reply-existing', action: 'REPLY' })).items).toEqual([]);
  expect(empty.db.rows('sendClaimCursor').map(cursor => cursor.action)).toEqual(['POST', 'REPLY']);
  const urgent = fixture(); await urgent.create('ordinary'); await urgent.create('urgent');
  urgent.db.rows('post')[1].sendTarget = withPublishNowRequestedAt(urgent.db.rows('post')[1].sendTarget, sendNow);
  enforceCursorActions(urgent, allowed);
  expect((await urgent.claim('urgent-existing')).items[0]?.segments[0].id).toBe('urgent');
  for (const cursor of [...empty.db.rows('sendClaimCursor'), ...urgent.db.rows('sendClaimCursor')]) expect(allowed).toContain(cursor.action);
});
it('an urgent priority grant leaves the existing persistent POST cursor byte-for-byte unchanged', async () => {
 const f=fixture();await f.create('first');await f.create('ordinary');await f.create('urgent');
 enforceCursorActions(f,['POST','REPLY']);
 expect((await f.claim('initial-fifo')).items[0]?.segments[0].id).toBe('first');
 const before=structuredClone(f.db.rows('sendClaimCursor'));
 vi.setSystemTime(new Date(+sendNow+1000));
 await f.service.rescheduleQueuedPost('org','urgent','user',new Date(),0,1,true);
 f.db.rows('accountWriteState')[0].activeExecutionId=null;
 expect((await f.claim('priority')).items[0]?.segments[0].id).toBe('urgent');
 expect(f.db.rows('sendClaimCursor')).toEqual(before);
});
it('the unified FIFO cursor eventually reaches urgent work beyond a permanently blocked priority prefix', async () => {
 const f=fixture();enforceCursorActions(f,['POST','REPLY']);
 for(let i=0;i<101;i++) {
  await f.create(`blocked-${String(i).padStart(3,'0')}`);
  Object.assign(f.db.rows('post')[i],{sendTarget:withPublishNowRequestedAt(f.db.rows('post')[i].sendTarget,sendNow),projectId:'blocked'});
 }
 await f.create('reachable-urgent');
 f.db.rows('post')[101].sendTarget=withPublishNowRequestedAt(f.db.rows('post')[101].sendTarget,sendNow);
 f.projects.assertProjectActive.mockImplementation(async(_org,project)=>{if(project==='blocked')throw new ForbiddenException('PROJECT_INACTIVE')});
 expect((await f.claim('bounded-first')).items).toEqual([]);
 expect((await f.claim('bounded-next')).items[0]?.segments[0].id).toBe('reachable-urgent');
 expect(f.db.rows('sendClaimCursor').map(cursor=>cursor.action)).toEqual(['POST']);
});


it.each(['POST', 'REPLY'] as const)('leaves a quota-full %s queued without creating an execution or quota reservation', async action => {
 const f=fixture(); await f.create(); f.db.rows('sendIntent')[0].action=action;
 const plan={gapMs:0,budgets:[{key:'full-quota',scope:'ACCOUNT',dimension:action==='REPLY'?'REPLY_WRITES':'PLATFORM_WRITES',limit:4,units:1,
  windowStart:new Date('2026-10-15T00:00:00Z'),windowEnd:new Date('2026-10-16T00:00:00Z'),timezone:'UTC',policyVersion:'current',accountKey:'account-key'}]};
 f.quotas.resolve.mockResolvedValue(plan);
 f.db.seed('sendQuotaBucket',{...plan.budgets[0],id:'full-quota',organizationId:'org',confirmedUnits:4,heldUnits:2});
 const original=structuredClone([f.db.rows('post'),f.db.rows('sendIntent'),f.db.rows('accountWriteState'),f.db.rows('sendQuotaBucket')]);
 const request={requestId:'quota-full',action,rootPostId:'root'};
 expect(await f.executions.claim(auth,request)).toMatchObject({items:[],reason:'SEND_QUOTA_EXHAUSTED'});
 expect([f.db.rows('post'),f.db.rows('sendIntent'),f.db.rows('accountWriteState'),f.db.rows('sendQuotaBucket')]).toEqual(original);
 expect(f.db.rows('sendExecution')).toHaveLength(0);expect(f.db.rows('sendQuotaReservation')).toHaveLength(0);
 plan.budgets[0].limit=5;
 expect(await f.executions.claim(auth,request)).toMatchObject({items:[],reason:'SEND_QUOTA_EXHAUSTED'});
 expect((await f.executions.claim(auth,{...request,requestId:'quota-restored'})).items).toHaveLength(1);
 expect(f.db.rows('sendQuotaReservation')).toHaveLength(0);
});
it('checks OPTIONAL admission against the verified actor without binding an exhausted original', async()=>{
 const f=fixture();await f.create();
 Object.assign(f.db.rows('post')[0],{integrationId:null,accountSelectionMode:'CURRENT_SESSION',accountResolution:'AWAITING_CURRENT_ACTOR'});
 Object.assign(f.db.rows('sendIntent')[0],{integrationId:null,canonicalAccountKey:null,target:null});
 f.db.seed('projectSendBinding',{organizationId:'org',projectId:'project',platform:'x',action:'POST',integrationId:'account'});
 const base={scope:'ACCOUNT',dimension:'PLATFORM_WRITES',limit:1,units:1,windowStart:new Date('2026-10-15T00:00:00Z'),windowEnd:new Date('2026-10-16T00:00:00Z'),timezone:'UTC',policyVersion:'current'};
 f.quotas.resolve.mockImplementation(async(_tx,intent)=>({gapMs:0,budgets:[{...base,key:`actor-${intent.canonicalAccountKey}`,accountKey:intent.canonicalAccountKey!}]}));
 f.db.seed('sendQuotaBucket',{...base,id:'actor-account-key',organizationId:'org',confirmedUnits:1});
 expect(await f.claim('optional-quota','root')).toMatchObject({items:[],reason:'SEND_QUOTA_EXHAUSTED'});
 expect(f.db.rows('post')[0]).toMatchObject({integrationId:null,accountSelectionMode:'CURRENT_SESSION'});
 expect(f.db.rows('sendIntent')[0]).toMatchObject({canonicalAccountKey:null,activeExecutionId:null});
 expect(f.db.rows('sendExecution')).toHaveLength(0);
});
it('keeps a full Automation reply allowance separate from a manual Post on the same account', async()=>{
 const f=fixture();await f.create('reply');await f.create('post');f.quotas.resolve.mockRestore();
 Object.assign(f.db.rows('sendIntent')[0],{action:'REPLY',sendOrigin:'AUTOMATION'});
 f.db.seed('engageConfig',{organizationId:'org',projectId:'project',metadata:{automationEnabled:true,autoReplyEnabled:true,replyPolicies:{x:{autoReplyEnabled:true,dailyReplyLimit:0,windowStart:'00:00',windowEnd:'23:59',timezone:'UTC'}}}});
 expect(await f.executions.claim(auth,{requestId:'automatic-full',action:'REPLY',rootPostId:'reply'})).toMatchObject({items:[],reason:'SEND_QUOTA_EXHAUSTED'});
 expect((await f.claim('manual-post','post')).items[0]?.segments[0].id).toBe('post');
 expect(f.db.rows('sendQuotaBucket')).toHaveLength(0);expect(f.db.rows('sendQuotaReservation')).toHaveLength(0);
});


it('continues scanning another account when the first account has no quota left', async()=>{
 const f=fixture();await f.create('full');await f.create('available');
 f.db.seed('integration',{...f.db.rows('integration')[0],id:'other',internalId:'456'});
 f.db.seed('integrationProject',{organizationId:'org',projectId:'project',integrationId:'other',disabled:false,engageEnabled:true});
 f.db.seed('accountWriteState',{id:'other-key',organizationId:'org',canonicalAccountKey:'other-key',integrationId:'other',rolloutReady:true,activeExecutionId:null});
 f.db.seed('extensionNodeSession',{...f.db.rows('extensionNodeSession')[0],id:'other-session',integrationId:'other',accountIdentity:{id:'456',namespace:'x.rest_id'}});
 Object.assign(f.db.rows('post')[1],{integrationId:'other',publishDate:new Date(+sendNow+1)});
 Object.assign(f.db.rows('sendIntent')[1],{integrationId:'other',context:{explicitAccountSelection:'other'},canonicalAccountKey:'other-key',target:{id:'456',idNamespace:'x.rest_id'}});
 f.quotas.resolve.mockImplementation(async(_tx,intent)=>({gapMs:0,budgets:[{key:`quota-${intent.canonicalAccountKey}`,scope:'ACCOUNT',dimension:'PLATFORM_WRITES',limit:1,units:1,
  windowStart:new Date('2026-10-15T00:00:00Z'),windowEnd:new Date('2026-10-16T00:00:00Z'),timezone:'UTC',policyVersion:'current',accountKey:intent.canonicalAccountKey!}]}));
 f.db.seed('sendQuotaBucket',{id:'quota-account-key',organizationId:'org',windowStart:new Date('2026-10-15T00:00:00Z'),windowEnd:new Date('2026-10-16T00:00:00Z'),confirmedUnits:1});
 vi.setSystemTime(new Date(+sendNow+2));
 expect((await f.claim('other-account')).items[0]?.segments[0].id).toBe('available');
 expect(f.db.rows('sendIntent')[0]).toMatchObject({status:'QUEUED',activeExecutionId:null});
 expect(f.db.rows('sendExecution')).toHaveLength(1);expect(f.db.rows('sendQuotaReservation')).toHaveLength(0);
});
it('keeps a live claim response recoverable when its quota fills before start',async()=>{
 const f=fixture();await f.create();const original=await f.claim('recover-original','root');
 f.db.seed('sendQuotaBucket',{id:'shared-project',organizationId:'org',windowStart:new Date('2026-10-15T00:00:00Z'),windowEnd:new Date('2026-10-16T00:00:00Z'),confirmedUnits:1});
 expect(await f.claim('recover-original','root')).toEqual(original);
 const item=original.items[0];await f.proof(item);
 await expect(f.executions.start(auth,item.executionId,0,item.leaseToken)).rejects.toThrow('SEND_QUOTA_EXHAUSTED');
 expect(f.db.rows('sendExecution')).toHaveLength(1);expect(f.db.rows('sendQuotaReservation')).toHaveLength(0);
});

it.each(['unknown', 'definitely_not_submitted'] as const)('lets independent posts use daily success quota after %s without automatically replaying the original', async outcome => {
  const f = fixture(1);
  await f.create('old'); await f.create('next');
  const old = (await f.claim('first', 'old')).items[0];
  await f.proof(old);
  await f.executions.start(auth, old.executionId, 0, old.leaseToken);
  vi.setSystemTime(new Date(sendNow.getTime() + 31_000));
  if (outcome === 'unknown') await f.executions.outcome(auth, old.executionId, 0, old.leaseToken, {
    status: 'unknown', eventId: 'original-outcome',
  });
  else await f.executions.stop(auth, old.executionId, 0, old.leaseToken, {
    eventId: 'original-stop', journalDigest: 'a'.repeat(64),
    permitHash: f.db.rows('sendSegment').find(row => row.executionId === old.executionId).permitHash,
    lastPhase: 'CANCELLED_BEFORE_SUBMIT', noPendingSubmit: true, executorStoppedAt: new Date().toISOString(),
  });
  vi.setSystemTime(new Date(sendNow.getTime() + 211_001));
  expect((await f.claim('after-outcome')).items[0]?.segments[0].id).toBe('next');
  expect((await f.claim('original-again', 'old')).items).toEqual([]);
  expect(f.db.rows('sendExecution').filter(row => row.sendIntentId === old.sendIntentId)).toHaveLength(1);
  expect(f.db.rows('sendQuotaBucket')[0].confirmedUnits).toBe(0);
  expect(f.db.rows('sendSegment').find(row => row.executionId === old.executionId).status)
    .toBe(outcome === 'unknown' ? 'UNKNOWN' : 'NOT_SUBMITTED');
});
