import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setupSend, sendNow as now } from './support/send-fixture';
import { canonicalSendAccount, sendHash } from '../send-coordination.utils';
import { canChangePostAccount } from '../send-account-change';
import {
  controlledSubmit,
  withControlledSubmit,
  ControlledSubmitContext,
} from '../controlled-api-submit';

beforeEach(() => {
  vi.stubEnv('ACCOUNT_BOUND_SENDING_ENABLED', 'true');
  vi.stubEnv(
    'SEND_EXECUTION_CREDENTIAL_KEY',
    'test-send-execution-key-with-at-least-32-characters'
  );
});
afterEach(() => vi.unstubAllEnvs());
const actor = { id: '123', idNamespace: 'x.rest_id' };
describe('execution safety across channels and recoveries', () => {
  it('shares the content lock across API and extension reservations', async () => {
    const { service, create, db } = setupSend();
    await create();
    await db.$transaction((tx: any) =>
      service.reserveIn(
        tx,
        'org',
        'root',
        'EXTENSION',
        'browser',
        { extensionNodeId: 'node' },
        now
      )
    );
    await expect(
      service.reserveApi('org', 'root', 'workflow', now)
    ).rejects.toThrow('SEND_ALREADY_OWNED');
    expect(db.rows('sendExecution')).toHaveLength(1);
  });
  it.each([
    [{ redditTargetPending: { title: 'Planned Reddit post' } }, 'REDDIT_TARGET_PENDING'],
    [{ subreddit: [{ value: { subreddit: 'subreddit', flairRequired: true } }] }, 'REDDIT_FLAIR_REQUIRED'],
  ])('leaves a historical controlled queue protected when plan settings block sending (%j)', async (settings, reason) => {
    const { service, create, db } = setupSend();
    await create('root', 'EXTENSION');
    const post = db.rows('post')[0];
    Object.assign(post, { providerIdentifier: 'reddit', operationPlanId: 'plan', settings: JSON.stringify(settings) });
    db.rows('sendIntent')[0].platform = 'reddit';

    await expect(service.claimabilityReasonIn(
      db as any, 'org', post, {} as any, 'POST', now
    )).resolves.toBe(reason);
    await expect(db.$transaction((tx: any) =>
      service.reserveIn(tx, 'org', 'root', 'EXTENSION', 'new-claim', {}, now)
    )).rejects.toThrow(reason);
    expect(db.rows('post')[0].state).toBe('QUEUE');
    expect(db.rows('sendExecution')).toEqual([]);
    expect(db.rows('sendQuotaReservation')).toEqual([]);
  });

  it('clears a reviewed Reddit claim only when transferring into controlled sending', async () => {
    const { service, db } = setupSend();
    const claimedAt = new Date('2026-10-14T10:00:00Z');
    db.seed('post', { id: 'legacy-reddit', organizationId: 'org', projectId: 'project', operationPlanId: 'plan',
      parentPostId: null, group: 'legacy-reddit', providerIdentifier: 'reddit', integrationId: 'account',
      accountSelectionMode: 'EXPLICIT', routeRevision: 0, contentRevision: 1, state: 'DRAFT',
      content: 'hello', image: '[]', settings: JSON.stringify({ redditLegacyFlairResolution: true,
        redditPlanSchedulePending: true, subreddit: [{ value: { subreddit: 'test', title: 'Title', flairLabel: 'Discussion' } }] }),
      publishDate: now, releaseId: null, releaseURL: null, claimedAt, deletedAt: null, publishMethod: 'EXTENSION' });
    db.rows('integration')[0].providerIdentifier = 'reddit';
    db.seed('sendMutationReceipt', { organizationId: 'org', userId: 'user', operation: 'autonomous-side-effect',
      requestId: 'old', result: { source: 'BROWSER', platform: 'reddit', browserUserId: 'user', integrationId: 'browser:user:reddit', action: 'POST', occurrenceKey: 'single', recurring: false, revision: 2, status: 'NOT_SUBMITTED', postIds: ['legacy-reddit'] } });
    db.seed('sendMutationReceipt', { organizationId: 'org', userId: 'user', operation: 'browser-reddit-flair-recovery',
      requestId: 'review', result: { postId: 'legacy-reddit', reviewConfirmed: true, claimedAt: claimedAt.toISOString(), routeRevision: 99 } });
    await service.enqueue('org', 'legacy-reddit', { userId: 'user', origin: 'AUTOMATION', requireRedditPlanSchedulePending: true, now });
    const post = db.rows('post')[0], intent = db.rows('sendIntent')[0];
    expect(post).toMatchObject({ state: 'QUEUE', claimedAt: null, executionProtocol: 'ACCOUNT_BOUND_V1' });
    expect(canChangePostAccount(post, intent, [], [])).toBe(true);
    await expect(service.rescheduleQueuedPost('org', post.id, 'user', new Date('2026-10-16T00:00:00Z'),
      post.routeRevision, post.contentRevision)).resolves.toBeDefined();
  });

  it('allows failover only for an expired reservation with no permit', async () => {
    const { service, create, db } = setupSend();
    await create();
    const old = await service.reserveApi('org', 'root', 'old', now);
    const next = new Date(now.getTime() + 121_000);
    const latest = await service.reserveApi('org', 'root', 'new', next);
    expect(latest.fencingVersion).toBeGreaterThan(old.fencingVersion);
    expect(db.rows('sendExecution')[0].status).toBe('EXPIRED');
    await expect(
      service.authorizeApiSegment('org', old.id, 0, actor, next)
    ).rejects.toThrow('STALE_SEND_EXECUTION');
    await expect(
      service.apiOutcome(
        'org',
        old.id,
        0,
        {
          status: 'definitely_not_submitted',
          eventId: 'stale',
          stopped: true,
          evidence: 'stopped',
        },
        next
      )
    ).rejects.toThrow('SEND_NOT_AUTHORIZED');
    expect(db.rows('sendIntent')[0].activeExecutionId).toBe(latest.id);
  });
  it('does not let two content units share the same actor write lock', async () => {
    const { service, create, db } = setupSend();
    await create();
    await create('second');
    const a = await service.reserveApi('org', 'root', 'a', now);
    const b = await service.reserveApi('org', 'second', 'b', now);
    await service.authorizeApiSegment('org', a.id, 0, actor, now);
    await expect(
      service.authorizeApiSegment('org', b.id, 0, actor, now)
    ).rejects.toThrow('ACCOUNT_WRITE_BUSY');
    expect(db.rows('sendQuotaReservation')).toHaveLength(1);
  });
  it('freezes content and rejects credential replacement before authorization', async () => {
    const { service, create, db } = setupSend();
    await create();
    const e = await service.reserveApi('org', 'root', 'a', now);
    await expect(
      service.authorizeApiSegment(
        'org',
        e.id,
        0,
        { ...actor, credentialHash: sendHash('replaced') },
        now
      )
    ).rejects.toThrow('SEND_CREDENTIAL_CHANGED');
    db.rows('post')[0].content = 'edited';
    await expect(
      service.authorizeApiSegment('org', e.id, 0, actor, now)
    ).rejects.toThrow('SEND_CONTENT_CHANGED');
    expect(db.rows('sendQuotaBucket')).toHaveLength(0);
  });
  it('requires every preceding segment to be confirmed and applies spacing from confirmation', async () => {
    const { service, create, db, quotas } = setupSend();
    await create();
    db.seed('post', {
      ...db.rows('post')[0],
      id: 'child',
      parentPostId: 'root',
      content: 'part 2',
    });
    quotas.resolve.mockResolvedValue({ gapMs: 60_000, budgets: [] });
    const e = await service.reserveApi('org', 'root', 'a', now);
    await expect(
      service.authorizeApiSegment('org', e.id, 1, actor, now)
    ).rejects.toThrow('PREVIOUS_SEGMENT_NOT_CONFIRMED');
    await service.authorizeApiSegment('org', e.id, 0, actor, now);
    await service.apiOutcome(
      'org',
      e.id,
      0,
      { status: 'confirmed', eventId: 'one', platformId: 'tweet1' },
      now
    );
    await expect(
      service.authorizeApiSegment('org', e.id, 1, actor, now)
    ).rejects.toThrow('ACCOUNT_WRITE_INTERVAL');
    expect(
      (
        await service.authorizeApiSegment(
          'org',
          e.id,
          1,
          actor,
          new Date(now.getTime() + 60_000)
        )
      ).granted
    ).toBe(true);
    await service.apiOutcome(
      'org',
      e.id,
      1,
      { status: 'unknown', eventId: 'two' },
      new Date(now.getTime() + 61_000)
    );
    await expect(service.retry('org', 'root', 'user', now)).rejects.toThrow(
      'SEND_RETRY_UNSAFE'
    );
  });
  it('persists conflicting success evidence and never frees the current owner', async () => {
    const { service, create, db } = setupSend();
    await create();
    const e = await service.reserveApi('org', 'root', 'a', now);
    await service.authorizeApiSegment('org', e.id, 0, actor, now);
    const later = new Date(now.getTime() + 31_000);
    await service.apiOutcome(
      'org',
      e.id,
      0,
      {
        status: 'definitely_not_submitted',
        eventId: 'stop',
        stopped: true,
        evidence: 'adapter stopped before invocation',
      },
      later
    );
    await service.retry('org', 'root', 'user', later);
    const current = await service.reserveApi('org', 'root', 'new', later);
    await expect(
      service.apiOutcome(
        'org',
        e.id,
        0,
        { status: 'confirmed', eventId: 'late', platformId: 'tweet' },
        later
      )
    ).rejects.toThrow('SEND_OUTCOME_CONFLICT');
    expect(db.rows('sendIntent')[0]).toMatchObject({
      status: 'RECONCILING',
      activeExecutionId: current.id,
      hasConfirmedSegments: true,
    });
    expect(db.rows('sendQuotaBucket')[0]).toMatchObject({
      heldUnits: 0,
      confirmedUnits: 1,
    });
    expect(db.rows('post')[0]).toMatchObject({
      state: 'PUBLISHED',
      releaseId: 'tweet',
    });
    expect(db.rows('sendOutcomeEvent')).toHaveLength(2);
    await expect(
      service.authorizeApiSegment('org', current.id, 0, actor, later)
    ).rejects.toThrow('ACCOUNT_COORDINATION_AUDIT_REQUIRED');
  });
  it('rejects request reuse with different result facts without rolling back the original', async () => {
    const { service, create, db } = setupSend();
    await create();
    const e = await service.reserveApi('org', 'root', 'a', now);
    await service.authorizeApiSegment('org', e.id, 0, actor, now);
    await service.apiOutcome(
      'org',
      e.id,
      0,
      { status: 'confirmed', eventId: 'one', platformId: 'tweet' },
      now
    );
    await expect(
      service.apiOutcome(
        'org',
        e.id,
        0,
        { status: 'unknown', eventId: 'one' },
        now
      )
    ).rejects.toThrow('SEND_OUTCOME_EVENT_CONFLICT');
    expect(db.rows('sendIntent')[0].status).toBe('SUCCEEDED');
  });
  it.each(['root', 'second'])('keeps the account quarantined when the new owner %s settles after a conflict', async (root) => {
    const { service, create, db, quotas } = setupSend();
    quotas.resolve.mockResolvedValue({ gapMs: 0, budgets: [] });
    await create();
    await create('second');
    await create('third');
    const old = await service.reserveApi('org', 'root', 'old', now);
    await service.authorizeApiSegment('org', old.id, 0, actor, now);
    const later = new Date(now.getTime() + 31_000);
    await service.apiOutcome('org', old.id, 0, {
      status: 'definitely_not_submitted', eventId: 'stop-old', stopped: true, evidence: 'executor stopped',
    }, later);
    if (root === 'root') await service.retry('org', 'root', 'user', later);
    later.setTime(+later + 180_000);
    const owner = await service.reserveApi('org', root, 'owner', later);
    await service.authorizeApiSegment('org', owner.id, 0, actor, later);
    await expect(service.apiOutcome('org', old.id, 0, {
      status: 'confirmed', eventId: 'contradiction', platformId: 'old-result',
    }, later)).rejects.toThrow('SEND_OUTCOME_CONFLICT');
    expect(db.rows('accountWriteState')[0]).toMatchObject({
      activeExecutionId: owner.id, rolloutReady: false,
    });
    expect(db.rows('sendExecution').find((e: any) => e.id === owner.id)?.status).toBe('RECONCILING');
    await service.apiOutcome('org', owner.id, 0, {
      status: 'confirmed', eventId: 'owner-result', platformId: 'new-result',
    }, later);
    expect(db.rows('post').find((p: any) => p.id === 'root')?.releaseId).toBe('old-result');
    if (root === 'root') {
      await service.apiOutcome('org', owner.id, 0, {
        status: 'confirmed', eventId: 'other-url', platformId: 'new-result', url: 'https://x.com/new-result',
      }, later);
      await expect(service.apiOutcome('org', owner.id, 0, {
        status: 'confirmed', eventId: 'other-removal', platformId: 'new-result', removal: 'gone', evidence: 'other resource gone',
      }, later)).rejects.toThrow('CONFIRMED_REMOVAL_EVIDENCE_REQUIRED');
      expect(db.rows('post').find((p: any) => p.id === root)?.releaseURL).toBeNull();
    }
    const third = await service.reserveApi('org', 'third', 'third', later);
    await expect(service.authorizeApiSegment('org', third.id, 0, actor, later))
      .rejects.toThrow('ACCOUNT_COORDINATION_AUDIT_REQUIRED');
    expect(db.rows('accountWriteState')[0].rolloutReady).toBe(false);
  });
  it('preserves a completed retry when an older contradictory success arrives afterwards', async () => {
    const { service, create, db } = setupSend();
    await create();
    const old = await service.reserveApi('org', 'root', 'old', now);
    await service.authorizeApiSegment('org', old.id, 0, actor, now);
    const later = new Date(now.getTime() + 31_000);
    await service.apiOutcome('org', old.id, 0, {
      status: 'definitely_not_submitted', eventId: 'stop', stopped: true, evidence: 'executor stopped',
    }, later);
    await service.retry('org', 'root', 'user', later);
    later.setTime(+later + 180_000);
    const current = await service.reserveApi('org', 'root', 'current', later);
    await service.authorizeApiSegment('org', current.id, 0, actor, later);
    await service.apiOutcome('org', current.id, 0, {
      status: 'confirmed', eventId: 'completed', platformId: 'current-result', url: 'https://x.com/current-result',
    }, later);
    const contradictory = { status: 'confirmed' as const, eventId: 'contradictory', platformId: 'old-result' };
    for (let replay = 0; replay < 2; replay++)
      await expect(service.apiOutcome('org', old.id, 0, contradictory, later)).rejects.toThrow('SEND_OUTCOME_CONFLICT');
    expect(db.rows('post')[0]).toMatchObject({ releaseId: 'current-result', releaseURL: 'https://x.com/current-result' });
    expect(db.rows('accountWriteState')[0].rolloutReady).toBe(false);
    expect(db.rows('sendQuotaBucket')[0]).toMatchObject({ heldUnits: 0, confirmedUnits: 2 });
    expect(db.rows('sendQuotaReservation').map((r: any) => r.state)).toEqual(['COMMITTED', 'COMMITTED']);
  });
  it('shares a canonical actor key across OAuth and plugin integration aliases', () => {
    expect(
      canonicalSendAccount('org', 'reddit', 'reddit.user_id', 't2_ABC')
    ).toBe(canonicalSendAccount('org', 'reddit', 'reddit.user_id', 'abc'));
    expect(canonicalSendAccount('org', 'x', 'x.rest_id', 'ABC')).not.toBe(
      canonicalSendAccount('org', 'x', 'x.rest_id', 'abc')
    );
  });
});

