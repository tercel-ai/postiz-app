import { SendModeService } from '../send-mode.service';
import { ACCOUNT_BOUND_PROTOCOL, hashSecret, sessionActorKey } from '../extension-node.protocol';
import { ExtensionNodeService } from '../extension-node.service';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setupSend, sendNow as now } from './support/send-fixture';
import { memorySendDatabase } from './support/memory-send-database';
import { SendExecutionService } from '../send-execution.service';
import { confirmSendPreflight } from '../send-preflight';
import { releaseExpiredAccountWriterIn, sendHash } from '../send-coordination.utils';

const auth = { org: 'org', user: 'user', nodeId: 'node', token: 'node-token' };
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(now);
  vi.stubEnv('ACCOUNT_BOUND_SENDING_ENABLED', 'true');
  vi.stubEnv(
    'SEND_EXECUTION_CREDENTIAL_KEY',
    'test-key-with-more-than-32-characters-for-send'
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});
function fixture() {
  const setup = setupSend();
  const { db, service } = setup;
  db.seed('extensionNode', {
    id: 'node',
    nodeId: 'node',
    organizationId: 'org',
    credentialVersion: 1,
    status: 'ACTIVE',
    capabilities: {
      x: { post: true, reply: true, strictAccountVerification: true },
    },
  });
  db.seed('extensionNodeSession', {
    extensionNodeId: 'node',
    organizationId: 'org',
    platform: 'x',
    integrationId: 'account',
    verificationStatus: 'VERIFIED',
    verificationExpiresAt: new Date(now.getTime() + 300_000),
    sessionRevision: 1,
    probeId: 'old',
    accountIdentity: { id: '123', namespace: 'x.rest_id' },
  });
  const nodes = {
    authenticateIn: vi
      .fn()
      .mockImplementation(async (_tx, org, user, id, token, historical = false) => {
        if (
          org !== 'org' ||
          user !== 'user' ||
          id !== 'node' ||
          token !== 'node-token' ||
          (!historical && db.rows('extensionNode')[0].status !== 'ACTIVE')
        )
          throw new Error('NODE_AUTHENTICATION_REQUIRED');
        return db.rows('extensionNode')[0];
      }),
  };
  const executions = new SendExecutionService(db as any, nodes as any, service);
  const claim = async () => {
    await setup.create('root', 'EXTENSION');
    return (
      await executions.claim(auth, { requestId: 'request', action: 'POST' })
    ).items[0];
  };
  const proof = async (item: any, actor = { platform: 'x', id: '123', namespace: 'x.rest_id', evidence: 'LIVE_COOKIE_ID' }) => {
    const challenge = await executions.preflight(
      auth,
      item.executionId,
      0,
      item.leaseToken
    );
    const observation = {
      platform: actor.platform,
      id: actor.id,
      identityNamespace: actor.namespace,
      loggedIn: true,
      verificationStatus: 'VERIFIED',
      evidenceKind: actor.evidence as 'LIVE_COOKIE_ID' | 'LIVE_PAGE_ACTOR',
      probeId: 'fresh',
      identityObservedAt: new Date().toISOString(),
      preflightChallenge: challenge.challenge,
    };
    const session = db.rows('extensionNodeSession')[0];
    session.probeId = 'fresh';
    await db.$transaction((tx: any) =>
      confirmSendPreflight(
        tx,
        db.rows('extensionNode')[0],
        observation,
        session,
        'old',
        new Date()
      )
    );
  };
  return { ...setup, executions, claim, proof };
}
describe('authenticated extension send execution', () => {
  it('waits for a contended mode lock before issuing one preflight challenge', async () => {
    const f = fixture();
    const item = await f.claim();
    const lockedUntil = Date.now() + 60;
    const assertControlled = f.service.assertControlledIn.bind(f.service);
    const lock = vi.spyOn(f.service, 'assertControlledIn').mockImplementation(async (...args) => {
      if (Date.now() < lockedUntil)
        throw Object.assign(new Error('Mode setting write conflict'), { code: 'P2034' });
      return assertControlled(...args);
    });
    const pending = f.executions.preflight(auth, item.executionId, 0, item.leaseToken);
    const result = expect(pending).resolves.toHaveProperty('challenge');
    await vi.advanceTimersByTimeAsync(0);
    expect(lock).toHaveBeenCalledTimes(1);
    expect(f.db.rows('sendSegment')[0].challengeIssuedAt).toBeFalsy();
    await vi.advanceTimersByTimeAsync(1000);
    await result;
    expect(lock.mock.calls.length).toBeGreaterThan(1);
    expect(f.db.rows('sendSegment')).toHaveLength(1);
    expect(f.db.rows('sendSegment')[0].challengeIssuedAt).toBeInstanceOf(Date);
    expect(f.db.rows('sendExecution')).toHaveLength(1);
    expect(f.db.rows('sendExecution')[0].status).toBe('RESERVED');
    expect(f.db.rows('sendSegment')[0].status).toBe('PENDING');
    expect(f.db.rows('sendSegment')[0].authorizedAt).toBeFalsy();
    expect(f.db.rows('sendQuotaReservation')).toHaveLength(0);
  });

  it('rechecks a mode change during preflight backoff without issuing a challenge', async () => {
    const f = fixture();
    const item = await f.claim();
    const lock = vi.spyOn(f.service, 'assertControlledIn')
      .mockRejectedValueOnce(Object.assign(new Error('Mode setting write conflict'), { code: 'P2034' }));
    const pending = f.executions.preflight(auth, item.executionId, 0, item.leaseToken);
    const result = expect(pending).rejects.toThrow('SEND_MODE_CONTROLLED_REQUIRED');
    await vi.advanceTimersByTimeAsync(0);
    expect(lock).toHaveBeenCalledTimes(1);
    f.db.rows('settings').find(row => row.key === 'sending.organization_mode:org')!.value =
      { mode: 'AUTONOMOUS', revision: 2 };
    await vi.advanceTimersByTimeAsync(1000);
    await result;
    expect(lock).toHaveBeenCalledTimes(2);
    expect(f.db.rows('sendSegment')[0].challengeIssuedAt).toBeFalsy();
    expect(f.db.rows('sendSegment')[0].authorizedAt).toBeFalsy();
  });

  it('keeps preflight conflict retries bounded without authorizing a send', async () => {
    const f = fixture();
    const item = await f.claim();
    const conflict = Object.assign(new Error('Mode setting write conflict'), { code: 'P2034' });
    const lock = vi.spyOn(f.service, 'assertControlledIn').mockRejectedValue(conflict);
    const result = expect(f.executions.preflight(auth, item.executionId, 0, item.leaseToken))
      .rejects.toBe(conflict);
    await vi.advanceTimersByTimeAsync(1000);
    await result;
    expect(lock).toHaveBeenCalledTimes(4);
    expect(f.db.rows('sendSegment')[0].challengeIssuedAt).toBeFalsy();
    expect(f.db.rows('sendQuotaReservation')).toHaveLength(0);
  });

  it('replays the same claim lease without claiming another content unit', async () => {
    const { claim, executions, create, db } = fixture();
    const item = await claim();
    await create('second', 'EXTENSION');
    const replay = await executions.claim(auth, {
      requestId: 'request',
      action: 'POST',
    });
    expect(replay.items[0].leaseToken).toBe(item.leaseToken);
    expect(db.rows('sendExecution')).toHaveLength(1);
    await expect(
      executions.claim(auth, { requestId: 'request', action: 'REPLY' })
    ).rejects.toThrow('CLAIM_REQUEST_CONFLICT');
  });
  it('persists an empty claim receipt and does not claim later work with that request ID', async () => {
    const { executions, create, db } = fixture();
    expect(
      (await executions.claim(auth, { requestId: 'empty', action: 'POST' }))
        .items
    ).toEqual([]);
    await create('later', 'EXTENSION');
    expect(
      (await executions.claim(auth, { requestId: 'empty', action: 'POST' }))
        .items
    ).toEqual([]);
    expect(db.rows('sendExecution')).toHaveLength(0);
  });
  it('requires a new challenge-bound actor probe and never replays a submission permit', async () => {
    const { claim, executions, proof, db } = fixture();
    const item = await claim();
    await expect(
      executions.start(auth, item.executionId, 0, item.leaseToken)
    ).rejects.toThrow('FRESH_SEND_PREFLIGHT_REQUIRED');
    await proof(item);
    const first = await executions.start(
      auth,
      item.executionId,
      0,
      item.leaseToken
    );
    expect(first.granted).toBe(true);
    const duplicate = await executions.start(
      auth,
      item.executionId,
      0,
      item.leaseToken
    );
    expect(duplicate).toEqual({ granted: false, status: 'AUTHORIZED' });
    expect(duplicate).not.toHaveProperty('permit');
    await executions.outcome(auth, item.executionId, 0, item.leaseToken, {
      status: 'unknown',
      eventId: 'lost',
    });
    expect(db.rows('sendQuotaReservation')[0].state).toBe('HELD');
    const retry = await executions.claim(auth, {
      requestId: 'request',
      action: 'POST',
    });
    expect(retry.items).toEqual([]);
    expect(
      await executions.status(auth, item.executionId, item.leaseToken)
    ).not.toHaveProperty('leaseToken');
  });
  it('rejects stale sessions, revoked nodes, and wrong lease credentials', async () => {
    const { claim, executions, proof, db } = fixture();
    const item = await claim();
    await expect(
      executions.preflight(auth, item.executionId, 0, 'wrong')
    ).rejects.toThrow('SEND_LEASE_AUTHENTICATION_FAILED');
    await proof(item);
    db.rows('extensionNodeSession')[0].sessionRevision++;
    await expect(
      executions.start(auth, item.executionId, 0, item.leaseToken)
    ).rejects.toThrow('FRESH_SEND_PREFLIGHT_REQUIRED');
    db.rows('extensionNode')[0].status = 'REVOKED';
    await expect(
      executions.start(auth, item.executionId, 0, item.leaseToken)
    ).rejects.toThrow('NODE_AUTHENTICATION_REQUIRED');
    expect(db.rows('sendQuotaReservation')).toHaveLength(0);
  });
  it('requires structured stopped-executor evidence after the permit deadline', async () => {
    const { claim, executions, proof, db } = fixture();
    const item = await claim();
    await proof(item);
    const grant = await executions.start(
      auth,
      item.executionId,
      0,
      item.leaseToken
    );
    await expect(
      executions.outcome(auth, item.executionId, 0, item.leaseToken, {
        eventId: 'unsafe',
        status: 'definitely_not_submitted',
        stopped: true,
        evidence: 'ordinary error',
      })
    ).rejects.toThrow('STRUCTURED_STOP_CONFIRMATION_REQUIRED');
    const stop = {
      eventId: 'stop',
      journalDigest: sendHash('durable local journal'),
      permitHash: hashSecret((grant as any).permit),
      lastPhase: 'PREPARED',
      noPendingSubmit: true as const,
      executorStoppedAt: now.toISOString(),
    };
    await expect(
      executions.stop(auth, item.executionId, 0, item.leaseToken, stop)
    ).rejects.toThrow('STOP_CONFIRMATION_REQUIRED');
    vi.setSystemTime(new Date(now.getTime() + 31_000));
    await executions.stop(auth, item.executionId, 0, item.leaseToken, stop);
    expect(db.rows('sendSegment')[0].result.retryNotBefore).toBe(new Date(+now + 180_000).toISOString());
    expect(db.rows('sendQuotaReservation')[0].state).toBe('RELEASED');
  });
  it('settles confirmed plugin outcomes once even after the claim lease expires', async () => {
    const { claim, executions, proof, db } = fixture();
    const item = await claim();
    await proof(item);
    await executions.start(auth, item.executionId, 0, item.leaseToken);
    vi.setSystemTime(new Date(now.getTime() + 300_000));
    const success = {
      eventId: 'success',
      status: 'confirmed' as const,
      platformId: 'tweet',
    };
    await executions.outcome(
      auth,
      item.executionId,
      0,
      item.leaseToken,
      success
    );
    await executions.outcome(
      auth,
      item.executionId,
      0,
      item.leaseToken,
      success
    );
    expect(db.rows('sendQuotaBucket')[0]).toMatchObject({
      heldUnits: 0,
      confirmedUnits: 1,
    });
  });
});

describe('preparation leases and immutable browser payloads', () => {
  it('renews only an unexpired reservation and keeps the original lease credential', async () => {
    const { claim, executions } = fixture();
    const item = await claim();
    vi.setSystemTime(new Date(now.getTime() + 60_000));
    const renewed = await executions.renew(auth, item.executionId, item.leaseToken);
    expect(renewed.leaseExpiresAt).toBe(new Date(now.getTime() + 180_000).toISOString());
    expect(await executions.status(auth, item.executionId, item.leaseToken)).toMatchObject({ status: 'RESERVED' });
    vi.setSystemTime(new Date(now.getTime() + 181_000));
    await expect(executions.renew(auth, item.executionId, item.leaseToken)).rejects.toThrow('SEND_LEASE_NOT_RENEWABLE');
  });
  it('never renews a short submit permit or a sending execution', async () => {
    const { claim, executions, proof, db } = fixture(); const item = await claim(); await proof(item);
    await executions.start(auth, item.executionId, 0, item.leaseToken);
    const deadline = db.rows('sendSegment')[0].submitBefore;
    await expect(executions.renew(auth, item.executionId, item.leaseToken)).rejects.toThrow('SEND_LEASE_NOT_RENEWABLE');
    expect(db.rows('sendSegment')[0].submitBefore).toEqual(deadline);
  });
  it('renders frozen HTML content and organization-scoped media before issuing a browser lease', async () => {
    const { claim, executions, db } = fixture(); const item = await claim();
    expect(item.segments[0]).toMatchObject({ text: 'hello', mediaUrls: [] });
    expect(await executions.status(auth, item.executionId, item.leaseToken)).toHaveProperty('serverNow');
    expect(db.rows('sendQuotaReservation')).toHaveLength(0);
  });
});

describe('review regressions: stopped and revoked executors', () => {
 it('rejects a Reddit Flair stop code for a claimed X post', async () => {
  const { db, executions, claim } = fixture();
  const item = await claim();
  await expect(executions.stop(auth, item.executionId, 0, item.leaseToken, {
    eventId: 'invalid-flair-stop', journalDigest: sendHash('journal'), permitHash: '',
    lastPhase: 'PREPARED', noPendingSubmit: true, executorStoppedAt: now.toISOString(),
    failureCode: 'CONTROLLED_REDDIT_FLAIR_SELECTION_REQUIRED',
  })).rejects.toThrow('STOP_CONFIRMATION_REQUIRED');
  expect(db.rows('sendExecution')[0].status).toBe('RESERVED');
  expect(db.rows('sendSegment')[0].status).toBe('PENDING');
});

it('accepts the same unstarted stop receipt after the first response was lost', async () => {
  const { claim, executions, db } = fixture(); const item = await claim();
  const stop = { eventId: 'stop-before-start', journalDigest: sendHash('journal'), permitHash: '', lastPhase: 'PREPARED', noPendingSubmit: true as const, executorStoppedAt: now.toISOString() };
  await executions.stop(auth, item.executionId, 0, item.leaseToken, stop);
  await expect(executions.stop(auth, item.executionId, 0, item.leaseToken, stop)).resolves.toBeDefined();
  expect(db.rows('sendOutcomeEvent')).toHaveLength(1);
  await expect(executions.stop(auth, item.executionId, 0, item.leaseToken, { ...stop, journalDigest: sendHash('changed') })).rejects.toThrow('SEND_OUTCOME_EVENT_CONFLICT');
 });
});


