import { ForbiddenException } from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setupSend, sendNow } from './support/send-fixture';
import { sendBusinessSummary } from '../send-business-summary';

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(sendNow); vi.stubEnv('ACCOUNT_BOUND_SENDING_ENABLED', 'true'); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });
const request = () => ({ requestId: 'retry-one', expectedResolutionRevision: 0 });
async function uncertainPost(segmentCount = 1, reddit = false) {
 const f=setupSend(); await f.create('root','EXTENSION');
 if (reddit) { f.db.rows('post')[0].providerIdentifier = 'reddit'; f.db.rows('sendIntent')[0].platform = 'reddit'; }
 for(let index=1;index<segmentCount;index++) f.db.seed('post',{...f.db.rows('post')[0],id:`child-${index}`,
  parentPostId:index===1?'root':`child-${index-1}`,content:`thread segment ${index}`});
 const execution=await f.service.reserveApi('org','root','original',sendNow);
 await f.service.authorizeApiSegment('org',execution.id,0,{id:'123',idNamespace:'x.rest_id'},sendNow);
 await f.service.apiOutcome('org',execution.id,0,{eventId:'lost',status:'unknown',evidence:'Original network uncertainty'},sendNow);
 Object.assign(f.db.rows('sendExecution')[0],{kind:'EXTENSION',extensionNodeId:'node'});
 f.db.seed('extensionNode',{id:'node',organizationId:'org',registeredByUserId:'user'});
 vi.setSystemTime(new Date(sendNow.getTime()+180000));
 return {...f,execution};
}
const retry = (f: Awaited<ReturnType<typeof uncertainPost>>, body=request()) =>
 f.service.retryUnconfirmedPost('org','user',f.execution.id,'root',{ confirmDuplicateRisk: true, ...body });

describe('explicit account confirmation during owner retry', () => {
  async function heldRetry() {
    const f = await uncertainPost();
    await retry(f);
    f.db.rows('sendIntent')[0].context = { manualPostNow: true };
    f.db.rows('post')[0].accountResolution = 'PRESELECTION_REQUIRED';
    const review = () => f.service.postReview('org', 'user', f.execution.id, 'root');
    const submit = (changes = {}) => f.service.retryUnconfirmedPost('org', 'user', f.execution.id, 'root', {
      requestId: 'confirm-retry', expectedResolutionRevision: 1, confirmDuplicateRisk: true,
      confirmedIntegrationId: 'account', ...changes,
    });
    return { ...f, review, submit };
  }

  it('keeps a held retry inert until the owner confirms the frozen account and duplicate risk', async () => {
    const f = await heldRetry();
    const before = structuredClone(f.db.rows('sendIntent')[0]);
    const attempt = structuredClone(f.db.rows('sendExecution')[0]);
    await expect(f.review()).resolves.toMatchObject({
      canRetryUnconfirmed: true, canReviewNotSent: false, reconfirmIntegrationId: 'account', expectedResolutionRevision: 1,
    });
    expect(f.db.rows('sendIntent')[0]).toEqual(before);
    await expect(f.submit({ confirmedIntegrationId: undefined })).rejects.toThrow();
    await expect(f.submit({ confirmedIntegrationId: 'other' })).rejects.toThrow();
    await expect(f.submit({ confirmDuplicateRisk: false })).rejects.toThrow();
    expect(f.db.rows('post')[0].accountResolution).toBe('PRESELECTION_REQUIRED');
    const accepted = await f.submit();
    await expect(f.submit()).resolves.toEqual(accepted);
    await expect(f.submit({ confirmedIntegrationId: 'other' })).rejects.toThrow('SEND_RETRY_REQUEST_CONFLICT');
    expect(f.db.rows('sendIntent')[0]).toMatchObject({ id: before.id, status: 'QUEUED',
      fencingVersion: before.fencingVersion, context: { manualPostNow: true, explicitAccountSelection: 'account' } });
    expect(f.db.rows('post')[0].accountResolution).toBe('RESOLVED');
    expect(f.db.rows('sendExecution')).toEqual([attempt]);
    expect(f.db.rows('sendSegment')[0].status).toBe('UNKNOWN');
    expect(f.db.rows('sendQuotaReservation')[0].state).toBe('HELD');
    await expect(f.submit({ requestId: 'second' })).rejects.toThrow();
    await expect(f.review()).rejects.toThrow();
  });

  it.each(['fence', 'active', 'content', 'actor', 'receipt', 'inherited', 'mode', 'confirmed', 'lease', 'permit', 'late'])(
    'leaves a queued retry held after a change to %s', async kind => {
      const f = await heldRetry();
      const intent = f.db.rows('sendIntent')[0], post = f.db.rows('post')[0];
      if (kind === 'fence') intent.fencingVersion++;
      if (kind === 'active') intent.activeExecutionId = 'other';
      if (kind === 'content') post.content = 'edited';
      if (kind === 'actor') intent.target.id = '456';
      if (kind === 'receipt') f.db.rows('sendMutationReceipt').length = 0;
      if (kind === 'inherited') post.accountSelectionMode = 'INHERIT';
      if (kind === 'mode') f.db.rows('settings')[0].value = { mode: 'AUTONOMOUS', revision: 2 };
      if (kind === 'confirmed') f.db.rows('sendSegment')[0].status = 'CONFIRMED';
      if (kind === 'lease') f.db.rows('sendExecution')[0].leaseExpiresAt = new Date(Date.now() + 60000);
      if (kind === 'permit') f.db.rows('sendSegment')[0].submitBefore = new Date(Date.now() + 60000);
      if (kind === 'late') intent.status = 'RECONCILING';
      await expect(f.submit()).rejects.toThrow();
      expect(f.db.rows('post')[0].accountResolution).toBe('PRESELECTION_REQUIRED');
      expect(f.db.rows('sendExecution')).toHaveLength(1);
    });

  it('requires confirmation before requeue when the mode changed after a legacy explicit Post', async () => {
    const f = await uncertainPost();
    f.db.rows('sendIntent')[0].context = { manualPostNow: true };
    f.db.rows('sendExecution')[0].context = { manualPostNow: true };
    f.db.rows('settings')[0].updatedAt = new Date();
    await expect(f.service.postReview('org', 'user', f.execution.id, 'root')).resolves.toMatchObject({
      reconfirmIntegrationId: 'account', canRetryUnconfirmed: true,
    });
    await expect(retry(f)).rejects.toThrow('SEND_BINDING_RECONFIRMATION_REQUIRED');
    expect(f.db.rows('sendIntent')[0].status).toBe('RECONCILING');
    await f.service.retryUnconfirmedPost('org', 'user', f.execution.id, 'root', {
      ...request(), confirmDuplicateRisk: true, confirmedIntegrationId: 'account',
    });
    expect(f.db.rows('sendIntent')[0]).toMatchObject({
      status: 'QUEUED', context: { explicitAccountSelection: 'account', manualPostNow: true },
    });
    expect(f.db.rows('sendExecution')[0].status).toBe('RETRY_REQUESTED');
  });
});

describe('single browser publication receipts', () => {
  it.each(['POST', 'REPLY'])('settles a %s with its verified link and no invented ID', async action => {
    const f = await uncertainPost();
    const execution = f.db.rows('sendExecution')[0];
    execution.action = action;
    const url = `https://www.quora.com/${'long-question-'.repeat(22)}answer/Alice`;
    const event = { eventId: 'link-only', status: 'confirmed' as const, url };
    const submit = (body: typeof event) => f.db.$transaction((tx: any) => f.service.outcomeIn(tx, execution, 0, body, new Date()));
    const result = await submit(event);
    await expect(submit(event)).resolves.toEqual(result);
    expect(f.db.rows('sendSegment')[0]).toMatchObject({ status: 'CONFIRMED', result: event });
    expect(f.db.rows('post')[0]).toMatchObject({ state: 'PUBLISHED', releaseId: null, releaseURL: url });
    expect(f.db.rows('sendIntent')[0].status).toBe('SUCCEEDED');
    expect(f.db.rows('sendQuotaBucket')[0].confirmedUnits).toBe(1);
    await expect(submit({ ...event, eventId: 'other-link', url: url + '-different' })).resolves.toMatchObject({ conflict: true });
  });

  it.each([false, true])('enriches the same receipt without settling quota again (ID first: %s)', async idFirst => {
    const f = await uncertainPost();
    const execution = f.db.rows('sendExecution')[0];
    const url = 'https://www.quora.com/Some-Post';
    const platformId = 'native-123';
    const first = { eventId: 'original-id', status: 'confirmed' as const, ...(idFirst ? { platformId } : { url }) };
    const submit = (body: typeof first) =>
      f.db.$transaction((tx: any) => f.service.outcomeIn(tx, execution, 0, body, new Date()));
    await submit(first);
    const originalDate = f.db.rows('post')[0].publishDate;
    await submit({ eventId: 'enrichment', status: 'confirmed', platformId, url });
    await submit(first);
    expect(f.db.rows('post')[0]).toMatchObject({ state: 'PUBLISHED', releaseId: platformId, releaseURL: url, publishDate: originalDate });
    expect(f.db.rows('sendSegment')[0].result).toMatchObject({ eventId: first.eventId, platformId, url });
    expect(f.db.rows('sendQuotaBucket')[0].confirmedUnits).toBe(1);
    expect(f.db.rows('sendOutcomeEvent').find(event => event.eventId === first.eventId)?.evidence).toEqual(first);
  });

  it('still requires a native ID for a thread segment', async () => {
    const f = await uncertainPost(2);
    const execution = f.db.rows('sendExecution')[0];
    await expect(f.db.$transaction((tx: any) => f.service.outcomeIn(tx, execution, 0,
      { eventId: 'thread-without-id', status: 'confirmed', url: 'https://x.com/alice/status/1' }, new Date())))
      .rejects.toThrow('PLATFORM_RESULT_REQUIRED');
    expect(f.db.rows('sendSegment')[0].status).toBe('UNKNOWN');
  });
});