describe('actual network submit boundary', () => {
  function context(granted = true): ControlledSubmitContext {
    return {
      consumed: false,
      invoked: false,
      authorized: false,
      authorize: vi
        .fn()
        .mockResolvedValue({
          granted,
          submitBefore: new Date(Date.now() + 30_000).toISOString(),
          serverNow: new Date().toISOString(),
        }),
    };
  }
  it('allows preparation but consumes the network mutation only once', async () => {
    const state = context();
    const network = vi.fn().mockResolvedValue('sent');
    await withControlledSubmit(state, async () => {
      expect(await controlledSubmit(network)).toBe('sent');
      await expect(controlledSubmit(network)).rejects.toThrow(
        'SEND_PERMIT_ALREADY_CONSUMED'
      );
    });
    expect(network).toHaveBeenCalledTimes(1);
  });
  it('does not invoke a network write after a denied or expired permission', async () => {
    const network = vi.fn();
    const state = context(false);
    await expect(
      withControlledSubmit(state, () => controlledSubmit(network))
    ).rejects.toThrow('SEND_PERMIT_NOT_GRANTED');
    state.consumed = false;
    state.authorize = vi
      .fn()
      .mockResolvedValue({
        granted: true,
        serverNow: now.toISOString(),
        submitBefore: now.toISOString(),
      });
    await expect(
      withControlledSubmit(state, () => controlledSubmit(network))
    ).rejects.toThrow('SEND_PERMIT_EXPIRED');
    expect(network).not.toHaveBeenCalled();
  });
  it('never replays a request after a network timeout', async () => {
    const state = context();
    const network = vi.fn().mockRejectedValue(new Error('timeout'));
    await withControlledSubmit(state, async () => {
      await expect(controlledSubmit(network)).rejects.toThrow('timeout');
      await expect(controlledSubmit(network)).rejects.toThrow(
        'SEND_PERMIT_ALREADY_CONSUMED'
      );
    });
    expect(state.invoked).toBe(true);
    expect(network).toHaveBeenCalledTimes(1);
  });
});

it.each(['linkedin','linkedin-page'])('blocks both legacy LinkedIn transport aliases after %s enrollment, even when the switch is disabled', async provider => {
  const {db,service}=setupSend();
  db.rows('integration')[0].providerIdentifier=provider;
  vi.stubEnv('ACCOUNT_BOUND_SENDING_ENABLED','false');
  expect(await service.legacyBlockedPlatforms('org')).toEqual(expect.arrayContaining(['linkedin','linkedin-page']));
  expect(await service.legacyBlockedPlatforms('other-org')).toEqual([]);
});