it('allows a revoked original terminal to read status and stop but never start new work', async () => {
 const { claim, executions, db } = fixture(); const item = await claim(); db.rows('extensionNode')[0].status = 'REVOKED';
 await expect(executions.status(auth, item.executionId, item.leaseToken)).resolves.toMatchObject({ status: 'RESERVED' });
 await expect(executions.start(auth, item.executionId, 0, item.leaseToken)).rejects.toThrow('NODE_AUTHENTICATION_REQUIRED');
 await expect(executions.stop(auth, item.executionId, 0, item.leaseToken, { eventId: 'revoked-stop', journalDigest: sendHash('stopped original'), permitHash: '', lastPhase: 'PREPARED', noPendingSubmit: true, executorStoppedAt: now.toISOString() })).resolves.toBeDefined();
});

describe('durable X draft exposure before a submit permit', () => {
  it('fences an offline exposed draft, while allowing its live owner to obtain a permit', async () => {
    const { claim, executions, proof, db } = fixture();
    const item = await claim();
    await expect((executions as any).draftExposure(auth, item.executionId, 0, item.leaseToken)).resolves.toMatchObject({ exposed: true });
    expect(db.rows('sendSegment')[0]).toMatchObject({ status: 'PENDING', result: { status: 'draft_exposed' } });
    expect(db.rows('sendExecution')[0].status).toBe('SENDING');
    expect(db.rows('sendQuotaReservation')).toHaveLength(0);
    await proof(item);
    expect((await executions.start(auth, item.executionId, 0, item.leaseToken)).granted).toBe(true);
  });
  it('does not automatically reclaim an exposed draft after the browser goes offline', async () => {
    const { claim, executions, service, db } = fixture(); const item = await claim();
    await (executions as any).draftExposure(auth, item.executionId, 0, item.leaseToken);
    vi.setSystemTime(new Date(now.getTime() + 180000));
    await expect(service.reserveApi('org', 'root', 'other', new Date())).rejects.toThrow();
    await expect(executions.preflight(auth,item.executionId,0,item.leaseToken)).rejects.toThrow('SEND_LEASE_EXPIRED');
    expect(db.rows('sendIntent')[0].activeExecutionId).toBe(item.executionId);
    expect(db.rows('sendQuotaReservation')).toHaveLength(0);
  });
  it('records pre-permit uncertainty and requires attended absence review before retry', async () => {
    const { claim, executions, service, db } = fixture(); const item = await claim();
    await (executions as any).draftExposure(auth,item.executionId,0,item.leaseToken);
    await executions.outcome(auth,item.executionId,0,item.leaseToken,{status:'unknown',eventId:'exposed-error'});
    expect(db.rows('sendSegment')[0].status).toBe('UNKNOWN');
    vi.setSystemTime(new Date(now.getTime()+180000));
    db.rows('extensionNode')[0].registeredByUserId='user';
    await service.reviewPostNotSent('org','user',item.executionId,'root',{eventId:'review',expectedResolutionRevision:0,reviewedNotSent:true,draftsClosed:true});
    expect(db.rows('sendSegment')[0].status).toBe('NOT_SUBMITTED');
    expect(db.rows('sendQuotaReservation')).toHaveLength(0);
  });
  it('allows attended absence review after an exposed browser crashes without reporting an outcome', async () => {
    const { claim, executions, service, db } = fixture(); const item = await claim();
    await (executions as any).draftExposure(auth,item.executionId,0,item.leaseToken);
    db.rows('extensionNode')[0].registeredByUserId='user';
    await expect(service.postReview('org','user',item.executionId,'root')).rejects.toThrow();
    vi.setSystemTime(new Date(now.getTime()+180000));
    expect(await service.postReview('org','user',item.executionId,'root')).toMatchObject({canReviewNotSent:true});
    await service.reviewPostNotSent('org','user',item.executionId,'root',{eventId:'closed',expectedResolutionRevision:0,reviewedNotSent:true,draftsClosed:true});
    expect(db.rows('sendExecution')[0].status).toBe('FAILED_FINAL');
  });
  it.each(['lease','token','tenant','writer'])('fails closed for a wrong %s before exposing a draft', async reason => {
    const { claim, executions, db }=fixture(); const item=await claim();
    if(reason==='writer')db.rows('accountWriteState')[0].activeExecutionId='other';
    await expect((executions as any).draftExposure({...auth,...(reason==='token'?{token:'wrong'}:{}),...(reason==='tenant'?{org:'other'}:{})},item.executionId,0,reason==='lease'?'wrong':item.leaseToken)).rejects.toThrow();
    expect(db.rows('sendExecution')[0].status).toBe('RESERVED');
  });
});

it('requires attended review instead of a no-permit stop proof after draft exposure', async () => {
 const { claim, executions }=fixture(); const item=await claim();
 await executions.draftExposure(auth,item.executionId,0,item.leaseToken);
 await expect(executions.stop(auth,item.executionId,0,item.leaseToken,{eventId:'unsafe-stop',journalDigest:sendHash('stopped'),permitHash:'',lastPhase:'PREPARED',noPendingSubmit:true,executorStoppedAt:now.toISOString()})).rejects.toThrow('EXPOSED_DRAFT_REQUIRES_REVIEW');
});
it('exposes replies and later thread segments only after prior confirmation and account spacing', async () => {
 const { claim, executions, db }=fixture(); const item=await claim();
 db.rows('sendExecution')[0].action='REPLY'; db.rows('sendIntent')[0].action='REPLY';
 await executions.draftExposure(auth,item.executionId,0,item.leaseToken);
 const segment=db.rows('sendSegment')[0];
 db.seed('sendSegment',{...segment,id:'later',segmentIndex:1,postId:'child',result:null});
 await expect(executions.draftExposure(auth,item.executionId,1,item.leaseToken)).rejects.toThrow('PREVIOUS_SEGMENT_NOT_CONFIRMED');
 db.rows('sendSegment')[0].status='CONFIRMED'; db.rows('sendSegment')[0].result={status:'confirmed',platformId:'first'};
 db.rows('accountWriteState')[0].nextWriteNotBefore=new Date(now.getTime()+1000);
 await expect(executions.draftExposure(auth,item.executionId,1,item.leaseToken)).rejects.toThrow('ACCOUNT_SEND_INTERVAL_REQUIRED');
 vi.setSystemTime(new Date(now.getTime()+1000));
 await expect(executions.draftExposure(auth,item.executionId,1,item.leaseToken)).resolves.toMatchObject({exposed:true});
});
it('quarantines a later writer when an old no-permit draft reports uncertainty', async () => {
 const { claim, executions, db }=fixture(); const item=await claim();
 db.seed('sendExecution',{...db.rows('sendExecution')[0],id:'newer',fencingVersion:2,status:'RESERVED'});
 db.rows('sendIntent')[0].activeExecutionId='newer'; db.rows('sendIntent')[0].fencingVersion=2;
 await expect(executions.outcome(auth,item.executionId,0,item.leaseToken,{status:'unknown',eventId:'late-exposure'})).rejects.toThrow('SEND_OUTCOME_CONFLICT_REQUIRES_RECONCILIATION');
 expect(db.rows('sendSegment')[0].status).toBe('UNKNOWN');
 expect(db.rows('sendExecution').every(e=>e.status==='RECONCILING')).toBe(true);
 expect(db.rows('accountWriteState')[0].rolloutReady).toBe(false);
 expect(db.rows('sendQuotaReservation')).toHaveLength(0);
});


describe('original sender resume of an untouched X thread suffix', () => {
  async function stoppedThread() {
    const f = fixture();
    await f.create('root', 'EXTENSION');
    for (let index = 1; index < 4; index++) {
      f.db.seed('post', { ...f.db.rows('post')[0], id: `child-${index}`,
        parentPostId: index === 1 ? 'root' : `child-${index - 1}`, content: `part ${index + 1}` });
    }
    const [item] = (await f.executions.claim(auth, {
      requestId: 'thread', action: 'POST', authorizationMode: 'NATIVE_FLOW_V1',
    })).items;
    await f.proof(item);
    const permit = await f.executions.start(auth, item.executionId, 0, item.leaseToken, { authorizationMode: 'NATIVE_FLOW_V1' });
    expect(permit).toMatchObject({ granted: true });
    await f.executions.outcome(auth, item.executionId, 0, item.leaseToken, {
      eventId: 'first', status: 'confirmed', platformId: '321', url: 'https://x.com/alice/status/321',
    });
    vi.setSystemTime(new Date(now.getTime() + 8 * 60 * 60_000));
    Object.assign(f.db.rows('sendExecution')[0], { status: 'RECONCILING', lastProgressAt: new Date() });
    f.db.rows('sendIntent')[0].status = 'RECONCILING';
    f.db.rows('accountWriteState')[0].activeExecutionId = null;
    f.db.seed('user', { id: auth.user, isSuperAdmin: false });
    Object.assign(f.db.rows('extensionNode')[0], {
      registeredByUserId: auth.user, protocolVersion: ACCOUNT_BOUND_PROTOCOL, credentialHash: hashSecret(auth.token),
    });
    const executions = new SendExecutionService(f.db as any, new ExtensionNodeService(f.db as any), f.service);
    return { ...f, executions, item };
  }

  it('lets the original sender without superadmin reopen the same execution for pending parts only', async () => {
    const { db, executions, item, quotas } = await stoppedThread();
    const first = structuredClone(db.rows('sendSegment')[0]);
    const cooldown = db.rows('accountWriteState')[0].nextWriteNotBefore;
    const revision = db.rows('sendExecution')[0].resolutionRevision;
    await expect(executions.threadResume(auth, item.executionId, item.leaseToken))
      .resolves.toEqual({ confirmedPlatformIds: ['321'], resolutionRevision: revision });
    await expect(executions.threadResume(auth, item.executionId, item.leaseToken, revision))
      .resolves.toMatchObject({ status: 'SENDING' });
    await expect(executions.threadResume(auth, item.executionId, item.leaseToken, revision))
      .rejects.toThrow('SEND_X_THREAD_RESUME_UNAVAILABLE');
    expect(db.rows('sendExecution')).toHaveLength(1);
    expect(db.rows('sendIntent')[0]).toMatchObject({ status: 'SENDING', hasConfirmedSegments: true, activeExecutionId: item.executionId });
    expect(db.rows('accountWriteState')[0]).toMatchObject({ activeExecutionId: item.executionId, nextWriteNotBefore: cooldown });
    expect(db.rows('sendSegment')[0]).toEqual(first);
    expect(db.rows('sendSegment').map(segment => segment.status)).toEqual(['CONFIRMED', 'PENDING', 'PENDING', 'PENDING']);
    await expect(executions.start(auth, item.executionId, 0, item.leaseToken, { authorizationMode: 'NATIVE_FLOW_V1' }))
      .resolves.toEqual({ granted: false, status: 'CONFIRMED' });
    await executions.preflight(auth, item.executionId, 1, item.leaseToken);
    const next = db.rows('sendSegment')[1];
    db.rows('extensionNodeSession')[0].probeId = 'next';
    Object.assign(next, { probeId: 'next', evidenceSessionRevision: 1, evidenceObservedAt: new Date() });
    await expect(executions.start(auth, item.executionId, 1, item.leaseToken, { authorizationMode: 'NATIVE_FLOW_V1' }))
      .rejects.toThrow('SEND_QUOTA_EXHAUSTED');
    const laterPlan = await quotas.resolve(db as any, db.rows('sendIntent')[0], db.rows('accountWriteState')[0], 1, new Date());
    quotas.resolve.mockResolvedValueOnce({ ...laterPlan, budgets: [] });
    await expect(executions.start(auth, item.executionId, 1, item.leaseToken, { authorizationMode: 'NATIVE_FLOW_V1' }))
      .resolves.toMatchObject({ granted: true });
    expect(db.rows('sendSegment').map(segment => segment.status)).toEqual(['CONFIRMED', 'AUTHORIZED', 'PENDING', 'PENDING']);
  });

  it.each([
    { caller: 'a different member with the original credentials', error: 'NODE_AUTHENTICATION_REQUIRED' },
    { caller: 'a different member with their own node', error: 'SEND_LEASE_AUTHENTICATION_FAILED' },
    { caller: 'the original sender after organization membership is disabled', error: 'ORGANIZATION_MEMBERSHIP_REQUIRED' },
  ])('rejects recovery for $caller', async ({ caller, error }) => {
    const { db, executions, item } = await stoppedThread();
    const otherUser = 'other-user';
    let requester = { ...auth, user: otherUser };
    db.seed('user', { id: otherUser, isSuperAdmin: true });
    db.seed('userOrganization', { organizationId: auth.org, userId: otherUser, disabled: false });
    if (caller === 'a different member with their own node') {
      requester = { ...requester, nodeId: 'other-node', token: 'other-token' };
      db.seed('extensionNode', { ...db.rows('extensionNode')[0], id: requester.nodeId, nodeId: requester.nodeId,
        registeredByUserId: otherUser, credentialHash: hashSecret(requester.token) });
    }
    if (caller === 'the original sender after organization membership is disabled') {
      requester = auth;
      db.rows('userOrganization').find(row => row.userId === auth.user)!.disabled = true;
    }
    await expect(executions.threadResume(requester, item.executionId, item.leaseToken)).rejects.toThrow(error);
    await expect(executions.threadResume(requester, item.executionId, item.leaseToken, 0)).rejects.toThrow(error);
    expect(db.rows('sendExecution')[0].status).toBe('RECONCILING');
    expect(db.rows('accountWriteState')[0].activeExecutionId).toBeNull();
    expect(db.rows('sendMutationReceipt').some(row => row.operation === 'resume-x-thread')).toBe(false);
  });

  it.each(['disabled integration', 'disabled project relation', 'legacy writer', 'unverified browser account'])(
    'rejects a resume with a %s before acquiring the account', async reason => {
      const { db, executions, item } = await stoppedThread();
      if (reason === 'disabled integration') db.rows('integration')[0].disabled = true;
      if (reason === 'disabled project relation') db.rows('integrationProject')[0].disabled = true;
      if (reason === 'unverified browser account') db.rows('extensionNodeSession')[0].verificationStatus = 'UNKNOWN';
      if (reason === 'legacy writer') db.seed('post', { id: 'live-legacy-writer', organizationId: 'org', state: 'QUEUE',
        publishMethod: 'EXTENSION', providerIdentifier: 'x', integrationId: 'account',
        releaseId: 'legacy-lease', claimedAt: new Date(), publishDate: new Date() });
      await expect(executions.threadResume(auth, item.executionId, item.leaseToken, 0)).rejects.toThrow();
      expect(db.rows('accountWriteState')[0].activeExecutionId).toBeNull();
      expect(db.rows('sendExecution')[0].status).toBe('RECONCILING');
      expect(db.rows('sendSegment').map(segment => segment.status)).toEqual(['CONFIRMED', 'PENDING', 'PENDING', 'PENDING']);
    }
  );

  it('keeps the suffix pending while a resumed thread is outside the X write window', async () => {
    const { db, executions, item } = await stoppedThread();
    db.seed('settings', { key: 'platform_pacing', value: {
      default: { window: { windowStart: '22:00', windowEnd: '23:00', timezone: 'UTC' } },
    } });
    await executions.threadResume(auth, item.executionId, item.leaseToken, 0);
    const state = await executions.status(auth, item.executionId, item.leaseToken);
    expect(new Date(state.nextWriteNotBefore!).getTime()).toBeGreaterThan(Date.now());
    await executions.preflight(auth, item.executionId, 1, item.leaseToken);
    db.rows('extensionNodeSession')[0].probeId = 'next';
    Object.assign(db.rows('sendSegment')[1], { probeId: 'next', evidenceSessionRevision: 1, evidenceObservedAt: new Date() });
    await expect(executions.start(auth, item.executionId, 1, item.leaseToken, { authorizationMode: 'NATIVE_FLOW_V1' }))
      .rejects.toThrow('PLATFORM_WRITE_WINDOW_CLOSED');
    expect(db.rows('sendSegment').map(segment => segment.status)).toEqual(['CONFIRMED', 'PENDING', 'PENDING', 'PENDING']);
  });

  it.each(['uncertain', 'exposed', 'issued permit', 'busy account', 'wrong lease', 'changed receipt', 'autonomous mode'])(
    'keeps reconciliation when there is a %s', async reason => {
      const { db, executions, item } = await stoppedThread();
      const next = db.rows('sendSegment')[1];
      if (reason === 'uncertain') next.status = 'UNKNOWN';
      if (reason === 'exposed') next.result = { status: 'draft_exposed' };
      if (reason === 'issued permit') next.permitHash = 'historical-permit';
      if (reason === 'busy account') db.rows('accountWriteState')[0].activeExecutionId = 'other';
      if (reason === 'changed receipt') db.rows('post')[0].releaseId = '999';
      if (reason === 'autonomous mode') {
        const setting = db.rows('settings').find(row => row.key === 'sending.organization_mode:org')!;
        setting.value = { mode: 'AUTONOMOUS', revision: 2 };
      }
      await expect(executions.threadResume(auth, item.executionId, reason === 'wrong lease' ? 'wrong' : item.leaseToken, 0)).rejects.toThrow();
      expect(db.rows('sendExecution')[0].status).toBe('RECONCILING');
      expect(db.rows('sendIntent')[0].status).toBe('RECONCILING');
    }
  );
});