describe('manual Post Now selects the current sending account', () => {
  async function selectCurrentAccount(block?: 'claimed' | 'published') {
    const f = await uncertainPost();
    const currentAccount = { id: '456', idNamespace: 'x.rest_id', handle: 'current' };
    f.db.seed('userOrganization', { organizationId: 'org', userId: 'current-user', disabled: false });
    f.bindings.resolveForEnqueueInTransaction.mockResolvedValueOnce({
      integrationId: 'current-account', providerIdentifier: 'x', bindingSource: 'EXPLICIT',
      bindingRevision: null, canonicalAccountKey: 'current-account-key', targetAccount: currentAccount,
    });
    f.policies.snapshotInTransaction.mockImplementation(async (_tx, user) => ({
      policyRevision: 0, preferenceRevision: 0, requirePreselectedAccount: true, policyOwnerUserId: user,
    }));
    if (block === 'claimed') f.db.rows('sendExecution')[0].leaseExpiresAt = new Date(Date.now() + 60_000);
    if (block === 'published') f.db.rows('sendSegment')[0].status = 'CONFIRMED';
    const submit = () => f.service.rescheduleQueuedPost('org', 'root', 'current-user', new Date(), 0, 1, true,
      { integrationId: 'current-account', requestId: 'switch-original', reviewedExecutionId: f.execution.id });
    return { ...f, currentAccount, submit };
  }

  it.each([undefined, 'older-attempt'])('requires the current reviewed execution for account-selected Post Now (%s)', async reviewedExecutionId => {
    const f = await selectCurrentAccount();
    await expect(f.service.rescheduleQueuedPost('org', 'root', 'current-user', new Date(), 0, 1, true,
      { integrationId: 'current-account', requestId: 'unreviewed', reviewedExecutionId }))
      .rejects.toThrow('SEND_DUPLICATE_RISK_CONFIRMATION_REQUIRED');
    expect(f.db.rows('sendExecution')[0].status).toBe('RECONCILING');
  });

  it('cannot change accounts or edit to bypass a saved publication clue', async () => {
    const f = await selectCurrentAccount();
    const segment = f.db.rows('sendSegment')[0];
    segment.result = { ...segment.result, url: 'https://x.com/alice/status/123' };
    await expect(f.submit()).rejects.toThrow('SEND_PUBLICATION_REVIEW_REQUIRED');
    const body = { requestId: 'edit-with-evidence', projectId: 'project', type: 'now', date: new Date().toISOString(),
      posts: [{ integration: { id: 'current-account' }, providerIdentifier: 'x', publishMethod: 'extension',
        expectedRouteRevision: 0, expectedContentRevision: 1, reviewedExecutionId: f.execution.id,
        value: [{ id: 'root', content: 'changed', image: [] as unknown[] }] }] };
    Object.assign(f.policies, { lockSystemInTransaction: f.policies.getSystem });
    const write = vi.fn();
    await expect(f.service.editUnsentPost('org', 'current-user', body as any, write))
      .rejects.toThrow('SEND_PUBLICATION_REVIEW_REQUIRED');
    expect(write).not.toHaveBeenCalled();
    expect(f.db.rows('post')[0]).toMatchObject({ integrationId: 'account', content: 'hello' });
    expect(f.db.rows('sendExecution')[0].status).toBe('RECONCILING');
  });

  it('updates the original Post and intent in place after the previous claim expires', async () => {
    const f = await selectCurrentAccount();
    const accepted = await f.submit();
    expect(accepted).toMatchObject({
      id: 'root', sendIntentId: f.execution.sendIntentId, integrationId: 'current-account',
      routeRevision: 1, contentRevision: 1, state: 'QUEUE',
      sendTarget: { ...f.currentAccount, dispatch: { mode: 'now', requestedAt: new Date().toISOString() } },
    });
    expect(f.db.rows('post')).toHaveLength(1);
    expect(f.db.rows('sendIntent')).toHaveLength(1);
    expect(f.db.rows('sendIntent')[0]).toMatchObject({
      status: 'QUEUED', activeExecutionId: null, integrationId: 'current-account', policySnapshot: { policyOwnerUserId: 'current-user' },
    });
    expect(f.db.rows('sendExecution')[0]).toMatchObject({ status: 'RETRY_REQUESTED', integrationId: 'account' });
    expect(f.db.rows('sendSegment')[0].status).toBe('UNKNOWN');
    expect(f.db.rows('sendQuotaReservation')[0].state).toBe('HELD');
    await expect(f.submit()).resolves.toMatchObject({ id: 'root', routeRevision: 1 });
  });

  it('accepts the original editor payload through POST /posts using the same recovery rules', async () => {
    const f = await selectCurrentAccount();
    const { PostsRepository } = await import('../../database/prisma/posts/posts.repository');
    const { PostsService } = await import('../../database/prisma/posts/posts.service');
    const { SendModeService } = await import('../send-mode.service');
    const repo = new PostsRepository({model:f.db} as any,{} as any,{} as any,{model:f.db} as any,{model:f.db} as any,{} as any,{model:f.db} as any,new SendModeService(f.db));
    const service = new PostsService(repo,{} as any,{} as any,{} as any,{} as any,{} as any,{} as any,{} as any,{} as any,{} as any);
    Object.assign(service, { _sendCoordinator: f.service });
    Object.assign(f.policies, { lockSystemInTransaction: f.policies.getSystem });
    vi.spyOn(service, 'isControlled').mockResolvedValue(true);
    const payload = { requestId: 'edit-original', projectId: 'project', type: 'now', date: new Date().toISOString(), shortLink: false, tags: [],
      posts: [{ integration: { id: 'current-account' }, providerIdentifier: 'x', publishMethod: 'extension',
        expectedRouteRevision: 0, expectedContentRevision: 1, reviewedExecutionId: f.execution.id, settings: { __type: 'x' },
        value: [{ id: 'root', content: 'updated current content', image: [] }] }] } as const;
    const submit = () => service.createPost('org', structuredClone(payload) as any, 'current-user');
    await expect(submit()).resolves.toMatchObject([{
      postId: 'root', integration: 'current-account', state: 'QUEUE',
      sending: { sendIntentId: f.execution.sendIntentId, routeRevision: 1, contentRevision: 2 },
    }]);
    await expect(submit()).resolves.toMatchObject([{ postId: 'root', sending: { routeRevision: 1, contentRevision: 2 } }]);
    expect(f.db.rows('post')).toHaveLength(1);
    expect(f.db.rows('post')[0]).toMatchObject({ id: 'root', content: 'updated current content' });
    expect(f.db.rows('sendIntent')).toHaveLength(1);
    expect(f.db.rows('sendExecution')[0].payload[0].content).toBe('hello');
  });

  it.each(['claimed', 'published'] as const)('does not change a %s original', async block => {
    const f = await selectCurrentAccount(block);
    await expect(f.submit()).rejects.toThrow();
    expect(f.db.rows('post')[0]).toMatchObject({ id: 'root', integrationId: 'account', routeRevision: 0 });
    expect(f.db.rows('sendMutationReceipt')).toHaveLength(0);
  });
});

describe('Reddit Flair selection before requeue', () => {
 it('does not allow an edited Post Now to bypass a required Flair selection', async () => {
  const f = await uncertainPost(1, true);
  f.db.rows('sendIntent')[0].context = { redditFlairSelectionExecutionId: f.execution.id };
  Object.assign(f.policies, { lockSystemInTransaction: f.policies.getSystem });
  const body = { requestId:'edit-flair', projectId:'project', type:'now', posts:[{ expectedRouteRevision:0, expectedContentRevision:1, value:[{id:'root'}] }] };
  const write = vi.fn(async (tx:any) => [await tx.post.findUnique({where:{id:'root'}})]);
  await expect(f.service.editUnsentPost('org','user',body as any,write)).rejects.toThrow('REDDIT_FLAIR_OPTIONS_CHANGED');
  expect(write).not.toHaveBeenCalled();
  expect(f.db.rows('sendIntent')[0]).toMatchObject({status:'RECONCILING', activeExecutionId:f.execution.id});
 });

 it('preserves the uncertain execution when Post Now needs a new Flair', async () => {
  const f = await uncertainPost(1, true);
  f.db.rows('sendIntent')[0].context = { redditFlairSelectionExecutionId: f.execution.id };
  await expect(f.service.rescheduleQueuedPost('org','root','user',new Date(),0,1,true,
    { integrationId: 'account', requestId: 'post-now' })).rejects.toThrow('REDDIT_FLAIR_OPTIONS_CHANGED');
  expect(f.db.rows('sendIntent')[0]).toMatchObject({ status: 'RECONCILING', activeExecutionId: f.execution.id });
  expect(f.db.rows('sendExecution')[0].status).toBe('RECONCILING');
  expect(f.db.rows('sendSegment')[0].status).toBe('UNKNOWN');
 });
 it('keeps the original recovery available when separately reviewing absence', async () => {
  const f = await uncertainPost(1, true);
  f.db.rows('sendIntent')[0].context = { redditFlairSelectionExecutionId: f.execution.id };
  await expect(f.service.reviewPostNotSent('org','user',f.execution.id,'root',
   { eventId: 'review', expectedResolutionRevision: 0, reviewedNotSent: true, draftsClosed: true })).rejects.toThrow('REDDIT_FLAIR_OPTIONS_CHANGED');
  expect(f.db.rows('sendIntent')[0]).toMatchObject({ status: 'RECONCILING', activeExecutionId: f.execution.id });
 });
});

describe('owner-requested retry of an uncertain original post',()=>{
 it('does not apply the Reddit Flair selection marker to another platform', async () => {
  const f = await uncertainPost();
  f.db.rows('sendIntent')[0].context = { redditFlairSelectionExecutionId: f.execution.id };
  await expect(retry(f)).resolves.toMatchObject({ status: 'QUEUED' });
  expect(f.db.rows('sendSegment')[0].status).toBe('UNKNOWN');
 });
 it('requeues the original intent while preserving unknown evidence and all held quota',async()=>{
  const f=await uncertainPost(); const evidence=structuredClone(f.db.rows('sendSegment')[0].result);
  expect(await f.service.postReview('org','user',f.execution.id,'root')).toMatchObject({canRetryUnconfirmed:true});
  expect(await retry(f)).toEqual({sendIntentId:f.execution.sendIntentId,status:'QUEUED'});
  expect(f.db.rows('sendExecution')[0]).toMatchObject({status:'RETRY_REQUESTED',resolutionRevision:1});
  expect(f.db.rows('sendIntent')[0]).toMatchObject({status:'QUEUED',activeExecutionId:null,fencingVersion:2});
  expect(f.db.rows('sendSegment')[0]).toMatchObject({status:'UNKNOWN',result:evidence});
  expect(f.db.rows('sendQuotaReservation')[0].state).toBe('HELD');
  expect(f.db.rows('sendQuotaBucket')[0]).toMatchObject({heldUnits:1,confirmedUnits:0});
  expect(f.db.rows('accountWriteState')[0].activeExecutionId).toBe(null);
  const summary=sendBusinessSummary(f.db.rows('post')[0],f.db.rows('sendIntent')[0],f.db.rows('sendExecution'),f.db.rows('sendSegment'),null,true);
  expect(summary.status).toBe('QUEUED'); expect(summary.execution).toBe(null);
 });
 it('adds existing Post Now priority to the same original atomically only for an explicit Post Now', async () => {
  const f = await uncertainPost(2);
  const intent = f.db.rows('sendIntent')[0];
  intent.sendOrigin = 'AUTOMATION';
  intent.context = { source: 'original' };
  const [root, child] = f.db.rows('post');
  const target = { id: '123', idNamespace: 'x.rest_id' };
  root.sendTarget = target;
  child.sendTarget = target;
  const body = { ...request(), type: 'now' as const };
  const result = await retry(f, body);
  const requestedAt = new Date().toISOString();

  expect(result).toEqual({ sendIntentId: f.execution.sendIntentId, status: 'QUEUED' });
  expect(f.db.rows('post')[0]).toMatchObject({ id: 'root', state: 'QUEUE', sendTarget: { ...target, dispatch: { mode: 'now', requestedAt } } });
  expect(f.db.rows('post')[1].sendTarget).toEqual(target);
  expect(f.db.rows('sendIntent')[0]).toMatchObject({ sendOrigin: 'AUTOMATION', context: { source: 'original', manualPostNow: true } });
  expect(f.db.rows('sendSegment')[0].status).toBe('UNKNOWN');
  await expect(retry(f, body)).resolves.toEqual(result);
  await expect(retry(f, request())).rejects.toThrow('SEND_RETRY_REQUEST_CONFLICT');
 });

 it('replays a stable request after a newer claim without requeueing or revoking the newer owner',async()=>{
  const f=await uncertainPost(); const result=await retry(f);
  const newer=await f.service.reserveApi('org','root','newer',new Date());
  expect(await retry(f)).toEqual(result);
  expect(f.db.rows('sendIntent')[0]).toMatchObject({status:'RESERVED',activeExecutionId:newer.id});
  expect(f.db.rows('sendMutationReceipt').filter(r=>r.operation.startsWith('owner-send-retry:'))).toHaveLength(1);
  await expect(retry(f,{requestId:'retry-one',expectedResolutionRevision:1})).rejects.toThrow('SEND_RETRY_REQUEST_CONFLICT');
  await expect(retry(f,{requestId:'retry-two',expectedResolutionRevision:0})).rejects.toThrow();
 });
 it('lets later definitely-unsent failures retry without archived uncertainty blocking them',async()=>{
  const f=await uncertainPost(); await retry(f);
  const newer=await f.service.reserveApi('org','root','newer',new Date());
  await f.service.apiOutcome('org',newer.id,0,{eventId:'stopped',status:'definitely_not_submitted',stopped:true,evidence:'No composer opened'},new Date());
  await expect(f.service.retry('org','root','user')).resolves.toMatchObject({status:'QUEUED'});
  expect(f.db.rows('sendSegment')[0].status).toBe('UNKNOWN');
  expect(f.db.rows('sendQuotaBucket')[0].heldUnits).toBe(1);
 });
 it.each(['tenant','owner','member','project','revision','lease','permit','confirmed','partial','writer','rollout','mode','switch'])('rejects unsafe %s without releasing quota',async kind=>{
  const f=await uncertainPost();
  if(kind==='owner'){f.db.rows('sendIntent')[0].policySnapshot.policyOwnerUserId='other';f.db.rows('extensionNode')[0].registeredByUserId='other';}
  if(kind==='member')f.db.rows('userOrganization')[0].disabled=true;
  if(kind==='project')f.projects.assertProjectActive.mockRejectedValue(new Error('PROJECT_INACTIVE'));
  if(kind==='revision')f.db.rows('sendExecution')[0].resolutionRevision=1;
  if(kind==='lease')f.db.rows('sendExecution')[0].leaseExpiresAt=new Date(Date.now()+1000);
  if(kind==='permit')f.db.rows('sendSegment')[0].submitBefore=new Date(Date.now()+1000);
  if(kind==='confirmed')f.db.rows('sendSegment')[0].status='CONFIRMED';
  if(kind==='partial')f.db.rows('sendIntent')[0].hasConfirmedSegments=true;
  if(kind==='writer')f.db.rows('accountWriteState')[0].activeExecutionId='other';
  if(kind==='rollout')f.db.rows('accountWriteState')[0].rolloutReady=false;
  if(kind==='mode')f.db.rows('settings')[0].value={mode:'AUTONOMOUS',revision:2};
  if(kind==='switch')vi.stubEnv('ACCOUNT_BOUND_SENDING_ENABLED','false');
  await expect(f.service.retryUnconfirmedPost(kind==='tenant'?'other':'org','user',f.execution.id,'root',request())).rejects.toThrow();
  expect(f.db.rows('sendQuotaReservation')[0].state).toBe('HELD');
  expect(f.db.rows('sendIntent')[0].activeExecutionId).toBe(f.execution.id);
 });
 it.each(['confirmed','unknown'] as const)('quarantines both the superseded attempt and newer writer on late %s evidence',async status=>{
  const f=await uncertainPost(); await retry(f);
  const newer=await f.service.reserveApi('org','root','newer',new Date());
  const event={eventId:'late',status,...(status==='confirmed'?{platformId:'old-post',url:'https://x.com/alice/status/old-post'}:{}),evidence:'Late original receipt'};
  const result=await f.db.$transaction((tx:any)=>f.service.outcomeIn(tx,f.db.rows('sendExecution').find(e=>e.id===f.execution.id),0,event,new Date()));
  expect(result.conflict).toBe(true);
  expect(f.db.rows('sendExecution').find(e=>e.id===newer.id).status).toBe('RECONCILING');
  expect(f.db.rows('accountWriteState')[0].rolloutReady).toBe(false);
  expect(f.db.rows('sendIntent')[0]).toMatchObject({status:'RECONCILING',activeExecutionId:newer.id});
  expect(f.db.rows('sendSegment')[0].result).toMatchObject({status,...(status==='confirmed'?{platformId:'old-post'}:{})});
  expect(f.db.rows('sendQuotaReservation')[0].state).toBe(status==='confirmed'?'COMMITTED':'HELD');
 });
 it('does not let a stale negative reconciliation reset the newer intent or release its owner',async()=>{
  const f=await uncertainPost();await retry(f);const newer=await f.service.reserveApi('org','root','newer',new Date());
  await expect(f.db.$transaction((tx:any)=>f.service.outcomeIn(tx,f.db.rows('sendExecution').find(e=>e.id===f.execution.id),0,{eventId:'late-negative',status:'definitely_not_submitted',stopped:true,evidence:'Old stop'},new Date()))).rejects.toThrow('SUPERSEDED_SEND_REQUIRES_RECONCILIATION');
  expect(f.db.rows('sendIntent')[0]).toMatchObject({activeExecutionId:newer.id,status:'RESERVED'});
  expect(f.db.rows('sendQuotaReservation')[0].state).toBe('HELD');
 });
});


it('supersedes an offline exposed draft without inventing an unknown or a negative outcome',async()=>{
 const f=await uncertainPost();
 f.db.rows('sendSegment')[0].status='PENDING';
 f.db.rows('sendSegment')[0].result={status:'draft_exposed'};
 f.db.rows('sendSegment')[0].authorizedAt=null;f.db.rows('sendSegment')[0].submitBefore=null;f.db.rows('sendSegment')[0].permitHash=null;
 f.db.rows('sendExecution')[0].status='SENDING';f.db.rows('sendIntent')[0].status='SENDING';
 f.db.rows('sendQuotaReservation').splice(0);f.db.rows('sendQuotaBucket').splice(0);
 await retry(f);
 expect(f.db.rows('sendSegment')[0]).toMatchObject({status:'PENDING',result:{status:'draft_exposed'}});
 const result=await f.db.$transaction((tx:any)=>f.service.outcomeIn(tx,f.db.rows('sendExecution')[0],0,{eventId:'manual-submit',status:'confirmed',platformId:'manually-posted'},new Date()));
 expect(result.conflict).toBe(true);
 expect(f.db.rows('sendSegment')[0]).toMatchObject({status:'CONFIRMED',result:{platformId:'manually-posted'}});
});
it.each(['mode','rollout','project','switch'])('does not advertise owner retry when %s is unavailable',async kind=>{
 const f=await uncertainPost();
 if(kind==='mode')f.db.rows('settings')[0].value={mode:'AUTONOMOUS',revision:2};
 if(kind==='rollout')f.db.rows('accountWriteState')[0].rolloutReady=false;
 if(kind==='project')f.projects.assertProjectActive.mockRejectedValue(new Error('PROJECT_INACTIVE'));
 if(kind==='switch')vi.stubEnv('ACCOUNT_BOUND_SENDING_ENABLED','false');
 expect(await f.service.postReview('org','user',f.execution.id,'root')).toMatchObject({canRetryUnconfirmed:false});
});
it('does not charge old uncertainty as success during explicit owner retry and still fences its executor',async()=>{
 const f=await uncertainPost();await retry(f);
 const newer=await f.service.reserveApi('org','root','newer',new Date());
 await expect(f.service.authorizeApiSegment('org',newer.id,0,{id:'123',idNamespace:'x.rest_id'},new Date())).resolves.toMatchObject({granted:true});
 const result=await f.db.$transaction((tx:any)=>f.service.authorizeIn(tx,f.db.rows('sendExecution').find(e=>e.id===f.execution.id),0,{id:'123',idNamespace:'x.rest_id'},new Date()));
 expect(result).toEqual({granted:false,status:'UNKNOWN'});
 expect(f.db.rows('sendIntent')[0].activeExecutionId).toBe(newer.id);
 expect(f.db.rows('sendQuotaBucket')[0].heldUnits).toBe(2);
});
it('accepts the original node owner and rejects threads or a changed original root',async()=>{
 const f=await uncertainPost();f.db.rows('sendIntent')[0].policySnapshot.policyOwnerUserId='scheduler';
 await expect(retry(f)).resolves.toMatchObject({status:'QUEUED'});
 for(const kind of ['thread','root']){
  const next=await uncertainPost();
  if(kind==='thread')next.db.seed('sendSegment',{...next.db.rows('sendSegment')[0],id:'child',segmentIndex:1});
  else next.db.rows('post')[0].sendIntentId='other';
  await expect(retry(next)).rejects.toThrow('SEND_POST_REVIEW_NOT_SETTLED');
 }
});