describe('retained X thread preparation lease', () => {
 it('renews an expired retained writer between confirmed segments before exposing the next draft', async () => {
  const { claim, executions, db }=fixture(); const item=await claim();
  await executions.draftExposure(auth,item.executionId,0,item.leaseToken);
  const first=db.rows('sendSegment')[0];
  db.seed('sendSegment',{...first,id:'next',segmentIndex:1,postId:'child',result:null});
  first.status='CONFIRMED'; first.result={status:'confirmed',platformId:'first'};
  vi.setSystemTime(new Date(now.getTime()+180000));
  await expect(executions.draftExposure(auth,item.executionId,1,item.leaseToken)).rejects.toThrow('SEND_DRAFT_EXPOSURE_UNSAFE');
  await expect(executions.renew(auth,item.executionId,item.leaseToken)).resolves.toMatchObject({leaseExpiresAt:new Date(now.getTime()+300000).toISOString()});
  await expect(executions.draftExposure(auth,item.executionId,1,item.leaseToken)).resolves.toMatchObject({exposed:true});
 });
 it('never renews an expired exposed draft or extends the thirty-minute preparation deadline', async () => {
  const { claim, executions, db }=fixture(); const item=await claim();
  await executions.draftExposure(auth,item.executionId,0,item.leaseToken);
  vi.setSystemTime(new Date(now.getTime()+180000));
  await expect(executions.renew(auth,item.executionId,item.leaseToken)).rejects.toThrow('SEND_LEASE_NOT_RENEWABLE');
  const first=db.rows('sendSegment')[0];
  db.seed('sendSegment',{...first,id:'next',segmentIndex:1,postId:'child',result:null});
  first.status='CONFIRMED'; first.result={status:'confirmed',platformId:'first'};
  vi.setSystemTime(new Date(now.getTime()+1800001));
  await expect(executions.renew(auth,item.executionId,item.leaseToken)).rejects.toThrow('SEND_PREPARATION_DEADLINE');
 });
 it('refuses renewal when a preceding segment is still uncertain', async () => {
  const { claim, executions, db }=fixture(); const item=await claim();
  await executions.draftExposure(auth,item.executionId,0,item.leaseToken);
  const first=db.rows('sendSegment')[0];
  db.seed('sendSegment',{...first,id:'next',segmentIndex:1,postId:'child',result:null});
  first.status='UNKNOWN'; first.result={status:'unknown'};
  vi.setSystemTime(new Date(now.getTime()+180000));
  await expect(executions.renew(auth,item.executionId,item.leaseToken)).rejects.toThrow('SEND_LEASE_NOT_RENEWABLE');
 });
});


describe('preauthorized native platform operation', () => {
 const native = {authorizationMode:'NATIVE_FLOW_V1' as const};
 it('authorizes the whole bounded native operation before filling and issues its permit only once', async () => {
  const f=fixture(),item=await f.claim(); await f.proof(item);
  const grant=await f.executions.start(auth,item.executionId,0,item.leaseToken,native);
  const deadline=new Date(now.getTime()+600_000).toISOString();
  expect(grant).toMatchObject({granted:true,authorizationMode:'NATIVE_FLOW_V1',executionDeadline:deadline,submitBefore:deadline});
  expect(f.db.rows('sendExecution')[0]).toMatchObject({status:'SENDING',leaseExpiresAt:new Date(deadline)});
  expect(f.db.rows('sendSegment')[0]).toMatchObject({status:'AUTHORIZED',result:{authorizationMode:'NATIVE_FLOW_V1',executionDeadline:deadline}});
  expect(await f.executions.start(auth,item.executionId,0,item.leaseToken,native)).toEqual({granted:false,status:'AUTHORIZED'});
  expect(f.db.rows('sendQuotaReservation')).toHaveLength(1);
  await expect(f.executions.renew(auth,item.executionId,item.leaseToken)).rejects.toThrow('SEND_LEASE_NOT_RENEWABLE');
 });
 it('keeps absent opt-in on the old short permit contract', async () => {
  const f=fixture(),item=await f.claim(); await f.proof(item);
  const grant=await f.executions.start(auth,item.executionId,0,item.leaseToken);
  expect(grant).toMatchObject({granted:true,submitBefore:new Date(now.getTime()+30_000).toISOString()});
  expect(grant).not.toHaveProperty('authorizationMode'); expect(grant).not.toHaveProperty('executionDeadline');
 });
 it.each(['freshness','account','content','quota'])('retains the existing %s checks before native authorization', async failure => {
  const f=fixture(),item=await f.claim(); await f.proof(item);
  if(failure==='freshness') vi.setSystemTime(new Date(now.getTime()+31_000));
  if(failure==='account') f.db.rows('extensionNodeSession')[0].accountIdentity.id='other';
  if(failure==='content') f.db.rows('post')[0].content='changed';
  if(failure==='quota') vi.spyOn(f.quotas,'reserve').mockRejectedValueOnce(new Error('SEND_QUOTA_EXHAUSTED'));
  await expect(f.executions.start(auth,item.executionId,0,item.leaseToken,native)).rejects.toThrow();
  expect(f.db.rows('sendSegment')[0].status).toBe('PENDING');
  expect(f.db.rows('sendQuotaReservation')).toHaveLength(0);
 });
 it.each(['preparation','quota'])('caps the native deadline at the current %s boundary', async boundary => {
  const f=fixture(),item=await f.claim(); await f.proof(item);
  const deadline=new Date(now.getTime()+45_000);
  if(boundary==='preparation') f.db.rows('sendExecution')[0].createdAt=new Date(now.getTime()-1_800_000+45_000);
  else {
   const plan=await f.quotas.resolve(f.db as any,f.db.rows('sendIntent')[0],f.db.rows('accountWriteState')[0],0,now);
   f.quotas.resolve.mockResolvedValue({...plan,budgets:plan.budgets.map(b=>({...b,windowEnd:new Date(deadline.getTime()+1000)}))});
  }
  expect(await f.executions.start(auth,item.executionId,0,item.leaseToken,native)).toMatchObject({granted:true,executionDeadline:deadline.toISOString(),submitBefore:deadline.toISOString()});
 });
 it('rejects unknown authorization modes instead of granting the short legacy permit', async () => {
  const f=fixture(),item=await f.claim(); await f.proof(item);
  await expect(f.executions.start(auth,item.executionId,0,item.leaseToken,{authorizationMode:'unknown'} as any)).rejects.toThrow('INVALID_SEND_AUTHORIZATION_MODE');
  expect(f.db.rows('sendSegment')[0].status).toBe('PENDING');
 });
 it('expires native authorization into uncertainty without replay or losing a newer account owner to a late outcome', async () => {
  const f=fixture(),item=await f.claim(); await f.proof(item);
  await f.executions.start(auth,item.executionId,0,item.leaseToken,native);
  vi.setSystemTime(new Date(now.getTime()+600_001));
  await f.service.recoverExpiredAccountWriters();
  expect(f.db.rows('sendSegment')[0].status).toBe('UNKNOWN');
  expect(f.db.rows('sendExecution')[0].status).toBe('RECONCILING');
  expect(f.db.rows('sendIntent')[0]).toMatchObject({status:'RECONCILING',activeExecutionId:item.executionId});
  expect(f.db.rows('accountWriteState')[0]).toMatchObject({activeExecutionId:null,nextWriteNotBefore:new Date(now.getTime()+780_000)});
  expect(await f.executions.start(auth,item.executionId,0,item.leaseToken,native)).toEqual({granted:false,status:'UNKNOWN'});
  f.db.rows('accountWriteState')[0].activeExecutionId='newer-execution';
  await f.executions.outcome(auth,item.executionId,0,item.leaseToken,{eventId:'late-native-unknown',status:'unknown'});
  expect(f.db.rows('accountWriteState')[0].activeExecutionId).toBe('newer-execution');
  await f.executions.outcome(auth,item.executionId,0,item.leaseToken,{eventId:'late-native',status:'confirmed',platformId:'published',url:'https://x.com/alice/status/321'});
  expect(f.db.rows('accountWriteState')[0].activeExecutionId).toBe('newer-execution');
  expect(f.db.rows('post')[0].state).toBe('PUBLISHED');
 });
});

it('requires fresh LinkedIn company composer proof before authorizing a native company operation', async () => {
 const f=fixture(),item=await f.claim();
 const target={id:'456',idNamespace:'linkedin.organization_id'};
 Object.assign(f.db.rows('sendExecution')[0],{platform:'linkedin',target});
 Object.assign(f.db.rows('sendIntent')[0],{platform:'linkedin',target});
 Object.assign(f.db.rows('integration')[0],{providerIdentifier:'linkedin-page',internalId:target.id,identityNamespace:target.idNamespace});
 f.db.rows('post')[0].providerIdentifier='linkedin-page';
 f.db.rows('extensionNode')[0].capabilities.linkedin={post:true,reply:true,strictAccountVerification:true};
 const session=f.db.rows('extensionNodeSession')[0];
 Object.assign(session,{platform:'linkedin',actorKey:sessionActorKey({id:target.id,namespace:target.idNamespace}),accountIdentity:{id:target.id,namespace:target.idNamespace}});
 const challenge=await f.executions.preflight(auth,item.executionId,0,item.leaseToken);
 const observation={platform:'linkedin',id:target.id,identityNamespace:target.idNamespace,loggedIn:true,probeId:'company-fresh',identityObservedAt:now.toISOString(),preflightChallenge:challenge.challenge};
 await expect(f.db.$transaction((tx:any)=>confirmSendPreflight(tx,f.db.rows('extensionNode')[0],{...observation,evidenceKind:'LIVE_COOKIE_ID'},session,'old',now))).rejects.toThrow('SEND_PREFLIGHT_EVIDENCE_INVALID');
 await expect(f.executions.start(auth,item.executionId,0,item.leaseToken,{authorizationMode:'NATIVE_FLOW_V1'})).rejects.toThrow('FRESH_SEND_PREFLIGHT_REQUIRED');
 const currentSession=f.db.rows('extensionNodeSession')[0]; currentSession.probeId='company-fresh';
 await f.db.$transaction((tx:any)=>confirmSendPreflight(tx,f.db.rows('extensionNode')[0],{...observation,actorContext:'COMPOSER',evidenceKind:'LIVE_PAGE_ACTOR'},currentSession,'old',now));
 expect(await f.executions.start(auth,item.executionId,0,item.leaseToken,{authorizationMode:'NATIVE_FLOW_V1'})).toMatchObject({granted:true,authorizationMode:'NATIVE_FLOW_V1',targetAccount:target});
});

it('refuses a native deadline too close to a quota boundary without creating a permit', async () => {
 const f=fixture(),item=await f.claim(); await f.proof(item);
 const plan=await f.quotas.resolve(f.db as any,f.db.rows('sendIntent')[0],f.db.rows('accountWriteState')[0],0,now);
 f.quotas.resolve.mockResolvedValue({...plan,budgets:plan.budgets.map(b=>({...b,windowEnd:new Date(now.getTime()+1500)}))});
 await expect(f.executions.start(auth,item.executionId,0,item.leaseToken,{authorizationMode:'NATIVE_FLOW_V1'})).rejects.toThrow('SEND_QUOTA_WINDOW_CLOSING');
 expect(f.db.rows('sendSegment')[0].status).toBe('PENDING');
 expect(f.db.rows('sendQuotaReservation')).toHaveLength(0);
});