it('deduplicates concurrent clicks and preserves a newer published identity on late confirmation',async()=>{
 const f=await uncertainPost();const results=await Promise.all([retry(f),retry(f)]);
 expect(results[0]).toEqual(results[1]);expect(f.db.rows('sendMutationReceipt')).toHaveLength(1);
 const newer=await f.service.reserveApi('org','root','newer',new Date());
 Object.assign(f.db.rows('sendExecution').find(e=>e.id===newer.id),{status:'SUCCEEDED'});
 Object.assign(f.db.rows('sendIntent')[0],{status:'SUCCEEDED',activeExecutionId:null,hasConfirmedSegments:true});
 Object.assign(f.db.rows('sendSegment').find(s=>s.executionId===newer.id),{status:'CONFIRMED',result:{status:'confirmed',platformId:'newer-post'}});
 Object.assign(f.db.rows('post')[0],{state:'PUBLISHED',releaseId:'newer-post',releaseURL:'https://x.com/alice/status/newer-post'});
 const event={eventId:'late-duplicate',status:'confirmed' as const,platformId:'older-post'};
 const result=await f.db.$transaction((tx:any)=>f.service.outcomeIn(tx,f.db.rows('sendExecution').find(e=>e.id===f.execution.id),0,event,new Date()));
 expect(result.conflict).toBe(true);expect(f.db.rows('post')[0].releaseId).toBe('newer-post');
 expect(f.db.rows('sendSegment').find(s=>s.executionId===f.execution.id).result.platformId).toBe('older-post');
 expect(f.db.rows('sendQuotaBucket')[0]).toMatchObject({heldUnits:0,confirmedUnits:1});
 await f.db.$transaction((tx:any)=>f.service.outcomeIn(tx,f.db.rows('sendExecution').find(e=>e.id===f.execution.id),0,event,new Date()));
 expect(f.db.rows('sendQuotaBucket')[0]).toMatchObject({heldUnits:0,confirmedUnits:1});
});
it.each([{requestId:'',expectedResolutionRevision:0},{requestId:'x',expectedResolutionRevision:-1},{requestId:'x',expectedResolutionRevision:0.5}])('rejects a malformed retry request',async body=>{
 const f=await uncertainPost();await expect(retry(f,body)).rejects.toThrow('INVALID_SEND_RETRY_REQUEST');
 expect(f.db.rows('sendIntent')[0].activeExecutionId).toBe(f.execution.id);
});

describe('owner retry of a saved reply', () => {
  async function uncertainReply(unpermitted = false) {
    const f = await uncertainPost();
    Object.assign(f.db.rows('post')[0], { source: 'engage' });
    Object.assign(f.db.rows('sendIntent')[0], { action: 'REPLY' });
    Object.assign(f.db.rows('sendExecution')[0], { action: 'REPLY' });
    f.db.seed('engageSentReply', { id: 'reply', organizationId: 'org', projectId: 'project', postId: 'root' });
    if (unpermitted) {
      Object.assign(f.db.rows('sendSegment')[0], { authorizedAt: null, submitBefore: null, permitHash: null });
      f.db.rows('sendQuotaReservation').splice(0);
      f.db.rows('sendQuotaBucket').splice(0);
    }
    return f;
  }

  it('requeues the X reply on a different browser without a submission permit', async () => {
    const f = await uncertainReply(true);
    const result = await f.service.retryUnconfirmedReply('org', 'user', f.execution.id, 'reply', { ...request(), confirmDuplicateRisk: true });
    expect(result).toMatchObject({ status: 'requeued' });
    expect(f.db.rows('sendIntent')[0]).toMatchObject({ status: 'QUEUED', activeExecutionId: null });
    expect(f.db.rows('sendExecution')[0]).toMatchObject({ status: 'RETRY_REQUESTED' });
    expect(await f.service.retryUnconfirmedReply('org', 'user', f.execution.id, 'reply', { ...request(), confirmDuplicateRisk: true })).toEqual(result);
  });



  it('uses manual admission for user-approved automation retries, including already requeued replies', async () => {
    const f = await uncertainReply();
    const intent = f.db.rows('sendIntent')[0];
    intent.sendOrigin = 'AUTOMATION';
    const originalContext = f.db.rows('sendExecution')[0].context;
    const resolve = vi.mocked(f.quotas.resolve);
    const plan = await f.quotas.resolve(f.db as any, intent, f.db.rows('accountWriteState')[0], 0, new Date());
    resolve.mockImplementation(async (_tx, effective) => {
      if (effective.sendOrigin === 'AUTOMATION') throw new ForbiddenException('PROJECT_REPLY_INTERVAL');
      return { ...plan, budgets: [] };
    });
    const reply = f.db.rows('post')[0];
    const session = { integrationId: 'account', verificationStatus: 'VERIFIED',
      verificationExpiresAt: new Date(Date.now() + 60000), accountIdentity: { id: '123', namespace: 'x.rest_id' } } as any;
    await f.service.retryUnconfirmedReply('org', 'user', f.execution.id, 'reply',
      { ...request(), confirmDuplicateRisk: true });
    // Simulate the missing manual retry marker while keeping separate account selection evidence.
    f.db.rows('sendIntent')[0].context = { explicitAccountSelection: 'account' };
    expect(await f.service.claimabilityReasonIn(f.db as any, 'org', reply, session, 'REPLY', new Date())).toBeNull();
    const next = await f.service.reserveApi('org', 'root', 'manual-retry', new Date());
    expect(next.context).toMatchObject({ manualReplyRetry: true });
    expect(f.db.rows('sendIntent')[0].sendOrigin).toBe('AUTOMATION');
    expect(f.db.rows('sendExecution')[0].context).toEqual(originalContext);
    expect((await f.service.authorizeApiSegment('org', next.id, 0, { id: '123', idNamespace: 'x.rest_id' }, new Date())).granted)
      .toBe(true);
  });

  it('marks an explicit retry of a definitively failed automatic reply as manual', async () => {
    const f = await uncertainReply();
    Object.assign(f.db.rows('sendIntent')[0], { sendOrigin: 'AUTOMATION', status: 'FAILED_FINAL',
      activeExecutionId: null, context: { matchedKeywords: ['agents'] } });
    f.db.rows('sendExecution')[0].status = 'FAILED_FINAL';
    f.db.rows('sendSegment')[0].status = 'NOT_SUBMITTED';
    f.db.rows('post')[0].state = 'ERROR';
    await f.service.retry('org', 'root', 'user');
    expect(f.db.rows('sendIntent')[0]).toMatchObject({ status: 'QUEUED', sendOrigin: 'AUTOMATION',
      context: { manualReplyRetry: true, matchedKeywords: ['agents'] } });
  });

  it('blocks reserving or authorizing a reply that already has a published receipt', async () => {
    const f = await uncertainReply(true);
    await f.service.retryUnconfirmedReply('org', 'user', f.execution.id, 'reply', { ...request(), confirmDuplicateRisk: true });
    const next = await f.service.reserveApi('org', 'root', 'manual-retry', new Date());
    f.db.rows('post')[0].releaseURL = 'https://x.com/alice/status/321';
    await expect(f.service.authorizeApiSegment('org', next.id, 0, { id: '123', idNamespace: 'x.rest_id' }, new Date()))
      .rejects.toThrow('CONTENT_ALREADY_SUBMITTED');
    Object.assign(f.db.rows('sendIntent')[0], { status: 'QUEUED', activeExecutionId: null });
    await expect(f.service.reserveApi('org', 'root', 'another-retry', new Date())).rejects.toThrow('CONTENT_NOT_SENDABLE');
    expect(f.db.rows('sendExecution')).toHaveLength(2);
  });

  it('returns duplicate-risk review without writing or locking send settings', async () => {
    const f = await uncertainReply();
    const lock = vi.spyOn(f.service, 'assertControlledIn');
    await expect(f.service.retryUnconfirmedReply('org', 'user', f.execution.id, 'reply', request()))
      .resolves.toMatchObject({ status: 'review-required' });
    expect(lock).not.toHaveBeenCalled();
    expect(f.db.rows('sendMutationReceipt')).toHaveLength(0);
  });

  it('checks project activation before acquiring the send settings lock', async () => {
    const f = await uncertainReply(true);
    const lock = vi.spyOn(f.service, 'assertControlledIn');
    f.projects.assertProjectActive.mockRejectedValue(new Error('PROJECT_INACTIVE'));
    await expect(f.service.retryUnconfirmedReply('org', 'user', f.execution.id, 'reply', request()))
      .rejects.toThrow('PROJECT_INACTIVE');
    expect(lock).not.toHaveBeenCalled();
  });

  it('backs off and requeues once after transient serialization conflicts', async () => {
    const f = await uncertainReply(true);
    const conflict = Object.assign(new Error('Serialization conflict'), { code: 'P2034' });
    const lock = vi.spyOn(f.service, 'assertControlledIn')
      .mockRejectedValueOnce(conflict).mockRejectedValueOnce(conflict);
    const retry = f.service.retryUnconfirmedReply('org', 'user', f.execution.id, 'reply', { ...request(), confirmDuplicateRisk: true });
    const result = expect(retry).resolves.toEqual({ status: 'requeued' });
    await vi.advanceTimersByTimeAsync(0);
    expect(lock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    await result;
    expect(lock).toHaveBeenCalledTimes(3);
    expect(f.db.rows('sendMutationReceipt')).toHaveLength(1);
  });

  it('returns HTTP 409 after the serialization retry budget is exhausted', async () => {
    const f = await uncertainReply(true);
    const lock = vi.spyOn(f.service, 'assertControlledIn')
      .mockRejectedValue(Object.assign(new Error('Serialization conflict'), { code: 'P2034' }));
    const retry = f.service.retryUnconfirmedReply('org', 'user', f.execution.id, 'reply', { ...request(), confirmDuplicateRisk: true });
    await Promise.all([
      expect(retry).rejects.toMatchObject({ status: 409, response: { code: 'SEND_RETRY_BUSY' } }),
      vi.advanceTimersByTimeAsync(1000),
    ]);
    expect(lock).toHaveBeenCalledTimes(4);
    expect(f.db.rows('sendIntent')[0]).toMatchObject({ status: 'RECONCILING', activeExecutionId: f.execution.id });
    expect(f.db.rows('sendMutationReceipt')).toHaveLength(0);
  });

  it('requires consent for a stopped reply that had a permit', async () => {
    const f = await uncertainReply();
    expect(await f.service.retryUnconfirmedReply('org', 'user', f.execution.id, 'reply', request()))
      .toMatchObject({ status: 'review-required' });
    expect(f.db.rows('sendIntent')[0].status).toBe('RECONCILING');
    expect(await f.service.retryUnconfirmedReply('org', 'user', f.execution.id, 'reply',
      { ...request(), confirmDuplicateRisk: true })).toMatchObject({ status: 'requeued' });
    expect(f.db.rows('sendQuotaReservation')[0].state).toBe('HELD');
  });

  it('leaves a live reply alone and returns the link when already published', async () => {
    const f = await uncertainReply();
    f.db.rows('sendExecution')[0].leaseExpiresAt = new Date(Date.now() + 60_000);
    expect(await f.service.retryUnconfirmedReply('org', 'user', f.execution.id, 'reply',
      { ...request(), confirmDuplicateRisk: true })).toMatchObject({ status: 'waiting' });
    expect(f.db.rows('sendIntent')[0].activeExecutionId).toBe(f.execution.id);
    const url = 'https://x.com/alice/status/321';
    Object.assign(f.db.rows('post')[0], { state: 'PUBLISHED', releaseURL: url, releaseId: '321' });
    expect(await f.service.retryUnconfirmedReply('org', 'user', f.execution.id, 'reply', request()))
      .toEqual({ status: 'published', url });
    expect(f.db.rows('sendMutationReceipt')).toHaveLength(0);
  });

  it('rejects a mismatched reply ID and a user outside the original owner scope', async () => {
    const f = await uncertainReply(true);
    await expect(f.service.retryUnconfirmedReply('org', 'user', f.execution.id, 'other', request())).rejects.toThrow();
    f.db.rows('sendIntent')[0].policySnapshot.policyOwnerUserId = 'other';
    f.db.rows('extensionNode')[0].registeredByUserId = 'other';
    await expect(f.service.retryUnconfirmedReply('org', 'user', f.execution.id, 'reply', request())).rejects.toThrow();
    expect(f.db.rows('sendIntent')[0].status).toBe('RECONCILING');
  });
});


describe('owner retry of a zero-confirmed thread', () => {
 it('requeues all four original posts while preserving the unknown root, trailing pending segments and held quota', async () => {
  const f=await uncertainPost(4);
  const evidence=structuredClone(f.db.rows('sendSegment'));
  expect(await f.service.postReview('org','user',f.execution.id,'root')).toMatchObject({canRetryUnconfirmed:true,canReviewNotSent:false});
  expect(await retry(f)).toEqual({sendIntentId:f.execution.sendIntentId,status:'QUEUED'});
  expect(f.db.rows('sendSegment')).toEqual(evidence);
  expect(f.db.rows('post').every(p=>p.state==='QUEUE'&&p.sendIntentId===f.execution.sendIntentId)).toBe(true);
  expect(f.db.rows('sendExecution')[0]).toMatchObject({status:'RETRY_REQUESTED',resolutionRevision:1});
  expect(f.db.rows('sendQuotaReservation')[0].state).toBe('HELD');
  const next=await f.service.reserveApi('org','root','new-thread',new Date());
  expect(next.payload.map(p=>p.id)).toEqual(['root','child-1','child-2','child-3']);
  expect(await retry(f)).toEqual({sendIntentId:f.execution.sendIntentId,status:'QUEUED'});
  expect(f.db.rows('sendIntent')[0].activeExecutionId).toBe(next.id);
  await expect(f.service.authorizeApiSegment('org',next.id,0,{id:'123',idNamespace:'x.rest_id'},new Date())).resolves.toMatchObject({granted:true});
 });
 it.each(['confirmed-child','historical-confirmation','child-release','live-child-permit','authorized-child','missing-segment','duplicate-payload','changed-child','foreign-child','reply-thread'])('rejects unsafe %s without superseding evidence', async kind => {
  const f=await uncertainPost(4);const segments=f.db.rows('sendSegment');const child=segments[1];
  if(kind==='confirmed-child')child.status='CONFIRMED';
  if(kind==='historical-confirmation') {f.db.seed('sendExecution',{...f.db.rows('sendExecution')[0],id:'prior'});f.db.seed('sendSegment',{...child,id:'prior-segment',executionId:'prior',status:'CONFIRMED'});}
  if(kind==='child-release')f.db.rows('post')[1].releaseId='already-posted';
  if(kind==='live-child-permit')Object.assign(child,{status:'UNKNOWN',authorizedAt:new Date(),submitBefore:new Date(Date.now()+60000),permitHash:'child-permit',result:{status:'unknown'}});
  if(kind==='authorized-child')Object.assign(child,{status:'AUTHORIZED',authorizedAt:new Date(),submitBefore:new Date(Date.now()-1000),permitHash:'child-permit'});
  if(kind==='missing-segment')segments.splice(2,1);
  if(kind==='duplicate-payload')f.db.rows('sendExecution')[0].payload[1].id='root';
  if(kind==='changed-child')f.db.rows('post')[1].content='changed after execution';
  if(kind==='foreign-child')f.db.rows('post')[1].integrationId='another-account';
  if(kind==='reply-thread') {f.db.rows('sendExecution')[0].action='REPLY';f.db.rows('sendIntent')[0].action='REPLY';}
  await expect(f.service.postReview('org','user',f.execution.id,'root')).rejects.toThrow();
  await expect(retry(f)).rejects.toThrow();
  expect(f.db.rows('sendIntent')[0]).toMatchObject({status:'RECONCILING',activeExecutionId:f.execution.id});
  expect(f.db.rows('sendQuotaReservation')[0].state).toBe('HELD');
 });
 it('does not let legacy single-segment absence attestation clear a whole thread', async () => {
  const f=await uncertainPost(4);
  await expect(f.service.reviewPostNotSent('org','user',f.execution.id,'root', {eventId:'review',expectedResolutionRevision:0,reviewedNotSent:true,draftsClosed:true})).rejects.toThrow('SEND_POST_REVIEW_NOT_SETTLED');
  expect(f.db.rows('sendSegment')[0].status).toBe('UNKNOWN');
  expect(f.db.rows('sendQuotaReservation')[0].state).toBe('HELD');
 });
 it('fences a newer thread claim when an original positive result arrives late', async () => {
  const f=await uncertainPost(4);await retry(f);const next=await f.service.reserveApi('org','root','next-thread',new Date());
  const old=f.db.rows('sendExecution').find(e=>e.id===f.execution.id);
  const result=await f.db.$transaction((tx:any)=>f.service.outcomeIn(tx,old,0,{eventId:'late-root',status:'confirmed',platformId:'old-root',url:'https://x.com/alice/status/old-root'},new Date()));
  expect(result.conflict).toBe(true);
  expect(f.db.rows('sendExecution').find(e=>e.id===next.id).status).toBe('RECONCILING');
  expect(f.db.rows('accountWriteState')[0].rolloutReady).toBe(false);
  expect(f.db.rows('sendSegment').find(s=>s.executionId===f.execution.id&&s.segmentIndex===0).status).toBe('CONFIRMED');
 });
});

describe('Reddit owner recovery with a selected flair', () => {
  it('updates the original post in the existing atomic edit transaction and preserves uncertain evidence', async () => {
    const f = setupSend();
    await f.create('root', 'EXTENSION');
    const original = f.db.rows('post')[0];
    const intent = f.db.rows('sendIntent')[0];
    const originalSettings = { __type: 'reddit', subreddit: [{ value: { subreddit: 'test', title: 'Original title', type: 'self', is_flair_required: false } }] };
    original.providerIdentifier = 'reddit';
    original.settings = JSON.stringify(originalSettings);
    intent.platform = 'reddit';
    const execution = await f.service.reserveApi('org', 'root', 'original-reddit', sendNow);
    await f.service.authorizeApiSegment('org', execution.id, 0, { id: '123', idNamespace: 'x.rest_id' }, sendNow);
    await f.service.apiOutcome('org', execution.id, 0, { eventId: 'lost-reddit', status: 'unknown', evidence: 'Unknown outcome' }, sendNow);
    Object.assign(f.db.rows('sendExecution')[0], { kind: 'EXTENSION', extensionNodeId: 'node' });
    f.db.seed('extensionNode', { id: 'node', organizationId: 'org', registeredByUserId: 'user' });
    vi.setSystemTime(new Date(sendNow.getTime() + 180000));
    f.bindings.resolveForEnqueueInTransaction.mockResolvedValueOnce({ integrationId: 'account', providerIdentifier: 'reddit', bindingSource: 'EXPLICIT', bindingRevision: null, canonicalAccountKey: 'account-key', targetAccount: { id: '123', idNamespace: 'x.rest_id' } });
    Object.assign(f.policies, { lockSystemInTransaction: f.policies.getSystem });
    const savedSettings = { ...originalSettings, subreddit: [{ value: { ...originalSettings.subreddit[0].value, flairLabel: 'Discussion', flairRequired: true } }] };
    const body = { requestId: 'reddit-retry', projectId: 'project', type: 'now', date: new Date().toISOString(), shortLink: false, tags: [], posts: [{ integration: { id: 'account' }, providerIdentifier: 'reddit', publishMethod: 'extension', expectedRouteRevision: 0, expectedContentRevision: 1, reviewedExecutionId: execution.id, settings: savedSettings, value: [{ id: 'root', content: 'hello', image: [] }] }] } as const;
    const originalSnapshot = structuredClone(f.db.rows('sendExecution')[0].payload);
    const result = await f.service.editUnsentPost('org', 'user', body as any, async (tx: any) => {
      await tx.post.update({ where: { id: 'root' }, data: { settings: JSON.stringify(savedSettings) } });
      return [await tx.post.findUniqueOrThrow({ where: { id: 'root' } })];
    });
    expect(result).toMatchObject({ postId: 'root', state: 'QUEUE' });
    expect(JSON.parse(f.db.rows('post')[0].settings).subreddit[0].value.flairLabel).toBe('Discussion');
    expect(f.db.rows('sendExecution')[0]).toMatchObject({ status: 'RETRY_REQUESTED', payload: originalSnapshot });
    expect(f.db.rows('sendSegment')[0].status).toBe('UNKNOWN');
    expect(f.db.rows('sendIntent')[0]).toMatchObject({ status: 'QUEUED', activeExecutionId: null });
  });
});

describe('user-selected Reddit flair during uncertain owner retry', () => {
  async function fixture(savedName?: string, beforeSubmit = false, flat = false) {
    const f = setupSend();
    await f.create('root', 'EXTENSION');
    const post = f.db.rows('post')[0];
    post.providerIdentifier = 'reddit';
    const value = { subreddit: 'test', title: 'Title', type: 'self', is_flair_required: false,
      ...(savedName ? { flair: { id: '', name: savedName } } : {}) };
    post.settings = JSON.stringify({ __type: 'reddit', ...(flat ? value : { subreddit: [{ value }] }) });
    f.db.rows('sendIntent')[0].platform = 'reddit';
    const execution = await f.service.reserveApi('org', 'root', 'reddit-original', sendNow);
    if (!beforeSubmit) {
      await f.service.authorizeApiSegment('org', execution.id, 0, { id: '123', idNamespace: 'x.rest_id' }, sendNow);
      await f.service.apiOutcome('org', execution.id, 0, { eventId: 'unknown-reddit', status: 'unknown', evidence: 'Unknown' }, sendNow);
    }
    Object.assign(f.db.rows('sendExecution')[0], { kind: 'EXTENSION', extensionNodeId: 'node' });
    f.db.seed('extensionNode', { id: 'node', organizationId: 'org', registeredByUserId: 'user' });
    if (!beforeSubmit) vi.setSystemTime(new Date(sendNow.getTime() + 180000));
    const observedAt = new Date().toISOString();
    f.db.seed('engageTrackedAccount', { id: 'channel', organizationId: 'org', platform: 'reddit', username: 'test', metadata: { reddit: {
      flairs: [{ label: 'Discussion' }, { label: 'Question' }], flairTemplates: [{ id: 'new-id', label: 'Discussion' }, { id: 'question-id', label: 'Question' }], flairsObservedAt: observedAt, flairRequired: true, flairRequiredObservedAt: observedAt,
    } } });
    const body = { requestId: 'flair-retry', expectedResolutionRevision: 0, redditFlair: { subreddit: 'test', flairLabel: 'Discussion', flairRequired: true, reviewedNotSent: true as const } };
    return { ...f, execution, body, submit: () => f.service.retryUnconfirmedPost('org', 'user', execution.id, 'root', body) };
  }
  it('advertises the Reddit Flair retry contract only for a Reddit review', async () => {
    const f = await fixture();
    expect(await f.service.postReview('org', 'user', f.execution.id, 'root')).toMatchObject({ supportsRedditFlairRetry: true });
    const other = await uncertainPost();
    expect(await other.service.postReview('org', 'user', other.execution.id, 'root')).not.toHaveProperty('supportsRedditFlairRetry');
  });
  it('atomically preserves content and original evidence, and replays the same request without a second enqueue', async () => {
    const f = await fixture();
    const before = structuredClone(f.db.rows('post')[0]);
    const originalPayload = structuredClone(f.db.rows('sendExecution')[0].payload);
    const result = await f.submit();
    expect(result).toMatchObject({ status: 'QUEUED' });
    const post = f.db.rows('post')[0];
    expect(post).toMatchObject({ id: before.id, content: before.content, image: before.image, contentRevision: before.contentRevision + 1 });
    expect(JSON.parse(post.settings).subreddit[0].value).toMatchObject({ subreddit: 'test', title: 'Title', flairLabel: 'Discussion', flairRequired: true });
    expect(f.db.rows('sendIntent')[0].contentRevision).toBe(post.contentRevision);
    expect(f.db.rows('sendExecution')[0]).toMatchObject({ status: 'RETRY_REQUESTED', payload: originalPayload });
    expect(f.db.rows('sendSegment')[0].status).toBe('UNKNOWN');
    expect(await f.submit()).toEqual(result);
    expect(f.db.rows('sendMutationReceipt').filter(row => row.operation.startsWith('owner-send-retry:'))).toHaveLength(1);
  });
  it.each(['owner', 'lease', 'permit', 'confirmed', 'selected', 'changed-options', 'missing-channel', 'wrong-community', 'required', 'stale', 'other-platform'] as const)(
    'does not modify or queue when %s', async scenario => {
      const f = await fixture();
      const post = f.db.rows('post')[0];
      if (scenario === 'owner') { f.db.rows('sendIntent')[0].policySnapshot.policyOwnerUserId = 'other'; f.db.rows('extensionNode')[0].registeredByUserId = 'other'; }
      if (scenario === 'lease') f.db.rows('sendExecution')[0].leaseExpiresAt = new Date(Date.now() + 1000);
      if (scenario === 'permit') f.db.rows('sendSegment')[0].submitBefore = new Date(Date.now() + 1000);
      if (scenario === 'confirmed') f.db.rows('sendSegment')[0].status = 'CONFIRMED';
      if (scenario === 'selected') { const settings = JSON.parse(post.settings); settings.subreddit[0].value.flairLabel = 'Question'; post.settings = JSON.stringify(settings); }
      if (scenario === 'changed-options') f.db.rows('engageTrackedAccount')[0].metadata.reddit.flairs = [{ label: 'Question' }];
      if (scenario === 'missing-channel') f.db.rows('engageTrackedAccount')[0].username = 'other';
      if (scenario === 'wrong-community') f.body.redditFlair.subreddit = 'different';
      if (scenario === 'required') (f.body.redditFlair as any).flairLabel = null;
      if (scenario === 'stale') f.db.rows('engageTrackedAccount')[0].metadata.reddit.flairsObservedAt = '2000-01-01T00:00:00Z';
      if (scenario === 'other-platform') f.db.rows('sendExecution')[0].platform = 'x';
      const before = structuredClone(post);
      await expect(f.submit()).rejects.toThrow();
      expect(f.db.rows('post')[0]).toEqual(before);
      expect(f.db.rows('sendIntent')[0].activeExecutionId).toBe(f.execution.id);
    },
  );
  it('updates a previously saved Flair after explicit selection with the original snapshot', async () => {
    const f = await fixture('Discussion');
    Object.assign(f.body.redditFlair, { flairId: 'new-id', expectedFlair: { id: '', name: 'Discussion', label: '' } });
    await f.submit();
    const value = JSON.parse(f.db.rows('post')[0].settings).subreddit[0].value;
    expect(value.flair).toEqual({ id: 'new-id', name: 'Discussion' });
    expect(value.flairLabel).toBe('Discussion');
    expect(f.db.rows('sendIntent')[0].contentRevision).toBe(f.db.rows('post')[0].contentRevision);
  });
  it.each(['changed-snapshot', 'missing-id', 'confirmed', 'stale-options'] as const)('never replaces or queues a saved Flair when %s', async scenario => {
    const f = await fixture('Discussion');
    Object.assign(f.body.redditFlair, { flairId: scenario === 'missing-id' ? '' : 'new-id',
      expectedFlair: { id: '', name: scenario === 'changed-snapshot' ? 'Another' : 'Discussion', label: '' } });
    if (scenario === 'confirmed') f.db.rows('sendSegment')[0].status = 'CONFIRMED';
    if (scenario === 'stale-options') { const reddit = f.db.rows('engageTrackedAccount')[0].metadata.reddit; reddit.flairs = [{ label: 'Question' }]; delete reddit.flairTemplates; }
    const before = structuredClone(f.db.rows('post')[0]);
    await expect(f.submit()).rejects.toThrow();
    expect(f.db.rows('post')[0]).toEqual(before);
    expect(f.db.rows('sendIntent')[0].activeExecutionId).toBe(f.execution.id);
  });
  it('validates an attended selection by current ID when labels are identical', async () => {
    const f = await fixture('Discussion');
    const reddit = f.db.rows('engageTrackedAccount')[0].metadata.reddit;
    reddit.flairs = [];
    reddit.flairTemplates = [{ id: 'new-id', label: 'Discussion' }, { id: 'another-id', label: 'Discussion' }];
    Object.assign(f.body.redditFlair, { flairId: 'new-id', expectedFlair: { id: '', name: 'Discussion', label: '' } });
    await f.submit();
    expect(JSON.parse(f.db.rows('post')[0].settings).subreddit[0].value.flair).toEqual({ id: 'new-id', name: 'Discussion' });
  });
  it('records an explicitly requested Flair reselection without queuing the original', async () => {
    const f = await fixture('Discussion');
    Object.assign(f.body.redditFlair, { flairId: 'new-id', selectionRequired: true, expectedFlair: { id: '', name: 'Discussion', label: '' } });
    const before = structuredClone(f.db.rows('post')[0]);
    await expect(f.submit()).rejects.toThrow('REDDIT_FLAIR_OPTIONS_CHANGED');
    expect(f.db.rows('post')[0]).toEqual(before);
    expect(f.db.rows('sendIntent')[0]).toMatchObject({ status:'RECONCILING', activeExecutionId:f.execution.id,
      context: { redditFlairSelectionExecutionId:f.execution.id } });
    expect(f.db.rows('sendMutationReceipt')).toHaveLength(0);
  });
  it.each([undefined, 'Discussion'])('accepts the original flat Reddit target in the existing selection notice and retry (saved: %s)', async savedName => {
    const f = await fixture(savedName, false, true);
    const post = f.db.rows('post')[0];
    const originalSettings = post.settings;
    Object.assign(f.body.redditFlair, { flairLabel: null, selectionRequired: true, expectedFlair: { id: '', name: savedName ?? '', label: '' } });
    await expect(f.submit()).rejects.toThrow('REDDIT_FLAIR_OPTIONS_CHANGED');
    expect(post.settings).toBe(originalSettings);
    Object.assign(f.body, { requestId: 'flat-reddit-choice', expectedResolutionRevision: f.db.rows('sendExecution')[0].resolutionRevision });
    Object.assign(f.body.redditFlair, { flairLabel: 'Discussion', flairId: 'new-id', selectionConfirmed: true, selectionRequired: false });
    const result = await f.submit();
    expect(result).toMatchObject({ status: 'QUEUED' });
    expect(JSON.parse(f.db.rows('post')[0].settings)).toMatchObject({
      subreddit: 'test', title: 'Title', flair: { id: 'new-id', name: 'Discussion' }, flairSelectionConfirmed: true,
    });
    expect(f.db.rows('sendSegment')[0].status).toBe('UNKNOWN');
    await expect(f.submit()).resolves.toEqual(result);
    expect(f.db.rows('sendMutationReceipt')).toHaveLength(1);
  });

  it('parks a Reddit preflight stop for immediate Flair selection without requeueing it', async () => {
    const f = await fixture(undefined, true);
    const original = f.db.rows('sendExecution')[0];
    const receipt = { eventId: 'flair-preflight-stop', status: 'definitely_not_submitted' as const,
      stopped: true, evidence: 'Preparation stopped before authorization',
      failureCode: 'CONTROLLED_REDDIT_FLAIR_SELECTION_REQUIRED' as const };
    const stop = () => f.db.$transaction((tx: any) => f.service.outcomeIn(tx, original, 0, receipt, new Date()));
    await stop();
    await stop();
    expect(original.leaseExpiresAt.getTime()).toBeGreaterThan(Date.now());
    expect(f.db.rows('sendIntent')[0]).toMatchObject({ status: 'FAILED_FINAL', activeExecutionId: null,
      context: { redditFlairSelectionExecutionId: original.id } });
    expect(f.db.rows('sendSegment')[0]).toMatchObject({ status: 'NOT_SUBMITTED', result: receipt });
    expect(f.db.rows('accountWriteState')[0].activeExecutionId).toBeNull();
    await expect(f.service.postReview('org', 'user', original.id, 'root')).resolves.toMatchObject({ canRetryUnconfirmed: true });
    await expect(f.submit()).rejects.toThrow('REDDIT_FLAIR_OPTIONS_CHANGED');
    Object.assign(f.body.redditFlair, { flairId: 'new-id', expectedFlair: { id: '', name: '', label: '' }, selectionConfirmed: true });
    const queued = await f.submit();
    expect(queued).toMatchObject({ status: 'QUEUED' });
    // The same request must replay its receipt even after the marker was cleared.
    await expect(f.submit()).resolves.toEqual(queued);
    expect(f.db.rows('sendSegment')[0].status).toBe('NOT_SUBMITTED');
    expect(f.db.rows('sendMutationReceipt')).toHaveLength(1);
  });
  it.each([true, false])('requeues one explicitly reviewed unmonitored Reddit post (preflight stop: %s)', async beforeSubmit => {
    const f = await fixture(undefined, beforeSubmit);
    const original = f.db.rows('sendExecution')[0];
    f.db.rows('engageTrackedAccount')[0].organizationId = 'other-org';
    if (beforeSubmit) {
      await f.db.$transaction((tx: any) => f.service.outcomeIn(tx, original, 0, {
        eventId: 'flair-stop', status: 'definitely_not_submitted', stopped: true,
        evidence: 'Stopped before authorization', failureCode: 'CONTROLLED_REDDIT_FLAIR_SELECTION_REQUIRED',
      }, new Date()));
    }
    const originalReceipt = structuredClone(f.db.rows('sendSegment')[0]);
    Object.assign(f.body.redditFlair, { flairId: 'new-id', selectionConfirmed: true,
      expectedFlair: { id: '', name: '', label: '' } });
    const accepted = await f.submit();
    expect(accepted).toMatchObject({ status: 'QUEUED' });
    await expect(f.submit()).resolves.toEqual(accepted);
    expect(f.db.rows('sendIntent')[0]).toMatchObject({ status: 'QUEUED', activeExecutionId: null });
    expect(JSON.parse(f.db.rows('post')[0].settings).subreddit[0].value).toMatchObject({
      flair: { id: 'new-id', name: 'Discussion' }, flairSelectionConfirmed: true,
    });
    expect(f.db.rows('sendSegment')[0]).toEqual(originalReceipt);
    expect(f.db.rows('sendMutationReceipt').filter(row => row.operation.startsWith('owner-send-retry:'))).toHaveLength(1);
    expect(f.db.rows('engageTrackedAccount')).toHaveLength(1);
  });
  it('allows an explicitly confirmed empty choice for an optional unmonitored Reddit community', async () => {
    const f = await fixture();
    f.db.rows('engageTrackedAccount')[0].username = 'other';
    Object.assign(f.body.redditFlair, { flairRequired: false, flairLabel: null, selectionConfirmed: true,
      expectedFlair: { id: '', name: '', label: '' } });
    await expect(f.submit()).resolves.toMatchObject({ status: 'QUEUED' });
    expect(JSON.parse(f.db.rows('post')[0].settings).subreddit[0].value).not.toHaveProperty('flair');
  });
  it.each(['unconfirmed', 'missing-id', 'required-empty', 'changed-snapshot', 'another-account', 'confirmed'] as const)(
    'keeps an unmonitored Reddit retry out of the queue when %s', async scenario => {
      const f = await fixture();
      f.db.rows('engageTrackedAccount')[0].username = 'other';
      Object.assign(f.body.redditFlair, { flairId: 'new-id', selectionConfirmed: true,
        expectedFlair: { id: '', name: '', label: '' } });
      if (scenario === 'unconfirmed') delete (f.body.redditFlair as { selectionConfirmed?: true }).selectionConfirmed;
      if (scenario === 'missing-id') delete (f.body.redditFlair as { flairId?: string }).flairId;
      if (scenario === 'required-empty') Object.assign(f.body.redditFlair, { flairLabel: null, flairId: undefined });
      if (scenario === 'changed-snapshot') Object.assign(f.body.redditFlair, { expectedFlair: { id: 'old', name: 'Other', label: '' } });
      if (scenario === 'another-account') {
        f.db.rows('sendIntent')[0].policySnapshot.policyOwnerUserId = 'other';
        f.db.rows('extensionNode')[0].registeredByUserId = 'other';
      }
      if (scenario === 'confirmed') f.db.rows('sendSegment')[0].status = 'CONFIRMED';
      const before = structuredClone(f.db.rows('post')[0]);
      await expect(f.submit()).rejects.toThrow();
      expect(f.db.rows('post')[0]).toEqual(before);
      expect(f.db.rows('sendMutationReceipt')).toHaveLength(0);
    },
  );

  it('records a deferred selection requirement after the original stop arrives first', async () => {
    const f = await fixture('Discussion');
    await f.db.$transaction((tx:any) => f.service.outcomeIn(tx, f.db.rows('sendExecution')[0], 0,
      { eventId:'late-stop-first', status:'definitely_not_submitted', stopped:true, evidence:'Stopped before submission' }, new Date()));
    expect(await f.service.postReview('org','user',f.execution.id,'root')).toMatchObject({ supportsRedditFlairSelectionNotice:true, canRetryUnconfirmed:false });
    Object.assign(f.body.redditFlair,{flairLabel:null,selectionRequired:true,expectedFlair:{id:'',name:'Discussion',label:''}});
    await expect(f.submit()).rejects.toThrow('REDDIT_FLAIR_OPTIONS_CHANGED');
    expect(f.db.rows('sendIntent')[0]).toMatchObject({status:'FAILED_FINAL',activeExecutionId:null,context:{redditFlairSelectionExecutionId:f.execution.id}});
    expect(f.db.rows('sendSegment')[0].status).toBe('NOT_SUBMITTED');
    expect(f.db.rows('sendMutationReceipt')).toHaveLength(0);
  });
  it('allows an attended Flair choice after a late stopped receipt settles the original', async () => {
    const f = await fixture('Discussion');
    const intent = f.db.rows('sendIntent')[0];
    intent.context = { redditFlairSelectionExecutionId:f.execution.id };
    await f.db.$transaction((tx:any) => f.service.outcomeIn(tx, f.db.rows('sendExecution')[0], 0,
      { eventId:'late-stop', status:'definitely_not_submitted', stopped:true, evidence:'Stopped before submission' }, new Date()));
    expect(intent.status).toBe('FAILED_FINAL');
    expect(sendBusinessSummary(f.db.rows('post')[0], intent, f.db.rows('sendExecution'), f.db.rows('sendSegment'), null, true))
      .toMatchObject({ status:'FAILED_FINAL', redditFlairSelectionRequired:true, execution:{ id:f.execution.id } });
    expect(await f.service.postReview('org','user',f.execution.id,'root')).toMatchObject({ canRetryUnconfirmed:true });
    await expect(f.service.retryUnconfirmedPost('org','user',f.execution.id,'root',
      { requestId:'without-choice', expectedResolutionRevision:0 })).rejects.toThrow('REDDIT_FLAIR_OPTIONS_CHANGED');
    Object.assign(f.body.redditFlair, { flairId:'new-id', expectedFlair:{id:'',name:'Discussion',label:''}, selectionConfirmed:true });
    await expect(f.submit()).resolves.toMatchObject({ status:'QUEUED' });
    await expect(f.submit()).resolves.toMatchObject({ status:'QUEUED' });
    expect(f.db.rows('sendMutationReceipt').filter(row => row.operation.startsWith('owner-send-retry:'))).toHaveLength(1);
    expect(f.db.rows('sendIntent')[0].context?.redditFlairSelectionExecutionId).toBeUndefined();
    expect(f.db.rows('sendSegment')[0].status).toBe('NOT_SUBMITTED');
  });
  it('persists explicit Flair selection after a changed snapshot until an attended retry succeeds', async () => {
    const f = await fixture('Discussion');
    const reddit = f.db.rows('engageTrackedAccount')[0].metadata.reddit;
    delete reddit.flairTemplates;
    Object.assign(f.body.redditFlair, { flairId: 'new-id', expectedFlair: { id: '', name: 'Discussion', label: '' } });
    const account = structuredClone(f.db.rows('accountWriteState')[0]);
    const post = structuredClone(f.db.rows('post')[0]);
    await expect(f.submit()).rejects.toThrow('REDDIT_FLAIR_OPTIONS_CHANGED');
    expect(f.db.rows('accountWriteState')[0]).toEqual(account);
    expect(f.db.rows('post')[0]).toEqual(post);
    expect(f.db.rows('sendIntent')[0].context).toMatchObject({ redditFlairSelectionExecutionId: f.execution.id });
    reddit.flairTemplates = [{ id: 'new-id', label: 'Discussion' }];
    await expect(f.submit()).rejects.toThrow('REDDIT_FLAIR_OPTIONS_CHANGED');
    expect(f.db.rows('sendIntent')[0].activeExecutionId).toBe(f.execution.id);
    Object.assign(f.body.redditFlair, { selectionConfirmed: true });
    await expect(f.submit()).resolves.toMatchObject({ status: 'QUEUED' });
    expect(f.db.rows('sendIntent')[0].context?.redditFlairSelectionExecutionId).toBeUndefined();
    expect(f.db.rows('sendSegment')[0].status).toBe('UNKNOWN');
  });
  it('cannot bypass a persisted Flair selection requirement using an ordinary Retry', async () => {
    const f = await fixture('Discussion');
    delete f.db.rows('engageTrackedAccount')[0].metadata.reddit.flairTemplates;
    Object.assign(f.body.redditFlair, { flairId: 'new-id', expectedFlair: { id: '', name: 'Discussion', label: '' } });
    await expect(f.submit()).rejects.toThrow('REDDIT_FLAIR_OPTIONS_CHANGED');
    await expect(f.service.retryUnconfirmedPost('org', 'user', f.execution.id, 'root', { requestId: 'plain-retry', expectedResolutionRevision: 0 })).rejects.toThrow('REDDIT_FLAIR_OPTIONS_CHANGED');
    expect(f.db.rows('sendIntent')[0].activeExecutionId).toBe(f.execution.id);
    expect(f.db.rows('sendSegment')[0].status).toBe('UNKNOWN');
  });
  it('leaves legacy label-only Flair retries without a new persistent requirement', async () => {
    const f = await fixture();
    f.db.rows('engageTrackedAccount')[0].metadata.reddit.flairs = [{ label: 'Question' }];
    await expect(f.submit()).rejects.toThrow('REDDIT_FLAIR_OPTIONS_CHANGED');
    expect(f.db.rows('sendIntent')[0].context?.redditFlairSelectionExecutionId).toBeUndefined();
  });
  it('does not queue an ID-based retry when another observation clears the template snapshot', async () => {
    const f = await fixture('Discussion');
    const reddit = f.db.rows('engageTrackedAccount')[0].metadata.reddit;
    delete reddit.flairTemplates;
    Object.assign(f.body.redditFlair, { flairId: 'old-id', expectedFlair: { id: '', name: 'Discussion', label: '' } });
    const before = structuredClone(f.db.rows('post')[0]);
    await expect(f.submit()).rejects.toThrow('REDDIT_FLAIR_OPTIONS_CHANGED');
    expect(f.db.rows('post')[0]).toEqual(before);
    expect(f.db.rows('sendIntent')[0].activeExecutionId).toBe(f.execution.id);
    expect(f.db.rows('sendMutationReceipt')).toHaveLength(0);
  });
  it('rejects an ID not in the latest same-name template observation', async () => {
    const f = await fixture('Discussion');
    const reddit = f.db.rows('engageTrackedAccount')[0].metadata.reddit;
    reddit.flairs = [];
    reddit.flairTemplates = [{ id: 'valid-id', label: 'Discussion' }];
    Object.assign(f.body.redditFlair, { flairId: 'removed-id', expectedFlair: { id: '', name: 'Discussion', label: '' } });
    await expect(f.submit()).rejects.toThrow('REDDIT_FLAIR_OPTIONS_CHANGED');
    expect(f.db.rows('sendIntent')[0].activeExecutionId).toBe(f.execution.id);
  });
  it('does not replace a manually saved name when its legacy template ID is empty', async () => {
    const f = await fixture('Manual discussion');
    const before = structuredClone(f.db.rows('post')[0]);
    await expect(f.submit()).rejects.toThrow('REDDIT_FLAIR_RECOVERY_CHANGED');
    expect(f.db.rows('post')[0]).toEqual(before);
    expect(f.db.rows('sendIntent')[0].activeExecutionId).toBe(f.execution.id);
  });
  it('quarantines the new writer if the original publishes late', async () => {
    const f = await fixture();
    await f.submit();
    const newer = await f.service.reserveApi('org', 'root', 'reddit-newer', new Date());
    const old = f.db.rows('sendExecution').find(row => row.id === f.execution.id);
    const result = await f.db.$transaction((tx: any) => f.service.outcomeIn(tx, old, 0, { eventId: 'late-reddit', status: 'confirmed', platformId: 'old-post', url: 'https://www.reddit.com/r/test/comments/old-post' }, new Date()));
    expect(result.conflict).toBe(true);
    expect(f.db.rows('sendExecution').find(row => row.id === newer.id).status).toBe('RECONCILING');
  });
  it('does not restage an optional no-flair Plan post after owner recovery', async () => {
    const f = await fixture();
    const original = f.db.rows('post')[0];
    const oldSettings = JSON.parse(original.settings);
    oldSettings.subreddit[0].value.is_flair_required = true;
    oldSettings.subreddit[0].value.flair = { id: '', name: '' };
    original.settings = JSON.stringify(oldSettings);
    original.operationPlanId = 'plan';
    const { postSendHash } = await import('../send-coordination.utils');
    f.db.rows('sendExecution')[0].payload[0].contentHash = postSendHash(original);
    f.db.rows('sendSegment')[0].contentHash = postSendHash(original);
    f.db.rows('engageTrackedAccount')[0].metadata.reddit.flairRequired = false;
    f.body.redditFlair.flairRequired = false;
    (f.body.redditFlair as any).flairLabel = null;
    await f.submit();
    const { legacyRedditFlairNeedsResolution } = await import('../../engage/reddit-plan-readiness');
    expect(legacyRedditFlairNeedsResolution(f.db.rows('post')[0])).toBe(false);
    expect(JSON.parse(f.db.rows('post')[0].settings).redditLegacyFlairResolution).toBe(true);
    const node = f.db.rows('extensionNode')[0];
    Object.assign(node, { nodeId: 'node', capabilities: { reddit: { post: true, reply: true, strictAccountVerification: true } } });
    f.db.rows('integration')[0].providerIdentifier = 'reddit';
    f.db.seed('extensionNodeSession', { extensionNodeId: 'node', organizationId: 'org', platform: 'reddit', integrationId: 'account',
      verificationStatus: 'VERIFIED', verificationExpiresAt: new Date(Date.now() + 300_000), sessionRevision: 1,
      accountIdentity: { id: '123', namespace: 'x.rest_id' } });
    const { SendExecutionService } = await import('../send-execution.service');
    const nodes = { authenticateIn: vi.fn(async () => node) };
    const service = new SendExecutionService(f.db as any, nodes as any, f.service);
    const result = await service.claim({ org: 'org', user: 'user', nodeId: 'node', token: 'token' },
      { requestId: 'optional-flair-next', action: 'POST', rootPostId: 'root' });
    expect(result.items).toHaveLength(1);
    expect(result.items[0].segments[0].id).toBe('root');
    expect(result.items[0].executionId).not.toBe(f.execution.id);
  });

});