it.each(['POST','REPLY'] as const)('retains a long native %s grant across actual autonomous handover and settles its original receipt once', async action => {
 const f=fixture(); await f.create('root','EXTENSION');
 if(action==='REPLY') {
  f.db.rows('sendIntent')[0].action='REPLY';
  f.db.rows('post')[0].settings=JSON.stringify({reply_to_tweet_id:'original-target'});
  f.db.seed('engageSentReply',{id:'saved-reply',organizationId:'org',projectId:'project',postId:'root',opportunityId:'opportunity'});
 }
 const item=(await f.executions.claim(auth,{requestId:`native-${action}`,action})).items[0];
 await f.proof(item);
 const grant=await f.executions.start(auth,item.executionId,0,item.leaseToken,{authorizationMode:'NATIVE_FLOW_V1'});
 const deadline=new Date(now.getTime()+600_000);
 expect(grant).toMatchObject({granted:true,authorizationMode:'NATIVE_FLOW_V1',executionDeadline:deadline.toISOString()});
 vi.setSystemTime(new Date(now.getTime()+179_999));
 f.db.rows('userOrganization')[0].role='ADMIN';
 const modes=new SendModeService(f.db);
 expect(await modes.save('org','user',{mode:'AUTONOMOUS',expectedRevision:1,requestId:`handover-${action}`,expectedOrganizationId:'org',expectedUserId:'user'})).toMatchObject({mode:'AUTONOMOUS',controlledDrain:{remainingCount:1}});
 await f.service.recoverExpiredAccountWriters();
 expect(f.db.rows('sendExecution')[0]).toMatchObject({status:'SENDING',leaseExpiresAt:deadline});
 expect(f.db.rows('sendIntent')[0]).toMatchObject({status:'SENDING',activeExecutionId:item.executionId});
 expect(f.db.rows('sendSegment')[0]).toMatchObject({status:'AUTHORIZED',submitBefore:deadline});
 expect(f.db.rows('accountWriteState')[0].activeExecutionId).toBe(item.executionId);
 expect(f.db.rows('sendQuotaReservation')).toHaveLength(1);
 expect(f.db.rows('sendQuotaReservation')[0].state).toBe('HELD');
 expect(f.db.rows('sendQuotaBucket')[0]).toMatchObject({heldUnits:1,confirmedUnits:0});
 await expect(modes.beginBrowserWrite('org','user',{expectedOrganizationId:'org',expectedUserId:'user',requestId:`competing-${action}`,platform:'x',contentHash:'a'.repeat(64)})).rejects.toThrow('CONTROLLED_ACCOUNT_DRAIN_REQUIRED');
 const outcome={eventId:`native-confirmed-${action}`,status:'confirmed' as const,platformId:'321',url:'https://x.com/alice/status/321'};
 await f.executions.outcome(auth,item.executionId,0,item.leaseToken,outcome);
 await f.executions.outcome(auth,item.executionId,0,item.leaseToken,outcome);
 expect(f.db.rows('sendExecution')[0].status).toBe('SUCCEEDED');
 expect(f.db.rows('sendIntent')[0]).toMatchObject({status:'SUCCEEDED',activeExecutionId:null});
 expect(f.db.rows('post')[0]).toMatchObject({state:'PUBLISHED',releaseId:'321',releaseURL:outcome.url});
 expect(f.db.rows('sendQuotaReservation')).toHaveLength(1);
 expect(f.db.rows('sendQuotaReservation')[0].state).toBe('COMMITTED');
 expect(f.db.rows('sendQuotaBucket')[0]).toMatchObject({heldUnits:0,confirmedUnits:1});
 expect(f.db.rows('sendOutcomeEvent').filter(event=>event.eventId===outcome.eventId)).toHaveLength(1);
 expect(f.db.rows('accountWriteState')[0].activeExecutionId).toBeNull();
});


it.each([null, new Date('2020-01-01T00:00:00Z')])('claims and authorizes a bound account with legacy verification expiry %s', async verificationExpiresAt => {
  const f = fixture();
  f.db.rows('extensionNodeSession')[0].verificationExpiresAt = verificationExpiresAt;
  const item = await f.claim();
  expect(item).toBeDefined();
  await f.proof(item);
  const permit = await f.executions.start(auth, item.executionId, 0, item.leaseToken);
  expect(permit.granted).toBe(true);
});

it('lets a Reply-capable YouTube node claim a text comment and rejects a different video receipt', async () => {
  const f = fixture();
  await f.create('root', 'EXTENSION');
  const video = '5tigibIvyFo';
  const url = `https://www.youtube.com/watch?v=${video}`;
  const actor = { platform: 'youtube', id: 'UC1234567890123456789012', namespace: 'youtube.channel_id', evidence: 'LIVE_PAGE_ACTOR' };
  Object.assign(f.db.rows('post')[0], {
    providerIdentifier: 'youtube', source: 'engage', image: '[]',
    settings: JSON.stringify({ replyToId: video, replyUrl: url }),
  });
  Object.assign(f.db.rows('sendIntent')[0], { platform: 'youtube', action: 'REPLY', target: { id: actor.id, idNamespace: actor.namespace } });
  Object.assign(f.db.rows('integration')[0], { providerIdentifier: 'youtube', internalId: actor.id, identityNamespace: actor.namespace });
  Object.assign(f.db.rows('extensionNodeSession')[0], { platform: 'youtube', accountIdentity: { id: actor.id, namespace: actor.namespace } });
  const node = f.db.rows('extensionNode')[0];
  const body = { action: 'REPLY' as const, authorizationMode: 'NATIVE_FLOW_V1' as const };
  node.capabilities = { youtube: { post: true, reply: false, strictAccountVerification: true } };
  expect((await f.executions.claim(auth, { ...body, requestId: 'old-extension' })).items).toEqual([]);
  node.capabilities.youtube.reply = true;
  const [item] = (await f.executions.claim(auth, { ...body, requestId: 'new-extension' })).items;
  expect(item?.action).toBe('REPLY');
  await f.proof(item, actor);
  expect((await f.executions.start(auth, item.executionId, 0, item.leaseToken, body)).granted).toBe(true);
  const receipt = { status: 'confirmed' as const, platformId: 'comment123', eventId: 'comment-receipt' };
  await expect(f.executions.outcome(auth, item.executionId, 0, item.leaseToken, {
    ...receipt, url: 'https://www.youtube.com/watch?v=abcdefghijk&lc=comment123',
  })).rejects.toThrow('PLATFORM_RESULT_REQUIRED');
  await f.executions.outcome(auth, item.executionId, 0, item.leaseToken, { ...receipt, url: `${url}&lc=comment123` });
  expect(f.db.rows('post')[0]).toMatchObject({ state: 'PUBLISHED', releaseId: 'comment123', releaseURL: `${url}&lc=comment123` });
});

describe('local video account occupancy and late receipts', () => {
  const youtubeActor = { platform: 'youtube', id: 'UC1234567890123456789012', namespace: 'youtube.channel_id', evidence: 'LIVE_PAGE_ACTOR' };
  const videoId = 'DraftVid123';
  const videoUrl = `https://www.youtube.com/watch?v=${videoId}`;
  const native = { action: 'POST' as const, authorizationMode: 'NATIVE_FLOW_V1' as const };

  async function videoAttempt(authorized = true, platform: 'youtube' | 'tiktok' | 'douyin' | 'xiaohongshu' = 'youtube', photos?: string[], article = false) {
    const actor = platform === 'youtube' ? youtubeActor : {
      platform, id: '1234567890123456789', namespace: platform === 'xiaohongshu' ? 'xiaohongshu.account' : `${platform}.user_id`, evidence: 'LIVE_PAGE_ACTOR',
    };
    const f = fixture();
    await f.create('root', 'EXTENSION');
    const image = JSON.stringify(article ? [] : photos ? photos.map(path => ({ path })) : [{
      storageType: 'local_opfs', localAssetId: 'b5e59cb0-2914-4fd0-b091-32e9e49289a3',
      ownerNodeId: 'node', fileSize: 4096, fileName: 'video.mp4', mimeType: 'video/mp4',
    }]);
    Object.assign(f.db.rows('post')[0], { providerIdentifier: platform, image, ...(article ? { title: 'Article', content: '文'.repeat(1254) } : {}),
      settings: JSON.stringify(platform === 'youtube'
        ? { title: 'Local video', type: 'unlisted', selfDeclaredMadeForKids: 'no' }
        : { privacy_level: 'SELF_ONLY', ...(article ? { article: true } : {}) }) });
    Object.assign(f.db.rows('sendIntent')[0], { platform, target: { id: actor.id, idNamespace: actor.namespace, ...(photos ? { handle: 'alice' } : {}) } });
    Object.assign(f.db.rows('integration')[0], { providerIdentifier: platform, internalId: actor.id, identityNamespace: actor.namespace });
    Object.assign(f.db.rows('extensionNodeSession')[0], { platform,
      accountIdentity: { id: actor.id, namespace: actor.namespace } });
    Object.assign(f.db.rows('extensionNode')[0], { registeredByUserId: 'user', capabilities: {
      [platform]: { post: true, strictAccountVerification: true },
    } });
    if (platform === 'xiaohongshu') {
      expect((await f.executions.claim(auth, { ...native, requestId: 'old-client' })).items).toEqual([]);
      if (article) expect(await f.executions.claim(auth, {
        ...native, requestId: 'media-only', xiaohongshuMedia: true,
      })).toMatchObject({ items: [], reason: 'XIAOHONGSHU_ARTICLE_EXTENSION_REQUIRED' });
    } else if (photos) {
      const previousClient = await f.executions.claim(auth, { ...native, requestId: 'old-photo-client' });
      expect(previousClient).toMatchObject({ items: [], reason: `${platform.toUpperCase()}_PHOTO_EXTENSION_REQUIRED` });
    }
    const [original] = (await f.executions.claim(auth, {
      ...native, requestId: 'original', ...(platform === 'xiaohongshu' ? { xiaohongshuMedia: true, xiaohongshuArticle: true } : photos ? platform === 'douyin' ? { douyinPhotoPost: true } : { tiktokPhotoPost: true } : {}),
    })).items;
    let permit: Awaited<ReturnType<typeof f.executions.start>> | undefined;
    if (authorized) {
      await f.proof(original, actor);
      permit = await f.executions.start(auth, original.executionId, 0, original.leaseToken, native);
    }
    return { ...f, original, permit, scope: { executionId: original.executionId, videoId } };
  }

  it.each(['video', 'image', 'article'])('requires a capable node and a matching Xiaohongshu %s receipt', async kind => {
    const f = await videoAttempt(true, 'xiaohongshu', kind === 'image' ? ['https://cdn.example/a.jpg'] : undefined, kind === 'article');
    const { executionId, leaseToken } = f.original;
    expect(f.permit?.occupancyLeaseExpiresAt).toBeTruthy();
    const platformId = 'abcdef123456789012345678';
    const result = { eventId: 'native', status: 'confirmed' as const, platformId };
    await expect(f.executions.outcome(auth, executionId, 0, leaseToken, {
      ...result, url: 'https://www.xiaohongshu.com/explore/another',
    })).rejects.toThrow('PLATFORM_RESULT_REQUIRED');
    await f.executions.outcome(auth, executionId, 0, leaseToken, {
      ...result, url: 'https://www.xiaohongshu.com/explore/' + platformId,
    });
    expect(f.db.rows('sendIntent')[0].status).toBe('SUCCEEDED');
  });

  it.each([
    { code: 'DOUYIN_POST_ROW_UNVERIFIED', blocked: false },
    { code: 'DOUYIN_RECEIPT_AMBIGUOUS', blocked: true },
    { code: 'DOUYIN_POST_ROW_UNVERIFIED', blocked: true, url: 'https://www.douyin.com/note/1234567890123456789' },
  ])('uses saved Douyin clues for both retry decisions ($code, blocked=$blocked)', async ({ code, blocked, url }) => {
    const f = await videoAttempt(true, 'douyin', ['https://cdn.example/a.jpg']);
    const { executionId, leaseToken } = f.original;
    await f.executions.outcome(auth, executionId, 0, leaseToken, {
      eventId: 'lost', status: 'unknown', ...(url ? { url } : {}), evidence: `Phase: SUBMITTING; code: ${code}.`,
    });
    vi.setSystemTime(+now + 180_000);
    const review = await f.service.postReview('org', 'user', executionId, 'root');
    expect(review.canRetryUnconfirmed).toBe(!blocked);
    const retry = f.service.retryUnconfirmedPost('org', 'user', executionId, 'root', {
      requestId: 'website-retry', expectedResolutionRevision: 0, confirmDuplicateRisk: true, type: 'now',
    });
    if (blocked) await expect(retry).rejects.toThrow('SEND_PUBLICATION_REVIEW_REQUIRED');
    else await expect(retry).resolves.toBeDefined();
  });

  it.each([
    { video: true, optIn: true, minutes: 120 },
    { video: true, optIn: true, minutes: 15, quota: true },
    { video: true, optIn: true, minutes: 30, windowEnd: '12:30', timezone: 'UTC' },
    { video: true, optIn: true, minutes: 45, windowEnd: '00:45', timezone: 'Pacific/Fiji' },
    { video: true, optIn: false, minutes: 10 },
    { video: true, optIn: false, minutes: 5, windowEnd: '12:05', timezone: 'UTC' },
    { video: false, optIn: true, minutes: 10 },
  ])('limits X permits by payload, client and window ($video, $optIn, $minutes)', async ({ video, optIn, minutes, windowEnd, timezone, quota }) => {
    const f = fixture();
    await f.create('root', 'EXTENSION');
    if (quota) {
      const plan = await f.quotas.resolve(f.db as any, f.db.rows('sendIntent')[0], f.db.rows('accountWriteState')[0], 0, now);
      f.quotas.resolve.mockResolvedValue({ ...plan, budgets: plan.budgets.map(b => ({
        ...b, windowEnd: new Date(now.getTime() + 15 * 60_000 + 1000),
      })) });
    }
    if (windowEnd) {
      f.quotas.resolve.mockRestore();
      f.db.seed('settings', { key: 'platform_pacing', value: { platforms: {
        x: { window: { windowStart: timezone === 'UTC' ? '11:00' : '23:00', windowEnd, timezone } },
      } } });
    }
    if (video) f.db.rows('post')[0].image = JSON.stringify([{ storageType: 'local_opfs',
      localAssetId: 'b5e59cb0-2914-4fd0-b091-32e9e49289a3', ownerNodeId: 'node',
      fileSize: 53221562, fileName: 'video.mp4', mimeType: 'video/mp4' }]);
    const [item] = (await f.executions.claim(auth, { ...native, xLocalVideo: true, requestId: 'x-duration' })).items;
    await f.proof(item);
    const permit = await f.executions.start(auth, item.executionId, 0, item.leaseToken,
      { ...native, ...(optIn ? { xLocalVideoRenewal: true } : {}) });
    const deadline = new Date(now.getTime() + minutes * 60_000);
    expect(permit).toMatchObject({ granted: true, submitBefore: deadline.toISOString() });
    const lease = video && optIn ? new Date(now.getTime() + 120_000) : deadline;
    expect(permit).toMatchObject(video && optIn ? { occupancyLeaseExpiresAt: lease.toISOString() } : {});
    if (!video || !optIn) expect(permit).not.toHaveProperty('occupancyLeaseExpiresAt');
    expect(f.db.rows('sendExecution')[0].leaseExpiresAt).toEqual(lease);
    if (video && !optIn) {
      vi.setSystemTime(new Date(+now + 120_001));
      await expect(f.executions.renew(auth, item.executionId, item.leaseToken)).rejects.toThrow('SEND_LEASE_NOT_RENEWABLE');
      const account = f.db.rows('accountWriteState')[0];
      expect((await releaseExpiredAccountWriterIn(f.db as any, account, new Date())).activeExecutionId).toBe(item.executionId);
    }
  });

  async function abandonedXUpload() {
    const f = fixture();
    await f.create('root', 'EXTENSION');
    f.db.rows('post')[0].image = JSON.stringify([{ storageType: 'local_opfs',
      localAssetId: 'b5e59cb0-2914-4fd0-b091-32e9e49289a3', ownerNodeId: 'node',
      fileSize: 53221562, fileName: 'video.mp4', mimeType: 'video/mp4' }]);
    const claim = { ...native, xLocalVideo: true as const, requestId: 'upload' };
    const [item] = (await f.executions.claim(auth, claim)).items;
    await f.proof(item);
    const { executionId, leaseToken } = item;
    await f.executions.start(auth, executionId, 0, leaseToken, { ...native, xLocalVideoRenewal: true });
    const renew = () => f.executions.renew(auth, executionId, leaseToken);
    vi.setSystemTime(new Date(+now + 30_000));
    expect(await renew()).toMatchObject({ leaseExpiresAt: new Date(+now + 150_000).toISOString() });
    expect(f.db.rows('sendSegment')[0].submitBefore).toEqual(new Date(+now + 7_200_000));
    const account = f.db.rows('accountWriteState')[0];
    vi.setSystemTime(new Date(+now + 120_001));
    expect((await releaseExpiredAccountWriterIn(f.db as any, account, new Date())).activeExecutionId).toBe(executionId);
    vi.setSystemTime(new Date(+now + 150_001));
    await expect(renew()).rejects.toThrow('SEND_LEASE_NOT_RENEWABLE');
    expect((await releaseExpiredAccountWriterIn(f.db as any, account, new Date())).activeExecutionId).toBeNull();
    expect(f.db.rows('sendIntent')[0]).toMatchObject({ status: 'RECONCILING', activeExecutionId: executionId });
    expect(f.db.rows('sendSegment')[0].status).toBe('UNKNOWN');
    return { f, executionId, leaseToken, claim };
  }

  it('settles attended X absence after lease and cooldown, without accepting a generic stop or replaying the upload', async () => {
    const { f, executionId } = await abandonedXUpload();
    f.db.rows('extensionNode')[0].registeredByUserId = 'user';
    const preview = () => f.service.postReview('org', 'user', executionId, 'root');
    const review = (revision = 0) => f.service.reviewPostNotSent('org', 'user', executionId, 'root', {
      eventId: 'review', expectedResolutionRevision: revision, reviewedNotSent: true, draftsClosed: true,
    });
    expect(await preview()).toMatchObject({ canReviewNotSent: false, canRetryUnconfirmed: false });
    await expect(review()).rejects.toThrow('SEND_POST_REVIEW_NOT_SETTLED');
    vi.setSystemTime(new Date(+now + 360_000));
    expect(await preview()).toMatchObject({ canReviewNotSent: true, expectedResolutionRevision: 0 });
    await expect(review(1)).rejects.toThrow('SEND_RESOLUTION_REVISION_CONFLICT');
    const execution = f.db.rows('sendExecution')[0];
    await expect(f.service.outcomeIn(f.db as any, execution, 0, {
      eventId: 'generic', status: 'definitely_not_submitted', stopped: true, evidence: 'Browser stopped',
    }, new Date())).rejects.toThrow('STOP_CONFIRMATION_REQUIRED');
    f.db.rows('accountWriteState')[0].activeExecutionId = 'different-writer';
    await expect(review()).rejects.toThrow('SEND_POST_REVIEW_NOT_SETTLED');
    f.db.rows('accountWriteState')[0].activeExecutionId = null;
    expect(await review()).toEqual({ status: 'retryable' });
    expect(await review()).toEqual({ status: 'retryable' });
    expect(f.db.rows('sendSegment')[0].status).toBe('NOT_SUBMITTED');
    expect(f.db.rows('sendIntent')[0]).toMatchObject({ status: 'FAILED_FINAL', activeExecutionId: null });
    expect(f.db.rows('sendOutcomeEvent')).toHaveLength(1);
    expect(f.db.rows('sendExecution')).toHaveLength(1);
  });

  it('fences an abandoned X upload and accepts a late receipt once without replay or displacing another writer', async () => {
    const { f, executionId, leaseToken, claim } = await abandonedXUpload();
    vi.setSystemTime(new Date(+now + 360_000));
    await expect(f.executions.claim(auth, { ...claim, requestId: 'no-replay' })).resolves.toMatchObject({ items: [] });
    f.db.rows('accountWriteState')[0].activeExecutionId = 'later-writer';
    expect(f.db.rows('accountWriteState')[0].activeExecutionId).toBe('later-writer');
    const receipt = { status: 'confirmed' as const, eventId: 'x-late', platformId: '321', url: 'https://x.com/alice/status/321' };
    await f.executions.outcome(auth, executionId, 0, leaseToken, receipt);
    await f.executions.outcome(auth, executionId, 0, leaseToken, receipt);
    expect(f.db.rows('post')[0]).toMatchObject({ state: 'PUBLISHED', releaseId: '321' });
    expect(f.db.rows('accountWriteState')[0].activeExecutionId).toBe('later-writer');
    expect(f.db.rows('sendOutcomeEvent')).toHaveLength(1);
  });

  it('only claims local X video for the owning browser with explicit support', async () => {
    const f = fixture();
    await f.create('root', 'EXTENSION');
    const post = f.db.rows('post')[0];
    const video = { storageType: 'local_opfs', localAssetId: 'b5e59cb0-2914-4fd0-b091-32e9e49289a3',
      ownerNodeId: 'node', fileSize: 53221562, fileName: 'video.mp4', mimeType: 'video/mp4' };
    post.image = JSON.stringify([video]);
    await expect(f.executions.claim(auth, { ...native, requestId: 'old-client' })).resolves.toMatchObject({ items: [] });
    const claim = { ...native, xLocalVideo: true as const };
    post.image = JSON.stringify([{ ...video, ownerNodeId: 'other' }]);
    await expect(f.executions.claim(auth, { ...claim, requestId: 'foreign' })).resolves.toMatchObject({ items: [] });
    post.image = JSON.stringify([video]);
    const { items } = await f.executions.claim(auth, { ...claim, requestId: 'owner' });
    expect(items[0].segments[0]).toMatchObject({ image: post.image, mediaUrls: [] });
    const item = items[0];
    const stop = { eventId: 'missing-file', journalDigest: sendHash('missing'), permitHash: '',
      lastPhase: 'PREPARED' as const, noPendingSubmit: true as const, executorStoppedAt: now.toISOString(),
      failureCode: 'LOCAL_MEDIA_MISSING' as const };
    await expect(f.executions.stop(auth, item.executionId, 0, item.leaseToken, stop))
      .resolves.toMatchObject({ status: 'definitely_not_submitted' });
    expect(f.db.rows('post')[0].error).toBe('LOCAL_MEDIA_MISSING');
  });

  it.each([1, 2])('claims a TikTok post with %s photos and accepts only the photo receipt', async count => {
    const photos = ['https://example.com/cover.jpg', 'https://example.com/second.webp'].slice(0, count);
    const f = await videoAttempt(true, 'tiktok', photos);
    const { executionId, leaseToken, segments } = f.original;
    expect(segments).toEqual([expect.objectContaining({ mediaUrls: photos })]);
    expect(f.permit).toMatchObject({ granted: true, occupancyLeaseExpiresAt: expect.any(String) });
    const platformId = '7717599013259906324';
    const outcome = { eventId: 'photo-receipt', status: 'confirmed' as const, platformId };
    await expect(f.executions.outcome(auth, executionId, 0, leaseToken,
      { ...outcome, url: `https://www.tiktok.com/@alice/video/${platformId}` })).rejects.toThrow('PLATFORM_RESULT_REQUIRED');
    const url = `https://www.tiktok.com/@alice/photo/${platformId}`;
    await f.executions.outcome(auth, executionId, 0, leaseToken, { ...outcome, url });
    await f.executions.outcome(auth, executionId, 0, leaseToken, { ...outcome, url });
    expect(f.db.rows('post')[0]).toMatchObject({ state: 'PUBLISHED', releaseURL: url });
    expect(f.db.rows('sendOutcomeEvent').filter(event => event.eventId === outcome.eventId)).toHaveLength(1);
  });

  it('keeps a historical TikTok retry unclaimable until the original account is confirmed', async () => {
    const f = await videoAttempt(true, 'tiktok');
    const { executionId, leaseToken } = f.original;
    await f.executions.outcome(auth, executionId, 0, leaseToken, { eventId: 'lost', status: 'unknown' });
    vi.setSystemTime(+now + 180_000);
    await f.service.retryUnconfirmedPost('org', 'user', executionId, 'root',
      { requestId: 'old-client', expectedResolutionRevision: 0, confirmDuplicateRisk: true });
    // Reproduce the older stored shape after the organization switched back to Controlled.
    const intent = f.db.rows('sendIntent')[0];
    intent.context = { manualPostNow: true };
    delete f.db.rows('sendExecution')[0].context.explicitAccountSelection;
    f.db.rows('settings')[0].updatedAt = new Date();
    const session = f.db.rows('extensionNodeSession')[0];
    session.verificationExpiresAt = new Date(Date.now() + 300_000);
    const actor = { id: session.accountIdentity.id, idNamespace: session.accountIdentity.namespace };
    f.bindings.resolveForEnqueueInTransaction.mockResolvedValue({
      integrationId: 'account', providerIdentifier: 'tiktok', bindingSource: 'EXPLICIT',
      bindingRevision: null, canonicalAccountKey: intent.canonicalAccountKey, targetAccount: actor,
    });
    const claim = (requestId: string) => f.executions.claim(auth, { ...native, rootPostId: 'root', requestId });
    await expect(claim('first')).resolves.toMatchObject({ items: [], reason: 'SEND_BINDING_RECONFIRMATION_REQUIRED' });
    await expect(f.service.postReview('org', 'user', executionId, 'root')).resolves.toMatchObject({
      canRetryUnconfirmed: true, reconfirmIntegrationId: 'account',
    });
    await expect(claim('poll')).resolves.toMatchObject({ items: [], reason: 'SEND_BINDING_RECONFIRMATION_REQUIRED' });
    expect(f.db.rows('sendExecution')).toHaveLength(1);
    const submit = (requestId: string) => f.service.retryUnconfirmedPost('org', 'user', executionId, 'root', {
      requestId, expectedResolutionRevision: 1, confirmedIntegrationId: 'account', confirmDuplicateRisk: true,
    });
    const results = await Promise.allSettled([submit('one'), submit('two')]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(f.db.rows('sendExecution')).toHaveLength(1);
    expect(f.db.rows('sendSegment')[0].status).toBe('UNKNOWN');
    await expect(claim('poll')).resolves.toMatchObject({ items: [] });
    f.db.rows('extensionNodeSession')[0].accountIdentity = { id: '987654321', namespace: actor.idNamespace };
    await expect(claim('wrong-actor')).resolves.toMatchObject({ items: [] });
    f.db.rows('extensionNodeSession')[0].accountIdentity = { id: actor.id, namespace: actor.idNamespace };
    f.db.rows('accountWriteState')[0].nextWriteNotBefore = new Date(Date.now() + 60_000);
    await expect(claim('paced')).resolves.toMatchObject({ items: [] });
    vi.advanceTimersByTime(60_000);
    await expect(claim('ready')).resolves.toMatchObject({ items: [{ integrationId: 'account', sendIntentId: intent.id }] });
    expect(f.db.rows('sendSegment')[1].authorizedAt).toBeFalsy();
  });

  it.each([
    { url: 'https://www.tiktok.com/@alice/video/7717599013259906324' },
    { evidence: 'Phase: SUBMITTING; code: TIKTOK_POST_ROW_UNVERIFIED.' },
  ])('blocks a TikTok retry with an observed video after duplicate-risk confirmation (%j)', async clue => {
    const f = await videoAttempt(true, 'tiktok');
    const { executionId, leaseToken } = f.original;
    await f.executions.outcome(auth, executionId, 0, leaseToken, { eventId: 'lost', status: 'unknown', ...clue });
    await f.executions.outcome(auth, executionId, 0, leaseToken, { eventId: 'timeout', status: 'unknown' });
    expect(f.db.rows('sendOutcomeEvent')).toHaveLength(2);
    vi.setSystemTime(+now + 180_000);
    expect(await f.service.postReview('org', 'user', executionId, 'root')).toMatchObject({
      canRetryUnconfirmed: false, canReviewNotSent: false, retryBlockedReason: 'SEND_PUBLICATION_REVIEW_REQUIRED',
    });
    await expect(f.service.retryUnconfirmedPost('org', 'user', executionId, 'root', {
      requestId: 'website-retry', expectedResolutionRevision: 0, confirmDuplicateRisk: true, type: 'now',
    })).rejects.toThrow('SEND_PUBLICATION_REVIEW_REQUIRED');
    await expect(f.service.reviewPostNotSent('org', 'user', executionId, 'root', {
      eventId: 'absence', expectedResolutionRevision: 0, reviewedNotSent: true, draftsClosed: true,
    })).rejects.toThrow('SEND_PUBLICATION_REVIEW_REQUIRED');
    const savedSegment = f.db.rows('sendSegment')[0];
    vi.setSystemTime(savedSegment.submitBefore);
    await expect(f.executions.stop(auth, executionId, 0, leaseToken, {
      eventId: 'stop', executorStoppedAt: new Date().toISOString(), lastPhase: 'CANCELLED_BEFORE_SUBMIT',
      journalDigest: 'a'.repeat(64), permitHash: savedSegment.permitHash, noPendingSubmit: true,
    })).rejects.toThrow('SEND_PUBLICATION_REVIEW_REQUIRED');
    expect(f.db.rows('sendIntent')[0]).toMatchObject({ status: 'RECONCILING', activeExecutionId: executionId });
    expect(f.db.rows('sendSegment')[0]).toMatchObject({ status: 'UNKNOWN', result: clue });
    expect(f.db.rows('sendExecution')).toHaveLength(1);
  });

  it('keeps a previously queued TikTok retry with saved evidence unclaimable', async () => {
    const f = await videoAttempt(true, 'tiktok');
    const { executionId, leaseToken } = f.original;
    await f.executions.outcome(auth, executionId, 0, leaseToken, { eventId: 'lost', status: 'unknown' });
    vi.setSystemTime(+now + 180_000);
    await f.service.retryUnconfirmedPost('org', 'user', executionId, 'root', {
      requestId: 'previous-client', expectedResolutionRevision: 0, confirmDuplicateRisk: true,
    });
    const oldSegment = f.db.rows('sendSegment')[0];
    oldSegment.result = { ...oldSegment.result, platformId: '7717599013259906324' };
    f.db.rows('extensionNodeSession')[0].verificationExpiresAt = new Date(Date.now() + 300_000);
    await expect(f.executions.claim(auth, { ...native, rootPostId: 'root', requestId: 'should-hold' }))
      .resolves.toMatchObject({ items: [], reason: 'SEND_PUBLICATION_REVIEW_REQUIRED' });
    expect(f.db.rows('sendIntent')[0]).toMatchObject({ status: 'QUEUED', activeExecutionId: null });
    expect(f.db.rows('sendExecution')).toHaveLength(1);
  });

  it('allows only an explicit TikTok retry after three minutes while the upload cap is still live', async () => {
    const f = await videoAttempt(true, 'tiktok');
    const { executionId, leaseToken } = f.original;
    await f.executions.outcome(auth, executionId, 0, leaseToken, { eventId: 'lost', status: 'unknown' });
    const review = () => f.service.postReview('org', 'user', executionId, 'root');
    const retry = (confirmDuplicateRisk?: boolean) => f.service.retryUnconfirmedPost('org', 'user', executionId, 'root',
      { requestId: 'manual', expectedResolutionRevision: 0, confirmDuplicateRisk });
    vi.setSystemTime(+now + 179_999);
    await expect(review()).resolves.toMatchObject({ canRetryUnconfirmed: false, retryAvailableAt: new Date(+now + 180_000).toISOString() });
    await expect(retry(true)).rejects.toThrow('SEND_POST_REVIEW_NOT_SETTLED');
    vi.setSystemTime(+now + 180_000);
    expect(f.db.rows('sendSegment')[0].submitBefore.getTime()).toBeGreaterThan(Date.now());
    await expect(review()).resolves.toMatchObject({ canRetryUnconfirmed: true });
    await expect(retry()).rejects.toThrow('SEND_DUPLICATE_RISK_CONFIRMATION_REQUIRED');
    expect(f.db.rows('sendIntent')[0].status).toBe('RECONCILING');
    await expect(retry(true)).resolves.toMatchObject({ status: 'QUEUED' });
    expect(f.db.rows('sendSegment')[0].status).toBe('UNKNOWN');
  });

  async function uncertainVideo() {
    const f = await videoAttempt();
    const { original, scope } = f;
    await f.executions.outcome(auth, original.executionId, 0, original.leaseToken, { eventId: 'lost', status: 'unknown', url: videoUrl });
    vi.setSystemTime(new Date(+now + 180_000));
    const retry = (youtubeDraft?: typeof scope) => f.service.retryUnconfirmedPost('org', 'user', original.executionId, 'root', {
      requestId: 'retry', expectedResolutionRevision: 0, confirmDuplicateRisk: true, ...(youtubeDraft ? { type: 'youtube-draft', youtubeDraft } : {}),
    });
    return { ...f, original, scope, retry };
  }

  function preSaveProof(f: Awaited<ReturnType<typeof videoAttempt>>, kind: 'verified_draft' | 'upload_not_dispatched') {
    return {
      failureCode: 'YOUTUBE_PRE_SAVE_STOPPED' as const,
      eventId: 'stopped',
      journalDigest: '0'.repeat(64),
      permitHash: f.permit?.permit ? hashSecret(f.permit.permit) : '',
      lastPhase: f.permit ? 'CANCELLED_BEFORE_SUBMIT' : 'PREPARED',
      noPendingSubmit: true as const,
      executorStoppedAt: now.toISOString(),
      youtubeStop: { kind, fencingVersion: f.original.fencingVersion, ...(kind === 'verified_draft' ? { videoId } : {}) },
    };
  }

  it.each([
    ['verified_draft', true],
    ['upload_not_dispatched', true],
    ['upload_not_dispatched', false],
  ] as const)('allows manual retry of the same Post three minutes after %s proof with authorization %s', async (kind, authorized) => {
    const f = await videoAttempt(authorized);
    const acknowledgedAt = new Date(now.getTime() + 10_000);
    vi.setSystemTime(acknowledgedAt);
    const retryAt = new Date(now.getTime() + 180_000);
    const proof = preSaveProof(f, kind);
    const close = () => f.executions.stop(auth, f.original.executionId, 0, f.original.leaseToken, proof);
    await expect(close()).resolves.toMatchObject({ status: 'definitely_not_submitted' });
    vi.setSystemTime(new Date(+retryAt - 1));
    await expect(close()).resolves.toMatchObject({ status: 'definitely_not_submitted' });
    expect(f.db.rows('post')[0].state).toBe('ERROR');
    await f.service.retry('org', 'root', 'user', new Date(), true);
    expect(f.db.rows('post')[0]).toMatchObject({ id: 'root', state: 'QUEUE', publishDate: retryAt });
    expect(f.db.rows('sendIntent')[0]).toMatchObject({ status: 'QUEUED', activeExecutionId: null, hasConfirmedSegments: false });
    expect(f.db.rows('sendExecution')[0]).toMatchObject({ id: f.original.executionId, status: 'FAILED_FINAL' });
    expect(f.db.rows('sendSegment')[0]).toMatchObject({
      status: 'NOT_SUBMITTED', result: { failureCode: 'YOUTUBE_PRE_SAVE_STOPPED', retryNotBefore: retryAt.toISOString() },
    });
    expect(f.db.rows('sendQuotaReservation').map(row => row.state)).toEqual(authorized ? ['RELEASED'] : []);
    await expect(f.service.retry('org', 'root', 'user', new Date(), true)).rejects.toThrow('SEND_RETRY_UNSAFE');
    await expect(f.executions.claim(auth, { ...native, rootPostId: 'root', requestId: 'early', youtubeDraftRetry: true }))
      .resolves.toMatchObject({ items: [] });
    vi.setSystemTime(retryAt);
    if (kind === 'verified_draft') await expect(f.executions.claim(auth, { ...native, rootPostId: 'root', requestId: 'old' }))
      .resolves.toMatchObject({ items: [], reason: 'YOUTUBE_DRAFT_RETRY_REQUIRED' });
    const [replacement] = (await f.executions.claim(auth, { ...native, rootPostId: 'root', requestId: 'next', youtubeDraftRetry: true })).items;
    expect(replacement.segments).toMatchObject([{ id: 'root' }]);
    expect(replacement.youtubeDraft).toEqual(kind === 'verified_draft' ? f.scope : undefined);
    if (kind === 'verified_draft') {
      await f.proof(replacement, youtubeActor);
      await expect(f.executions.start(auth, replacement.executionId, 0, replacement.leaseToken, {
        ...native, localVideoDraftResume: true,
      })).resolves.toMatchObject({ granted: true });
    }
  });

  it.each([false, true])('accepts only a current fenced Douyin stop (photo=%s)', async photo => {
    const f = await videoAttempt(true, 'douyin', photo ? ['https://cdn.example/a.jpg'] : undefined);
    const { youtubeStop: _, ...proof } = preSaveProof(f, 'upload_not_dispatched');
    const stop = (at: string, fencingVersion = f.original.fencingVersion) =>
      f.executions.stop(auth, f.original.executionId, 0, f.original.leaseToken, {
        ...proof, executorStoppedAt: at, failureCode: 'DOUYIN_PRE_PUBLISH_STOPPED', douyinStop: { fencingVersion },
      });
    await expect(stop(new Date(+now + 1000).toISOString())).rejects.toThrow('STOP_CONFIRMATION_REQUIRED');
    await expect(stop(now.toISOString(), f.original.fencingVersion + 1)).rejects.toThrow('STOP_CONFIRMATION_REQUIRED');
    await stop(now.toISOString());
    expect(f.db.rows('sendSegment')[0].status).toBe('NOT_SUBMITTED');
  });

  function prePublishProof(f: Awaited<ReturnType<typeof videoAttempt>>) {
    const { youtubeStop: _, ...proof } = preSaveProof(f, 'upload_not_dispatched');
    return { ...proof, failureCode: 'TIKTOK_PRE_PUBLISH_STOPPED' as const,
      tiktokStop: { fencingVersion: f.original.fencingVersion } };
  }


  it.each(['tiktok', 'youtube'] as const)('returns an old automatically queued %s stop to manual retry', async platform => {
    const f = await videoAttempt(true, platform);
    const proof = platform === 'tiktok' ? prePublishProof(f) : preSaveProof(f, 'verified_draft');
    await f.executions.stop(auth, f.original.executionId, 0, f.original.leaseToken, proof);
    const retryAt = new Date(+now + 180_000);
    const post = f.db.rows('post')[0];
    const intent = f.db.rows('sendIntent')[0];
    const event = f.db.rows('sendOutcomeEvent')[0];
    const receipt = structuredClone(f.db.rows('sendSegment')[0].result);
    // Old servers stored an automatic retry deadline in the outcome response and advanced the fence.
    Object.assign(f.db.rows('sendExecution')[0], { status: 'RETRY_REQUESTED', resolutionRevision: 0 });
    Object.assign(intent, { status: 'QUEUED', fencingVersion: intent.fencingVersion + 1 });
    Object.assign(post, { state: 'QUEUE', error: null, publishDate: retryAt });
    event.result.retryNotBefore = retryAt.toISOString();
    vi.setSystemTime(retryAt);
    const claim = (requestId: string) => f.executions.claim(auth, { ...native, rootPostId: 'root', requestId, youtubeDraftRetry: true });
    await expect(claim('no-user-retry')).resolves.toMatchObject({ items: [], reason: 'SEND_DEFINITELY_NOT_SUBMITTED' });
    expect(f.db.rows('sendExecution')).toHaveLength(1);
    expect(f.db.rows('sendExecution')[0].status).toBe('FAILED_FINAL');
    expect(f.db.rows('post')[0].state).toBe('ERROR');
    expect(f.db.rows('sendSegment')[0].result).toEqual(receipt);
    expect(f.db.rows('sendOutcomeEvent')[0].result.retryNotBefore).toBe(retryAt.toISOString());
    await expect(f.service.retry('org', 'root', 'user')).resolves.toMatchObject({ status: 'QUEUED' });
    const [replacement] = (await claim('after-user-retry')).items;
    expect(replacement.segments[0].id).toBe('root');
    expect(replacement.youtubeDraft).toEqual(platform === 'youtube' ? f.scope : undefined);
  });

  it('requires manual retry of a stopped TikTok Post and rechecks account pacing at the three-minute deadline', async () => {
    const f = await videoAttempt(true, 'tiktok');
    const proof = prePublishProof(f);
    const stop = () => f.executions.stop(auth, f.original.executionId, 0, f.original.leaseToken, proof);
    const retryAt = new Date(+now + 180_000);
    const claim = (requestId: string) => f.executions.claim(auth, { ...native, rootPostId: 'root', requestId });
    await expect(stop()).resolves.toMatchObject({ status: 'definitely_not_submitted' });
    await expect(stop()).resolves.toMatchObject({ status: 'definitely_not_submitted' });
    expect(f.db.rows('sendIntent')[0].status).toBe('FAILED_FINAL');
    await f.service.retry('org', 'root', 'user', new Date(), true);
    expect(f.db.rows('post')[0]).toMatchObject({ id: 'root', state: 'QUEUE', publishDate: retryAt });
    expect(f.db.rows('sendIntent')[0]).toMatchObject({ status: 'QUEUED', activeExecutionId: null, hasConfirmedSegments: false });
    expect(f.db.rows('accountWriteState')[0].activeExecutionId).toBeNull();
    expect(f.db.rows('sendQuotaReservation').map(row => row.state)).toEqual(['RELEASED']);
    expect(f.db.rows('sendOutcomeEvent')).toHaveLength(1);
    vi.setSystemTime(new Date(+retryAt - 1));
    await expect(claim('early')).resolves.toMatchObject({ items: [] });
    await expect(f.service.rescheduleQueuedPost('org', 'root', 'user', now, f.original.routeRevision, f.original.contentRevision, true))
      .resolves.toBeDefined();
    expect(f.db.rows('post')[0].publishDate).toEqual(retryAt);
    const pacedAt = new Date(+retryAt + 60_000);
    f.db.rows('accountWriteState')[0].nextWriteNotBefore = pacedAt;
    vi.setSystemTime(retryAt);
    await expect(claim('paced')).resolves.toMatchObject({ items: [], reason: 'ACCOUNT_COOLDOWN_ACTIVE' });
    vi.setSystemTime(pacedAt);
    f.quotas.resolve.mockRestore();
    const currentMinute = new Date().getUTCHours() * 60 + new Date().getUTCMinutes();
    const hhmm = (minute: number) => new Date((minute % 1440) * 60_000).toISOString().slice(11, 16);
    f.db.seed('settings', { key: 'platform_pacing', value: {
      platforms: { tiktok: { window: { windowStart: hhmm(currentMinute + 60), windowEnd: hhmm(currentMinute + 120), timezone: 'UTC' } } },
    } });
    await expect(claim('window-closed')).resolves.toMatchObject({ items: [], reason: 'PLATFORM_WRITE_WINDOW_CLOSED' });
    f.db.rows('settings').find(row => row.key === 'platform_pacing')!.value = {};
    const [replacement] = (await claim('ready')).items;
    expect(replacement.segments).toMatchObject([{ id: 'root' }]);
    expect(replacement.executionId).not.toBe(f.original.executionId);
  });

  it.each(['none', 'earlier', 'longer', 'updated', 'same deadline updated', 'historical', 'closed platform window'] as const)(
    'restores only the cooldown imposed by the expired TikTok execution (%s)', async existing => {
    const f = await videoAttempt(true, 'tiktok');
    const proof = prePublishProof(f);
    const retryAt = new Date(+now + 180_000);
    const earlyDeadline = new Date(+now + 240_000);
    const laterDeadline = new Date(+now + 45 * 60_000);
    const execution = f.db.rows('sendExecution')[0];
    execution.gapMs = 30 * 60_000;
    const imposedDeadline = new Date(+execution.leaseExpiresAt + 180_000);
    const account = () => f.db.rows('accountWriteState')[0];
    if (existing === 'earlier') account().nextWriteNotBefore = earlyDeadline;
    if (existing === 'longer') account().nextWriteNotBefore = laterDeadline;
    vi.setSystemTime(new Date(+now + 125_000));
    await f.service.recoverExpiredAccountWriters();
    expect(f.db.rows('sendSegment')[0].status).toBe('UNKNOWN');
    expect(f.db.rows('sendOutcomeEvent')).toHaveLength(0);
    expect(account().nextWriteNotBefore).toEqual(existing === 'longer' ? laterDeadline : imposedDeadline);
    if (existing === 'updated' || existing === 'same deadline updated') {
      account().revision++;
      account().nextWriteNotBefore = existing === 'updated' ? laterDeadline : imposedDeadline;
    }
    if (existing === 'historical') delete f.db.rows('sendSegment')[0].result.expiryCooldown;
    const stop = () => f.executions.stop(auth, f.original.executionId, 0, f.original.leaseToken, proof);
    await expect(stop()).resolves.toMatchObject({ status: 'definitely_not_submitted' });
    await expect(stop()).resolves.toMatchObject({ status: 'definitely_not_submitted' });
    await f.service.retry('org', 'root', 'user', new Date(), true);
    const retained = existing === 'earlier' ? earlyDeadline
      : existing === 'longer' || existing === 'updated' ? laterDeadline
      : existing === 'same deadline updated' || existing === 'historical' ? imposedDeadline : null;
    expect(account().nextWriteNotBefore).toEqual(retained ?? retryAt);

    f.quotas.resolve.mockRestore();
    const claim = (requestId: string) => f.executions.claim(auth, { ...native, rootPostId: 'root', requestId });
    vi.setSystemTime(new Date(+retryAt - 1));
    await expect(claim('before-retry')).resolves.toMatchObject({ items: [] });
    vi.setSystemTime(retryAt);
    if (retained) {
      await expect(claim('cooldown-remains')).resolves.toMatchObject({ items: [], reason: 'ACCOUNT_COOLDOWN_ACTIVE' });
      return;
    }
    if (existing === 'closed platform window') {
      f.db.seed('settings', { key: 'platform_pacing', value: {
        platforms: { tiktok: { window: { windowStart: '22:00', windowEnd: '23:00', timezone: 'UTC' } } },
      } });
      await expect(claim('window-closed')).resolves.toMatchObject({ items: [], reason: 'PLATFORM_WRITE_WINDOW_CLOSED' });
      return;
    }
    await expect(claim('retry-due')).resolves.toMatchObject({ items: [{ segments: [{ id: 'root' }] }] });
  });

  it.each([
    { code: 'P2034', exact: true },
    { code: 'P2034', exact: false },
    { code: 'P2002', exact: true },
    { code: 'P2002', exact: false },
  ])('settles overlapping first stops once ($code, exact replay: $exact)', async ({ code, exact }) => {
    const f = await videoAttempt(true, 'tiktok');
    const proof = prePublishProof(f);
    const losingProof = exact ? proof : { ...proof, journalDigest: hashSecret('different concurrent body') };
    const tables = [
      'settings', 'userOrganization', 'user', 'integration', 'integrationProject',
      'extensionNode', 'extensionNodeSession', 'accountWriteState', 'post', 'sendIntent', 'sendExecution',
      'sendSegment', 'sendOutcomeEvent', 'sendQuotaBucket', 'sendQuotaReservation', 'sendMutationReceipt',
    ];
    const accountRevision = f.db.rows('accountWriteState')[0].revision;
    const intentRevision = f.db.rows('sendIntent')[0].revision;
    let firstSnapshotTaken!: () => void;
    let resumeFirst!: () => void;
    const firstSnapshot = new Promise<void>(resolve => { firstSnapshotTaken = resolve; });
    const proceed = new Promise<void>(resolve => { resumeFirst = resolve; });
    let generation = 0;
    let attempts = 0;
    let conflicts = 0;

    // Use independent snapshots in place of the memory database's serialized transactions.
    // The losing snapshot never commits. Simulate either database error the retry wrapper handles.
    f.db.$transaction = async (work: (tx: ReturnType<typeof memorySendDatabase>) => Promise<unknown>,
      options: { isolationLevel: string }) => {
      expect(options.isolationLevel).toBe('Serializable');
      const snapshotGeneration = generation;
      const attempt = attempts++;
      const snapshot = memorySendDatabase();
      for (const table of tables) {
        for (const row of f.db.rows(table)) snapshot.seed(table, row);
      }
      if (attempt === 0) {
        firstSnapshotTaken();
        await proceed;
      }
      const result = await work(snapshot);
      if (generation !== snapshotGeneration) {
        conflicts++;
        throw Object.assign(new Error('Concurrent first delivery lost its snapshot'), { code });
      }
      for (const table of tables)
        f.db.rows(table).splice(0, f.db.rows(table).length, ...structuredClone(snapshot.rows(table)));
      generation++;
      return result;
    };

    const stop = (body: typeof proof) => f.executions.stop(auth, f.original.executionId, 0, f.original.leaseToken, body);
    const loser = stop(losingProof).then(result => ({ result }), error => ({ error }));
    await firstSnapshot;
    const winner = await stop(proof).finally(resumeFirst);
    expect(winner).toEqual({ status: 'definitely_not_submitted' });
    if (exact) expect(await loser).toEqual({ result: winner });
    else expect(await loser).toMatchObject({ error: { message: 'SEND_OUTCOME_EVENT_CONFLICT' } });

    expect(conflicts).toBe(1);
    expect(attempts).toBe(3);
    expect(f.db.rows('sendOutcomeEvent')).toHaveLength(1);
    expect(f.db.rows('sendOutcomeEvent')[0]).toMatchObject({
      eventId: proof.eventId, evidence: { evidence: JSON.stringify(proof) }, result: winner,
    });
    expect(f.db.rows('accountWriteState')[0].revision).toBe(accountRevision + 1);
    expect(f.db.rows('sendIntent')[0]).toMatchObject({ revision: intentRevision + 1, status: 'FAILED_FINAL' });
    expect(f.db.rows('sendQuotaReservation').map(row => row.state)).toEqual(['RELEASED']);
    expect(f.db.rows('sendQuotaBucket').map(row => [row.heldUnits, row.confirmedUnits])).toEqual([[0, 0]]);
    expect(f.db.rows('post')[0]).toMatchObject({ state: 'ERROR' });
  });

  it('keeps the three-minute retry eligible when an earlier settled stop is replayed', async () => {
    const f = await videoAttempt(true, 'tiktok');
    const firstProof = prePublishProof(f);
    const replay = () => f.executions.stop(auth, f.original.executionId, 0, f.original.leaseToken, firstProof);
    const firstResult = await replay();
    await f.service.retry('org', 'root', 'user', new Date(), true);
    const started = new Date(+now + 180_000);
    vi.setSystemTime(started);
    f.db.rows('extensionNodeSession')[0].verificationExpiresAt = new Date(+now + 3_600_000);
    const claim = (requestId: string) => f.executions.claim(auth, { ...native, rootPostId: 'root', requestId });
    const [second] = (await claim('second')).items;
    const actor = { platform: 'tiktok', id: '1234567890123456789', namespace: 'tiktok.user_id', evidence: 'LIVE_PAGE_ACTOR' };
    await f.proof(second, actor);
    const permit = await f.executions.start(auth, second.executionId, 0, second.leaseToken, native);
    f.db.rows('sendExecution').find(e => e.id === second.executionId)!.gapMs = 10 * 60_000;
    vi.setSystemTime(new Date(+started + 125_000));
    await f.service.recoverExpiredAccountWriters();
    const beforeReplay = structuredClone(f.db.rows('accountWriteState')[0]);
    expect(beforeReplay.nextWriteNotBefore).toBeInstanceOf(Date);
    await expect(replay()).resolves.toEqual(firstResult);
    expect(f.db.rows('accountWriteState')[0]).toEqual(beforeReplay);
    await expect(f.executions.stop(auth, f.original.executionId, 0, f.original.leaseToken, {
      ...firstProof, journalDigest: hashSecret('changed proof'),
    })).rejects.toThrow('SEND_OUTCOME_EVENT_CONFLICT');
    expect(f.db.rows('accountWriteState')[0]).toEqual(beforeReplay);

    const proof = { ...prePublishProof({ ...f, original: second, permit }), executorStoppedAt: started.toISOString() };
    const retryAt = new Date(+started + 180_000);
    await expect(f.executions.stop(auth, second.executionId, 0, second.leaseToken, proof))
      .resolves.toMatchObject({ status: 'definitely_not_submitted' });
    expect(f.db.rows('accountWriteState')[0].nextWriteNotBefore).toEqual(retryAt);
    await f.service.retry('org', 'root', 'user', new Date(), true);
    f.quotas.resolve.mockRestore();
    vi.setSystemTime(new Date(+retryAt - 1));
    await expect(claim('early')).resolves.toMatchObject({ items: [] });
    vi.setSystemTime(retryAt);
    await expect(claim('third')).resolves.toMatchObject({ items: [{ segments: [{ id: 'root' }] }] });
  });

  it('holds the TikTok stop delay across a paused-mode settlement followed by Post Now', async () => {
    const f = await videoAttempt(true, 'tiktok');
    const mode = () => f.db.rows('settings').find(row => row.key === 'sending.organization_mode:org')!;
    mode().value = { mode: 'AUTONOMOUS', revision: 2 };
    await f.executions.stop(auth, f.original.executionId, 0, f.original.leaseToken, prePublishProof(f));
    mode().value = { mode: 'CONTROLLED', revision: 3 };
    await f.service.retry('org', 'root', 'user', new Date(), true);
    const expected = new Date(+now + 180_000);
    expect(f.db.rows('post')[0].publishDate).toEqual(expected);
    await f.service.rescheduleQueuedPost('org', 'root', 'user', new Date(),
      f.original.routeRevision, f.original.contentRevision, true);
    expect(f.db.rows('post')[0].publishDate).toEqual(expected);
  });

  it('rejects early TikTok stops for a foreign fence and after an UNKNOWN receipt', async () => {
    const f = await videoAttempt(true, 'tiktok');
    const proof = prePublishProof(f);
    const stop = (body = proof) => f.executions.stop(auth, f.original.executionId, 0, f.original.leaseToken, body);
    await expect(stop({ ...proof, tiktokStop: { fencingVersion: f.original.fencingVersion + 1 } }))
      .rejects.toThrow('STOP_CONFIRMATION_REQUIRED');
    await f.executions.outcome(auth, f.original.executionId, 0, f.original.leaseToken, { eventId: 'lost', status: 'unknown' });
    await expect(stop()).rejects.toThrow('STOP_CONFIRMATION_REQUIRED');
    expect(f.db.rows('sendSegment')[0].status).toBe('UNKNOWN');
    expect(f.db.rows('sendIntent')[0].status).toBe('RECONCILING');
    expect(f.db.rows('sendQuotaReservation').map(row => row.state)).toEqual(['HELD']);
  });

  it('makes the original Post immediately due when detached proof arrives after three minutes', async () => {
    const f = await videoAttempt();
    const acknowledgedAt = new Date(now.getTime() + 240_000);
    vi.setSystemTime(acknowledgedAt);
    await expect(f.executions.stop(auth, f.original.executionId, 0, f.original.leaseToken, preSaveProof(f, 'upload_not_dispatched')))
      .resolves.toMatchObject({ status: 'definitely_not_submitted' });
    await f.service.retry('org', 'root', 'user', new Date(), true);
    await expect(f.executions.claim(auth, { ...native, requestId: 'next', rootPostId: 'root' }))
      .resolves.toMatchObject({ items: [{ segments: [{ id: 'root' }] }] });
  });

  it('settles a stopped uploader without queueing if Controlled mode is unavailable', async () => {
    const f = await videoAttempt();
    f.db.rows('settings').find(row => row.key === 'sending.organization_mode:org')!.value = {
      mode: 'AUTONOMOUS', revision: 2,
    };
    const result = await f.executions.stop(auth, f.original.executionId, 0, f.original.leaseToken, preSaveProof(f, 'verified_draft'));
    expect(result).toEqual({ status: 'definitely_not_submitted' });
    expect(f.db.rows('sendIntent')[0]).toMatchObject({ status: 'FAILED_FINAL', context: { youtubeDraft: f.scope } });
    expect(f.db.rows('sendExecution')[0].status).toBe('FAILED_FINAL');
    expect(f.db.rows('accountWriteState')[0].activeExecutionId).toBeNull();
  });

  it('settles a late exact publication before granting the replacement and corrects released quota', async () => {
    const f = await videoAttempt();
    await f.executions.stop(auth, f.original.executionId, 0, f.original.leaseToken, preSaveProof(f, 'verified_draft'));
    await f.service.retry('org', 'root', 'user', new Date(), true);
    vi.setSystemTime(new Date(now.getTime() + 180_000));
    const [replacement] = (await f.executions.claim(auth, { ...native, requestId: 'next', youtubeDraftRetry: true })).items;
    const receipt = { eventId: 'published', status: 'confirmed' as const, platformId: videoId, url: videoUrl,
      evidence: 'Verified the exact saved video in YouTube Studio.' };
    for (let repeat = 0; repeat < 2; repeat++)
      await expect(f.executions.outcome(auth, f.original.executionId, 0, f.original.leaseToken, receipt))
        .resolves.toMatchObject({ status: 'confirmed' });
    expect(f.db.rows('post')[0]).toMatchObject({ state: 'PUBLISHED', releaseId: videoId });
    expect(f.db.rows('sendExecution').find(row => row.id === replacement.executionId)?.status).toBe('CANCELLED');
    expect(f.db.rows('sendQuotaReservation').map(row => row.state)).toEqual(['COMMITTED']);
  });

  it('rejects legacy early stop and pre-Save proof with an incorrect permit or fence', async () => {
    const f = await videoAttempt();
    const proof = preSaveProof(f, 'verified_draft');
    const stop = (body: Parameters<typeof f.executions.stop>[4]) =>
      f.executions.stop(auth, f.original.executionId, 0, f.original.leaseToken, body);
    await expect(stop({ ...proof, failureCode: undefined, youtubeStop: undefined })).rejects.toThrow('STOP_CONFIRMATION_REQUIRED');
    await expect(stop({ ...proof, permitHash: 'f'.repeat(64) })).rejects.toThrow('STOP_CONFIRMATION_REQUIRED');
    await expect(stop({ ...proof, youtubeStop: { ...proof.youtubeStop, fencingVersion: f.original.fencingVersion + 1 } }))
      .rejects.toThrow('STOP_CONFIRMATION_REQUIRED');
    expect(f.db.rows('sendSegment')[0].status).toBe('AUTHORIZED');
  });

  it.each(['unknown_video', 'confirmed'] as const)('does not queue upload-not-dispatched proof after %s', async state => {
    const f = await videoAttempt();
    await f.executions.outcome(auth, f.original.executionId, 0, f.original.leaseToken, {
      eventId: 'already-recorded', status: state === 'confirmed' ? 'confirmed' : 'unknown',
      ...(state === 'confirmed' ? { platformId: videoId } : {}),
      url: videoUrl,
    });
    await expect(f.executions.stop(auth, f.original.executionId, 0, f.original.leaseToken, preSaveProof(f, 'upload_not_dispatched')))
      .rejects.toThrow('STOP_CONFIRMATION_REQUIRED');
    expect(f.db.rows('sendIntent')[0].status).toBe(state === 'confirmed' ? 'SUCCEEDED' : 'RECONCILING');
  });

  it('binds an exact draft to requeue, claim capability, replay, and short authorization', async () => {
    const f = await uncertainVideo();
    await expect(f.service.postReview('org', 'user', f.original.executionId, 'root')).resolves.toMatchObject({
      supportsYouTubeDraftRetry: true, canReviewNotSent: false, canRetryUnconfirmed: true,
    });
    await expect(f.service.businessSummary('org', 'user', 'root')).resolves.toMatchObject({
      status: 'RECONCILING', allowedActions: { retry: { allowed: false, reason: 'YOUTUBE_DRAFT_RETRY_REQUIRED' } },
    });
    await expect(f.retry()).rejects.toThrow('YOUTUBE_DRAFT_RETRY_REQUIRED');
    await expect(f.service.retryUnconfirmedPost('org', 'user', f.original.executionId, 'root', {
      requestId: 'recover', expectedResolutionRevision: 0, confirmDuplicateRisk: true, youtubeDraft: f.scope,
    })).rejects.toThrow('YOUTUBE_DRAFT_RETRY_REQUIRED');
    await expect(f.retry({ ...f.scope, videoId: 'OtherVid123' })).rejects.toThrow('YOUTUBE_DRAFT_RETRY_SCOPE_CHANGED');
    const queued = await f.retry(f.scope);
    expect(queued.status).toBe('QUEUED');
    await expect(f.retry(f.scope)).resolves.toEqual(queued);
    await expect(f.retry({ ...f.scope, videoId: 'OtherVid123' })).rejects.toThrow('SEND_RETRY_REQUEST_CONFLICT');
    await expect(f.executions.claim(auth, { ...native, requestId: 'old' })).resolves.toMatchObject({
      items: [], reason: 'YOUTUBE_DRAFT_RETRY_REQUIRED',
    });
    const claim = { ...native, requestId: 'capable', youtubeDraftRetry: true as const };
    const [replacement] = (await f.executions.claim(auth, claim)).items;
    expect(replacement).toMatchObject({ youtubeDraft: f.scope });
    await expect(f.executions.claim(auth, claim)).resolves.toEqual({ items: [replacement] });
    await f.proof(replacement, youtubeActor);
    await expect(f.executions.start(auth, replacement.executionId, 0, replacement.leaseToken, native)).rejects.toThrow('YOUTUBE_DRAFT_RETRY_REQUIRED');
    await expect(f.executions.start(auth, replacement.executionId, 0, replacement.leaseToken, {
      ...native, localVideoDraftResume: true,
    })).resolves.toMatchObject({ granted: true, submitBefore: new Date(Date.now() + 180_000).toISOString() });
  });

  it.each(['queued', 'reserved', 'stopped'] as const)('settles the exact original receipt with an untouched %s replacement', async state => {
    const f = await uncertainVideo();
    await f.service.retryUnconfirmedPost('org', 'user', f.original.executionId, 'root', {
      requestId: 'recover', expectedResolutionRevision: 0, confirmDuplicateRisk: true, type: 'youtube-draft', youtubeDraft: f.scope,
    });
    const replacement = state === 'queued' ? undefined
      : (await f.executions.claim(auth, { ...native, requestId: 'replacement', youtubeDraftRetry: true })).items[0];
    if (state !== 'stopped') f.db.rows('accountWriteState')[0].activeExecutionId = state === 'reserved' ? replacement!.executionId : 'other-writer';
    if (state === 'stopped') {
      await f.executions.stop(auth, replacement!.executionId, 0, replacement!.leaseToken, {
        eventId: 'pre-permit', journalDigest: '0'.repeat(64), permitHash: '', lastPhase: 'PREPARED',
        noPendingSubmit: true, executorStoppedAt: new Date().toISOString(),
      });
    }
    const receipt = { eventId: 'found', status: 'confirmed' as const, platformId: videoId, url: videoUrl,
      evidence: 'Verified the exact saved video in YouTube Studio.' };
    for (let repeat = 0; repeat < 2; repeat++)
      await expect(f.executions.outcome(auth, f.original.executionId, 0, f.original.leaseToken, receipt))
        .resolves.toMatchObject({ status: 'confirmed' });
    expect(f.db.rows('post')[0]).toMatchObject({ state: 'PUBLISHED', releaseId: videoId, releaseURL: videoUrl });
    expect(f.db.rows('sendIntent')[0]).toMatchObject({ status: 'SUCCEEDED', activeExecutionId: null, hasConfirmedSegments: true });
    expect(f.db.rows('accountWriteState')[0]).toMatchObject({
      rolloutReady: true, activeExecutionId: state === 'queued' ? 'other-writer' : null,
    });
    await expect(f.service.businessSummary('org', 'user', 'root')).resolves.toMatchObject({
      status: 'SUCCEEDED', execution: { id: f.original.executionId, status: 'SUCCEEDED' },
      segments: [{ status: 'CONFIRMED', url: videoUrl }],
    });
    expect(f.db.rows('sendQuotaReservation').map(row => row.state)).toEqual(['COMMITTED']);
    if (replacement) expect(f.db.rows('sendExecution').find(row => row.id === replacement.executionId)?.status)
      .toBe(state === 'stopped' ? 'FAILED_FINAL' : 'CANCELLED');
  });

  it('keeps the exact draft fence when retrying a failed pre-permit replacement', async () => {
    const f = await uncertainVideo();
    await f.service.retryUnconfirmedPost('org', 'user', f.original.executionId, 'root', {
      requestId: 'recover', expectedResolutionRevision: 0, confirmDuplicateRisk: true, type: 'youtube-draft', youtubeDraft: f.scope,
    });
    const [replacement] = (await f.executions.claim(auth, { ...native, requestId: 'replacement', youtubeDraftRetry: true })).items;
    await f.executions.stop(auth, replacement.executionId, 0, replacement.leaseToken, {
      eventId: 'pre-permit', journalDigest: '0'.repeat(64), permitHash: '', lastPhase: 'PREPARED',
      noPendingSubmit: true, executorStoppedAt: new Date().toISOString(),
    });
    await expect(f.service.businessSummary('org', 'user', 'root')).resolves.toMatchObject({
      status: 'FAILED_FINAL', allowedActions: { retry: { allowed: true } },
    });
    await f.service.retry('org', 'root', 'user');
    vi.setSystemTime(Date.now() + 180_000);
    await expect(f.executions.claim(auth, { ...native, requestId: 'incapable' })).resolves.toMatchObject({
      items: [], reason: 'YOUTUBE_DRAFT_RETRY_REQUIRED',
    });
    await expect(f.executions.claim(auth, { ...native, requestId: 'capable-again', youtubeDraftRetry: true })).resolves.toMatchObject({
      items: [{ youtubeDraft: f.scope }],
    });
  });

  it.each(['different ID', 'authorized replacement'] as const)('retains conflicting receipt handling for a %s', async conflict => {
    const f = await uncertainVideo();
    await f.service.retryUnconfirmedPost('org', 'user', f.original.executionId, 'root', {
      requestId: 'recover', expectedResolutionRevision: 0, confirmDuplicateRisk: true, type: 'youtube-draft', youtubeDraft: f.scope,
    });
    if (conflict === 'authorized replacement') {
      const [replacement] = (await f.executions.claim(auth, { ...native, requestId: 'replacement', youtubeDraftRetry: true })).items;
      await f.proof(replacement, youtubeActor);
      await f.executions.start(auth, replacement.executionId, 0, replacement.leaseToken, { ...native, localVideoDraftResume: true });
    }
    const reportedId = conflict === 'different ID' ? 'OtherVid123' : videoId;
    await expect(f.executions.outcome(auth, f.original.executionId, 0, f.original.leaseToken, {
      eventId: 'found', status: 'confirmed', platformId: reportedId,
      url: `https://www.youtube.com/watch?v=${reportedId}`, evidence: 'Another persisted observation.',
    })).rejects.toThrow('SEND_OUTCOME_CONFLICT_REQUIRES_RECONCILIATION');
    expect(f.db.rows('accountWriteState')[0].rolloutReady).toBe(false);
  });

  it.each([undefined, 'no'])('requires an explicit audience before converting a saved local draft to a queue: %s', async (audience) => {
    const { db, service } = fixture();
    const image = JSON.stringify([{
      storageType: 'local_opfs', localAssetId: 'b5e59cb0-2914-4fd0-b091-32e9e49289a3',
      ownerNodeId: 'node', fileSize: 4096, fileName: 'video.mp4', mimeType: 'video/mp4',
    }]);
    const settings = JSON.stringify({ title: 'Local video', type: 'unlisted', selfDeclaredMadeForKids: audience });
    db.seed('post', {
      id: 'local-draft', organizationId: 'org', projectId: 'project', group: 'local-draft',
      parentPostId: null, providerIdentifier: 'youtube', state: 'DRAFT',
      integrationId: 'account', accountSelectionMode: 'EXPLICIT', content: 'Video',
      contentRevision: 1, routeRevision: 0, releaseId: null, releaseURL: null,
      deletedAt: null, publishMethod: 'EXTENSION', source: 'calendar', image, settings,
    });
    const admission = service.enqueue('org', 'local-draft', { userId: 'user', origin: 'MANUAL', now });
    if (audience) {
      await expect(admission).resolves.toMatchObject({ state: 'QUEUE' });
      expect(db.rows('sendIntent')).toHaveLength(1);
    } else {
      await expect(admission).rejects.toThrow('YOUTUBE_VIDEO_SETTINGS_REQUIRED');
      expect(db.rows('post')[0].state).toBe('DRAFT');
      expect(db.rows('sendIntent')).toHaveLength(0);
    }
  });

  async function upload() {
    const f = fixture();
    const item = await f.claim();
    await f.proof(item);
    await f.executions.start(auth, item.executionId, 0, item.leaseToken, { authorizationMode: 'NATIVE_FLOW_V1' });
    const execution = f.db.rows('sendExecution')[0];
    const segment = f.db.rows('sendSegment')[0];
    execution.platform = 'youtube';
    execution.context = { authorizationMode: 'NATIVE_FLOW_V1' };
    execution.payload[0].image = JSON.stringify([{
      storageType: 'local_opfs',
      localAssetId: 'b5e59cb0-2914-4fd0-b091-32e9e49289a3',
      ownerNodeId: 'node',
      fileSize: 536870912,
      fileName: 'video.mp4',
      mimeType: 'video/mp4',
    }]);
    execution.leaseExpiresAt = new Date(now.getTime() + 120_000);
    return { ...f, item, execution, segment };
  }

  it.each([false, true])('claims a YouTube post on its owner node and bounds the permit for draft resume %s', async draftResume => {
    const f = fixture();
    const item = await f.claim();
    const channel = 'UC1234567890123456789012';
    const image = JSON.stringify([{
      storageType: 'local_opfs', localAssetId: 'b5e59cb0-2914-4fd0-b091-32e9e49289a3',
      ownerNodeId: 'node', fileSize: 536870912, fileName: 'video.mp4', mimeType: 'video/mp4',
    }]);
    await f.db.sendExecution.deleteMany({});
    await f.db.sendSegment.deleteMany({});
    Object.assign(f.db.rows('post')[0], { providerIdentifier: 'youtube', image });
    Object.assign(f.db.rows('sendIntent')[0], { activeExecutionId: null, status: 'QUEUED',
      platform: 'youtube', target: { id: channel, idNamespace: 'youtube.channel_id' } });
    Object.assign(f.db.rows('integration')[0], { providerIdentifier: 'youtube', internalId: channel, identityNamespace: 'youtube.channel_id' });
    Object.assign(f.db.rows('extensionNodeSession')[0], { platform: 'youtube',
      accountIdentity: { id: channel, namespace: 'youtube.channel_id' } });
    f.db.rows('extensionNode')[0].capabilities.youtube = { post: true, strictAccountVerification: true };
    const options = { action: 'POST' as const, authorizationMode: 'NATIVE_FLOW_V1' as const };
    f.db.rows('extensionNode')[0].nodeId = 'different-node';
    await expect(f.executions.claim(auth, { ...options, requestId: 'wrong-node' })).resolves.toMatchObject({ items: [] });
    f.db.rows('extensionNode')[0].nodeId = 'node';
    const [video] = (await f.executions.claim(auth, { ...options, requestId: 'owner' })).items;
    expect(video.executionId).not.toBe(item.executionId);
    expect(video.segments[0]).toMatchObject({ mediaUrls: [], image });
    const execution = f.db.rows('sendExecution')[0];
    const grant = await f.service.authorizeIn(f.db as any, execution, 0, { id: channel, idNamespace: 'youtube.channel_id' }, now,
      'NATIVE_FLOW_V1', draftResume);
    expect(grant).toMatchObject({
      occupancyLeaseExpiresAt: new Date(now.getTime() + 120_000).toISOString(),
      submitBefore: new Date(now.getTime() + (draftResume ? 3 * 60_000 : 2 * 60 * 60_000)).toISOString(),
    });
  });

  it('rejects a draft resume permit request for a non-YouTube execution', async () => {
    const f = fixture();
    const item = await f.claim();
    await f.proof(item);
    await expect(f.executions.start(auth, item.executionId, 0, item.leaseToken,
      { authorizationMode: 'NATIVE_FLOW_V1', localVideoDraftResume: true })).rejects.toThrow('INVALID_LOCAL_VIDEO_DRAFT_RESUME');
    expect(f.db.rows('sendSegment')[0].status).toBe('PENDING');
  });

  it('renews only occupancy for the original authorized upload', async () => {
    const { executions, item, segment } = await upload();
    const submitBefore = segment.submitBefore;
    vi.setSystemTime(new Date(now.getTime() + 30_000));
    await expect(executions.renew(auth, item.executionId, item.leaseToken)).resolves.toMatchObject({
      leaseExpiresAt: new Date(now.getTime() + 150_000).toISOString(),
    });
    expect(segment.submitBefore).toEqual(submitBefore);
    await expect(executions.renew({ ...auth, nodeId: 'other' }, item.executionId, item.leaseToken)).rejects.toThrow();
  });

  it('releases an expired upload, retains UNKNOWN, and applies an idempotent late result to the original', async () => {
    const { db, executions, item } = await upload();
    const expiredAt = new Date(now.getTime() + 120_001);
    vi.setSystemTime(expiredAt);
    await expect(executions.renew(auth, item.executionId, item.leaseToken)).rejects.toThrow('SEND_LEASE_NOT_RENEWABLE');
    const account = db.rows('accountWriteState')[0];
    const released = await releaseExpiredAccountWriterIn(db as any, account, expiredAt);
    expect(released.activeExecutionId).toBeNull();
    expect(db.rows('sendIntent')[0]).toMatchObject({ status: 'RECONCILING', activeExecutionId: item.executionId });
    expect(db.rows('sendSegment')[0]).toMatchObject({ status: 'UNKNOWN' });
    db.rows('accountWriteState')[0].activeExecutionId = 'later-writer';
    const receipt = {
      status: 'confirmed' as const, eventId: 'video-confirmed',
      platformId: 'QXcZud4wqQw', url: 'https://www.youtube.com/watch?v=QXcZud4wqQw',
    };
    await executions.outcome(auth, item.executionId, 0, item.leaseToken, receipt);
    await executions.outcome(auth, item.executionId, 0, item.leaseToken, receipt);
    expect(db.rows('post')[0]).toMatchObject({ state: 'PUBLISHED', releaseId: receipt.platformId });
    expect(db.rows('accountWriteState')[0].activeExecutionId).toBe('later-writer');
    expect(db.rows('sendOutcomeEvent')).toHaveLength(1);
  });
});
