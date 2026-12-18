import { confirmSendPreflight } from '../send-preflight';
import { readPublishNowRequestedAt } from '../send-dispatch';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { SendBindingService } from '../send-binding.service';
import {
  SendPolicyService,
  SEND_ACCOUNT_POLICY_KEY,
} from '../send-policy.service';
import { SendCoordinatorService } from '../send-coordinator.service';
import { SendExecutionService } from '../send-execution.service';
import { SendQuotaService } from '../send-quota.service';
import { canonicalSendAccount } from '../send-coordination.utils';
import { memorySendDatabase } from './support/memory-send-database';

const now = new Date('2026-10-16T12:00:00Z');
function fixture(action: 'POST' | 'REPLY' = 'POST') {
  const db = memorySendDatabase();
  db.seed('settings', { key: 'sending.organization_mode:org', value: { mode: 'CONTROLLED', revision: 1 } });
  db.seed('settings', {
    key: SEND_ACCOUNT_POLICY_KEY,
    value: { mode: 'OPTIONAL', revision: 1, lastRequiredRevision: 0 },
  });
  db.seed('userOrganization', {
    organizationId: 'org',
    userId: 'owner',
    disabled: false,
  });
  const projects = { assertProjectActive: vi.fn(), assertProjectAccess: vi.fn(), getActivationVerdict: async () => 'active' };
  const bindings = new SendBindingService(db as any, projects as any);
  const policies = new SendPolicyService(db as any);
  const sends = new SendCoordinatorService(
    db as any,
    bindings,
    policies,
    projects as any,
    new SendQuotaService()
  );
  const nodes = {
    authenticateIn: vi.fn(async (_tx, _org, _user, nodeId) =>
      db.rows('extensionNode').find((n) => n.id === nodeId)
    ),
  };
  const executions = new SendExecutionService(db as any, nodes as any, sends);
  const seedActor = (id = 'one', actorId = '123') => {
    const actor = {
      id,
      organizationId: 'org',
      providerIdentifier: 'x',
      identityNamespace: 'x.rest_id',
      internalId: actorId,
      profile: id,
      disabled: false,
      inBetweenSteps: false,
    };
    db.seed('integration', actor);
    db.seed('integrationProject', {
      id: `rel-${id}`,
      organizationId: 'org',
      projectId: 'project',
      integrationId: id,
      disabled: false,
      engageEnabled: true,
      integration: actor,
    });
    db.seed('accountWriteState', {
      id: `state-${id}`,
      organizationId: 'org',
      integrationId: id,
      canonicalAccountKey: canonicalSendAccount(
        'org',
        'x',
        'x.rest_id',
        actorId
      ),
      rolloutReady: true,
    });
    db.seed('extensionNode', {
      id: `node-${id}`,
      nodeId: `node-${id}`,
      organizationId: 'org',
      credentialVersion: 1,
      capabilities: {
        x: { post: true, reply: true, strictAccountVerification: true },
      },
    });
    db.seed('extensionNodeSession', {
      extensionNodeId: `node-${id}`,
      organizationId: 'org',
      platform: 'x',
      integrationId: id,
      verificationStatus: 'VERIFIED',
      verificationExpiresAt: new Date(now.getTime() + 60000),
      sessionRevision: 1,
      accountIdentity: { id: actorId, namespace: 'x.rest_id' },
    });
  };
  db.seed('post', {
    id: 'root',
    organizationId: 'org',
    projectId: 'project',
    providerIdentifier: 'x',
    group: 'group',
    parentPostId: null,
    integrationId: null,
    accountSelectionMode: 'INHERIT',
    state: 'DRAFT',
    content: 'hello',
    image: '[]',
    settings:
      action === 'REPLY'
        ? JSON.stringify({ reply_to_tweet_id: 'target' })
        : '{}',
    publishDate: now,
    publishMethod: 'EXTENSION',
    source: 'calendar',
  });
  const enqueue = (extra = {}) =>
    sends.enqueue('org', 'root', {
      userId: 'owner',
      origin: 'MANUAL',
      action,
      ...extra,
    });
  const setDefault = (integrationId: string | null, scope = 'project') =>
    db.seed(scope + 'SendBinding', {
      organizationId: 'org', ...(scope === 'project' ? { projectId: 'project' } : {}),
      platform: 'x', action, integrationId, revision: 3,
    });
  let request = 0;
  const claim = (id = 'one') =>
    executions.claim(
      { org: 'org', user: 'owner', nodeId: `node-${id}`, token: 'token' },
      { requestId: `request-${++request}`, action }
    );
  return {
    db,
    sends,
    executions,
    policies,
    bindings,
    seedActor, setDefault,
    enqueue,
    claim,
  };
}
const reviewAuth = { org: 'org', user: 'owner', nodeId: 'node-one', token: 'token' };

async function preparePermit(
  f: ReturnType<typeof fixture>,
  item: { executionId: string; leaseToken: string },
  auth = reviewAuth,
  label = 'permit-probe',
) {
  const challenge = await f.executions.preflight(auth, item.executionId, 0, item.leaseToken);
  const session = f.db.rows('extensionNodeSession').find(row => row.extensionNodeId === auth.nodeId);
  const previousProbe = session.probeId;
  session.probeId = label;
  await f.db.$transaction((tx: any) => confirmSendPreflight(tx, f.db.rows('extensionNode').find(row => row.id === auth.nodeId), {
    platform: 'x', id: session.accountIdentity.id, identityNamespace: 'x.rest_id', loggedIn: true,
    evidenceKind: 'LIVE_COOKIE_ID', probeId: label, identityObservedAt: new Date().toISOString(), preflightChallenge: challenge.challenge,
  }, session, previousProbe, new Date()));
  return () => f.executions.start(auth, item.executionId, 0, item.leaseToken);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(now);
  vi.stubEnv('ACCOUNT_BOUND_SENDING_ENABLED', 'true');
  vi.stubEnv('SEND_EXECUTION_CREDENTIAL_KEY', 'k'.repeat(32));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});
describe('OPTIONAL initial current-session binding', () => {
  it('waits for a configured account, then freezes the matching default', async () => {
    const f = fixture();
    f.seedActor();
    const queued = await f.enqueue();
    expect(queued).toMatchObject({
      integrationId: null,
      accountSelectionMode: 'CURRENT_SESSION',
      accountResolution: 'AWAITING_CURRENT_ACTOR',
      publishMethod: 'EXTENSION',
    });
    expect(f.db.rows('sendExecution')).toHaveLength(0);
    expect((await f.claim()).items).toEqual([]);
    expect(f.db.rows('sendExecution')).toHaveLength(0);
    f.setDefault('one');
    const first = (await f.claim()).items[0];
    expect(first).toMatchObject({
      integrationId: 'one',
      targetAccount: { id: '123', idNamespace: 'x.rest_id' },
    });
    expect(f.db.rows('post')[0]).toMatchObject({
      integrationId: 'one',
      accountResolution: 'RESOLVED', accountSelectionMode: 'INHERIT', bindingSource: 'PROJECT', bindingSourceRevision: 3,
      routeRevision: 1,
    });
    expect(f.db.rows('sendIntent')[0]).toMatchObject({
      integrationId: 'one',
      routeRevision: 1,
    });
    expect(f.db.rows('sendQuotaReservation')).toHaveLength(0);
  });
  it('allows only one actor when two different terminals race', async () => {
    const f = fixture();
    f.seedActor();
    f.seedActor('two', '456');
    await f.enqueue();
    f.setDefault('one');
    const results = await Promise.all([f.claim('two'), f.claim('one')]);
    expect(results.flatMap((r) => r.items)).toHaveLength(1);
    expect(f.db.rows('sendExecution')).toHaveLength(1);
    expect(f.db.rows('sendIntent')[0].integrationId).toBe('one');
  });
  it.each(['POST', 'REPLY'] as const)('never grants %s to a historical login without an effective account', async action => {
    const f = fixture(action);
    f.seedActor();
    f.seedActor('two', '456');
    f.db.seed('engageConfig', { organizationId: 'org', projectId: 'project', metadata: {
      automationEnabled: true, autoReplyEnabled: true, publishingEnabled: true,
      replyPolicies: { x: { autoReplyEnabled: true, publishingEnabled: true, dailyReplyLimit: 8,
        windowStart: '00:00', windowEnd: '23:59', timezone: 'UTC' } },
    } });
    await f.enqueue({ origin: 'AUTOMATION' });
    expect((await f.claim()).items).toEqual([]);
    f.setDefault('one', 'organization');
    f.setDefault('two');
    expect((await f.claim()).items).toEqual([]);
    expect(f.db.rows('sendIntent')[0].integrationId).toBeNull();
    expect((await f.claim('two')).items[0].integrationId).toBe('two');
  });
  it.each(['POST', 'REPLY'] as const)('holds a changed inherited %s on the original until account selection', async action => {
    const f = fixture(action);
    f.seedActor();
    f.seedActor('two', '456');
    f.setDefault('one');
    await f.enqueue({ publishNow: action === 'POST' });
    f.db.rows('projectSendBinding')[0].integrationId = 'two';
    expect((await f.claim('one')).items).toEqual([]);
    expect((await f.claim('two')).items).toEqual([]);
    expect(f.db.rows('sendExecution')).toHaveLength(0);
    expect(f.db.rows('sendQuotaReservation')).toHaveLength(0);
    expect(f.db.rows('sendIntent')[0]).toMatchObject({ status: 'QUEUED', integrationId: 'one' });
    f.db.rows('projectSendBinding')[0].integrationId = 'one';
    expect((await f.claim('one')).items).toEqual([]);
    expect(await f.sends.businessSummary('org', 'owner', 'root')).toMatchObject({
      status: 'QUEUED', timing: { reason: 'SEND_BINDING_RECONFIRMATION_REQUIRED' },
      allowedActions: { selectAccount: { allowed: true } },
    });
  });
  it('blocks a cleared organization default and retains manual overrides', async () => {
    const f = fixture();
    f.seedActor();
    f.setDefault('one', 'organization');
    await f.enqueue();
    f.db.rows('organizationSendBinding')[0].integrationId = null;
    expect((await f.claim()).items).toEqual([]);
    const manual = fixture();
    manual.seedActor();
    manual.seedActor('two', '456');
    manual.setDefault('two');
    await manual.enqueue({ explicitIntegrationId: 'one' });
    expect((await manual.claim('two')).items).toEqual([]);
    expect((await manual.claim()).items[0].integrationId).toBe('one');
  });
  it('withholds a lost claim response and cancels an unstarted reservation after the default changes', async () => {
    const f = fixture();
    f.seedActor();
    f.seedActor('two', '456');
    f.setDefault('one');
    await f.enqueue();
    const auth = { org: 'org', user: 'owner', nodeId: 'node-one', token: 'token' };
    const body = { action: 'POST' as const, requestId: 'targeted', rootPostId: 'root', authorizationMode: 'NATIVE_FLOW_V1' as const };
    const item = (await f.executions.claim(auth, body)).items[0];
    f.db.rows('projectSendBinding')[0].integrationId = 'two';
    expect((await f.executions.claim(auth, body)).items).toEqual([]);
    f.db.rows('projectSendBinding')[0].integrationId = 'one';
    expect((await f.executions.claim(auth, body)).items).toEqual([]);
    f.db.rows('projectSendBinding')[0].integrationId = 'two';
    const challenge = await f.executions.preflight(auth, item.executionId, 0, item.leaseToken);
    const session = f.db.rows('extensionNodeSession')[0];
    session.probeId = 'fresh';
    await f.db.$transaction((tx: any) => confirmSendPreflight(tx, f.db.rows('extensionNode')[0], {
      platform: 'x', id: '123', identityNamespace: 'x.rest_id', loggedIn: true, evidenceKind: 'LIVE_COOKIE_ID',
      probeId: 'fresh', identityObservedAt: now.toISOString(), preflightChallenge: challenge.challenge,
    }, session, 'old', now));
    expect(await f.executions.start(auth, item.executionId, 0, item.leaseToken,
      { authorizationMode: 'NATIVE_FLOW_V1' })).toMatchObject({ granted: false });
    expect(f.db.rows('sendExecution')[0].status).toBe('CANCELLED');
    expect(f.db.rows('sendIntent')[0]).toMatchObject({ status: 'QUEUED', activeExecutionId: null });
    expect(f.db.rows('sendQuotaReservation')).toHaveLength(0);
    await f.sends.rescheduleQueuedPost('org', 'root', 'owner', now, 0, 1, true,
      { requestId: 'select-again', integrationId: 'two' });
    expect((await f.claim('one')).items).toEqual([]);
    expect((await f.claim('two')).items[0]).toMatchObject({ integrationId: 'two', sendIntentId: item.sendIntentId });
    expect(f.db.rows('sendIntent')).toHaveLength(1);
  });
  it.each(['POST', 'REPLY'] as const)('keeps an inherited %s held through two saved default changes without a claimant', async action => {
    const f = fixture(action);
    f.db.rows('userOrganization')[0].role = 'ADMIN';
    f.seedActor();
    f.seedActor('two', '456');
    f.setDefault('one');
    await f.enqueue();
    const save = (integrationId: string) => f.bindings.saveDefaults('org', 'owner', {
      requestId: `default-${integrationId}`, accounts: { x: { [action]: { integrationId } } },
    }, 'project');
    await save('two');
    await save('one');
    expect(f.db.rows('post')[0]).toMatchObject({ accountResolution: 'PRESELECTION_REQUIRED', integrationId: 'one' });
    expect((await f.claim()).items).toEqual([]);
    expect(f.db.rows('sendExecution')).toHaveLength(0);
  });

  it.each([false, true])('requires reselection on requeue after withdrawal (historical draft with default round trip: %s)', async historicalDraft => {
    const f = fixture();
    f.db.rows('userOrganization')[0].role = 'ADMIN';
    f.seedActor();
    f.seedActor('two', '456');
    f.setDefault('one');
    await f.enqueue();
    const edit = (type: 'draft' | 'now', route: number, content: number) => f.sends.editUnsentPost('org', 'owner', {
      requestId: `edit-${type}`, projectId: 'project', type, date: now.toISOString(), posts: [{
        accountSelectionMode: 'INHERIT', expectedRouteRevision: route, expectedContentRevision: content,
        value: [{ id: 'root', content: 'hello' }],
      }],
    } as any, async tx => [await tx.post.findUniqueOrThrow({ where: { id: 'root' } })]);
    await edit('draft', 0, 1);
    if (historicalDraft) {
      f.db.rows('post')[0].accountResolution = 'RESOLVED';
      for (const integrationId of ['two', 'one']) {
        await f.bindings.saveDefaults('org', 'owner', {
          requestId: `draft-default-${integrationId}`, accounts: { x: { POST: { integrationId } } },
        }, 'project');
      }
    }
    expect((await f.sends.businessSummary('org', 'owner', 'root')).timing.reason)
      .toBe('SEND_BINDING_RECONFIRMATION_REQUIRED');
    await edit('now', 1, 2);
    expect((await f.claim()).items).toEqual([]);
    expect(f.db.rows('sendExecution')).toHaveLength(0);
    expect(f.db.rows('sendQuotaReservation')).toHaveLength(0);
    await f.sends.rescheduleQueuedPost('org', 'root', 'owner', now, 2, 3, true,
      { requestId: 'confirm-original', integrationId: 'one' });
    expect((await f.claim()).items[0]?.integrationId).toBe('one');
  });

  it.each([
    { configuredMode: 'CONTROLLED', reallocation: { remainingCount: 1 } },
    { configuredMode: 'AUTONOMOUS', transition: { targetMode: 'CONTROLLED' }, reallocation: null },
    null,
  ])('automatically verifies a frozen explicit route with historical mode receipt %j', async (receipt) => {
    const f = fixture();
    f.seedActor();
    f.seedActor('two', '456');
    f.db.rows('post')[0].createdAt = new Date(+now - 60_000);
    if (receipt) f.db.seed('sendMutationReceipt', {
      organizationId: 'org', operation: 'organization-send-mode', createdAt: new Date(+now - 30_000), result: receipt,
    });
    f.setDefault('two');
    await f.enqueue({ explicitIntegrationId: 'one' });
    // Simulate the old reallocation path, which wrote EXPLICIT without a selection receipt.
    f.db.rows('sendIntent')[0].context = null;
    expect((await f.claim('two')).items).toEqual([]);
    expect(f.db.rows('sendExecution')).toHaveLength(0);
    expect((await f.claim()).items[0]?.integrationId).toBe('one');
    expect(f.db.rows('sendIntent')).toHaveLength(1);
  });

  it.each(['send-create', 'queue-reply', null] as const)('verifies the frozen account before a permit without historical choice evidence (generic receipt: %s)', async operation => {
    const action = operation === 'queue-reply' ? 'REPLY' : 'POST';
    const f = fixture(action);
    f.seedActor();
    f.seedActor('two', '456');
    f.setDefault('two');
    f.db.rows('post')[0].createdAt = new Date(+now - 60_000);
    if (operation === 'send-create')
      await f.sends.prepareCreation('org', 'owner', 'old-prepare', 'old-item', 'fingerprint', 'root');
    await f.enqueue({ explicitIntegrationId: 'one' });
    if (operation === 'send-create')
      expect(await f.sends.replayCreation('org', 'owner', 'old-prepare', 'old-item', 'fingerprint')).toBe('root');
    const item = (await f.claim()).items[0];
    const intent = f.db.rows('sendIntent')[0];
    // Model a historical reservation whose only evidence is a generic receipt.
    intent.context = null;
    if (operation === 'queue-reply') f.db.seed('sendMutationReceipt', {
      organizationId: 'org', operation: 'queue-reply:root', result: { rootPostId: 'root', sendIntentId: intent.id },
    });
    const start = await preparePermit(f, item);
    await expect(start()).resolves.toMatchObject({ granted: true });
    expect(f.db.rows('sendSegment')[0].permitHash).toBeTruthy();
  });

  it.each([0, 1])('uses current account verification independently of a historical selection receipt (receipt revision: %s)', async revision => {
    const f = fixture();
    f.seedActor();
    f.seedActor('two', '456');
    f.setDefault('two');
    await f.enqueue({ explicitIntegrationId: 'one' });
    const item = (await f.claim()).items[0];
    const intent = f.db.rows('sendIntent')[0];
    intent.context = null;
    f.db.seed('sendMutationReceipt', {
      organizationId: 'org', operation: 'post-now-account:root',
      result: { rootPostId: 'root', sendIntentId: intent.id, integrationId: 'one', routeRevision: revision },
    });
    const start = await preparePermit(f, item);
    await expect(start()).resolves.toMatchObject({ granted: true });
  });

  it('denies a valid preflight when an older worker reserved a withdrawn and requeued original', async () => {
    const f = fixture();
    f.seedActor();
    f.setDefault('one');
    await f.enqueue();
    const edit = (type: 'draft' | 'now', route: number, content: number) => f.sends.editUnsentPost('org', 'owner', {
      requestId: `permit-edit-${type}`, projectId: 'project', type, date: now.toISOString(), posts: [{
        accountSelectionMode: 'INHERIT', expectedRouteRevision: route, expectedContentRevision: content,
        value: [{ id: 'root', content: 'hello' }],
      }],
    } as any, async tx => [await tx.post.findUniqueOrThrow({ where: { id: 'root' } })]);
    await edit('draft', 0, 1);
    await edit('now', 1, 2);
    expect(f.db.rows('post')[0].accountResolution).toBe('PRESELECTION_REQUIRED');
    f.db.rows('post')[0].accountResolution = 'RESOLVED';
    const item = (await f.claim()).items[0];
    f.db.rows('post')[0].accountResolution = 'PRESELECTION_REQUIRED';
    const start = await preparePermit(f, item);
    await expect(start()).rejects.toThrow('SEND_BINDING_RECONFIRMATION_REQUIRED');
    expect(f.db.rows('sendSegment')[0].permitHash).toBeFalsy();
    expect(f.db.rows('sendQuotaReservation')).toHaveLength(0);
  });

  it.each(['POST', 'REPLY'] as const)('honors an original pre-upgrade explicit %s created during uninterrupted Controlled mode', async action => {
    const f = fixture(action);
    f.seedActor();
    f.setDefault('one');
    f.db.rows('settings')[0].updatedAt = new Date(+now - 60_000);
    await f.enqueue({ explicitIntegrationId: 'one' });
    f.db.rows('sendIntent')[0].context = null;
    expect((await f.sends.businessSummary('org', 'owner', 'root')).timing.reason)
      .not.toBe('SEND_BINDING_RECONFIRMATION_REQUIRED');
    const item = (await f.claim()).items[0];
    expect(item.integrationId).toBe('one');
    await expect((await preparePermit(f, item))()).resolves.toMatchObject({ granted: true });
  });

  it('verifies an unchanged explicit target when the mode setting is as recent as the original', async () => {
    const f = fixture();
    f.seedActor();
    f.setDefault('one');
    await f.enqueue({ explicitIntegrationId: 'one' });
    f.db.rows('settings')[0].updatedAt = f.db.rows('post')[0].createdAt;
    f.db.rows('sendIntent')[0].context = null;
    const item = (await f.claim()).items[0];
    expect(item.integrationId).toBe('one');
    await expect((await preparePermit(f, item))()).resolves.toMatchObject({ granted: true });
  });

  it('verifies the same frozen explicit target after a versioned edit', async () => {
    const f = fixture();
    f.seedActor();
    f.setDefault('one');
    f.db.rows('settings')[0].updatedAt = new Date(+now - 60_000);
    await f.enqueue({ explicitIntegrationId: 'one' });
    Object.assign(f.db.rows('sendIntent')[0], { context: null, routeRevision: 1 });
    f.db.rows('post')[0].routeRevision = 1;
    expect((await f.claim()).items[0]?.integrationId).toBe('one');
  });

  it.each(['POST', 'REPLY'] as const)('automatically verifies the unchanged explicit %s account and clears only its stale hold', async action => {
    const f = fixture(action);
    f.seedActor();
    f.seedActor('two', '456');
    await f.enqueue({ explicitIntegrationId: 'one' });
    const root = f.db.rows('post')[0];
    const intent = f.db.rows('sendIntent')[0];
    root.accountResolution = 'PRESELECTION_REQUIRED';
    intent.context = null;
    expect((await f.sends.businessSummary('org', 'owner', 'root')).timing.reason)
      .not.toBe('SEND_BINDING_RECONFIRMATION_REQUIRED');
    expect((await f.claim('two')).items).toEqual([]);
    expect(root.accountResolution).toBe('PRESELECTION_REQUIRED');
    const session = f.db.rows('extensionNodeSession')[0];
    session.accountIdentity.id = '456';
    expect((await f.claim()).items).toEqual([]);
    expect(f.db.rows('post')[0].accountResolution).toBe('PRESELECTION_REQUIRED');
    expect(f.db.rows('sendExecution')).toHaveLength(0);
    f.db.rows('extensionNodeSession')[0].accountIdentity.id = '123';
    const item = (await f.claim()).items[0];
    expect(item).toMatchObject({ integrationId: 'one', sendIntentId: intent.id });
    expect(f.db.rows('post')[0]).toMatchObject({ id: root.id, accountResolution: 'RESOLVED', integrationId: 'one' });
    expect(f.db.rows('sendIntent')).toHaveLength(1);
    await expect((await preparePermit(f, item))()).resolves.toMatchObject({ granted: true });
  });

  it('retains a stale explicit hold when reservation preparation rolls back', async () => {
    const f = fixture();
    f.seedActor();
    await f.enqueue({ explicitIntegrationId: 'one' });
    f.db.rows('post')[0].accountResolution = 'PRESELECTION_REQUIRED';
    f.db.rows('post')[0].image = '[{}]';
    expect((await f.claim()).items).toEqual([]);
    expect(f.db.rows('post')[0].accountResolution).toBe('PRESELECTION_REQUIRED');
    expect(f.db.rows('sendExecution')).toHaveLength(0);
  });

  it.each(['RECONCILING', 'FAILED_FINAL', 'SUCCEEDED'] as const)('never turns a stale account hold into an automatic replay of %s', async status => {
    const f = fixture();
    f.seedActor();
    await f.enqueue({ explicitIntegrationId: 'one' });
    f.db.rows('post')[0].accountResolution = 'PRESELECTION_REQUIRED';
    f.db.rows('sendIntent')[0].status = status;
    expect((await f.claim()).items).toEqual([]);
    expect(f.db.rows('sendExecution')).toHaveLength(0);
    expect(f.db.rows('sendIntent')[0].status).toBe(status);
  });

  it.each(['prefill', 'confirmed', 'different', 'mismatch'] as const)(
    'rechecks the held account on scheduled edit: %s', async choice => {
      const f = fixture();
      f.seedActor();
      f.seedActor('two', '456');
      f.setDefault('one');
      f.db.rows('userOrganization')[0].role = 'ADMIN';
      await f.enqueue();
      const intentId = f.db.rows('sendIntent')[0].id;
      await f.bindings.saveDefaults('org', 'owner', {
        requestId: 'switch', accounts: { x: { POST: { integrationId: 'two' } } },
      }, 'project');
      const id = choice === 'different' ? 'two' : 'one';
      const date = new Date(+now + 30_000);
      const edit = () => f.sends.editUnsentPost('org', 'owner', {
        requestId: 'restore-schedule', projectId: 'project', type: 'schedule', date: date.toISOString(),
        posts: [{ integration: { id }, accountSelectionMode: 'EXPLICIT',
          confirmedIntegrationId: choice === 'confirmed' ? 'one' : choice === 'mismatch' ? 'two' : undefined,
          expectedRouteRevision: 0, expectedContentRevision: 1, value: [{ id: 'root', content: 'hello' }] }],
      } as any, async tx => [await tx.post.update({ where: { id: 'root' }, data: { publishDate: date } })]);
      if (choice === 'mismatch') {
        await expect(edit()).rejects.toThrow('SEND_BINDING_RECONFIRMATION_REQUIRED');
        expect(f.db.rows('post')[0].routeRevision).toBe(0);
        return;
      }
      const result = await edit();
      expect(result.sending.timing?.reason).toBe(choice === 'prefill' ? 'SEND_BINDING_RECONFIRMATION_REQUIRED' : undefined);
      expect(result.confirmedIntegrationId).toBe(choice === 'confirmed' ? 'one' : undefined);
      if (choice === 'confirmed') expect(result).toMatchObject({
        state: 'QUEUE', sending: { status: 'QUEUED', accountSelectionMode: 'EXPLICIT', integrationId: 'one' },
      });
      expect(await edit()).toEqual(JSON.parse(JSON.stringify(result)));
      expect(f.db.rows('post')[0]).toMatchObject({ sendIntentId: intentId, integrationId: id, routeRevision: 1,
        accountResolution: choice === 'prefill' ? 'PRESELECTION_REQUIRED' : 'RESOLVED' });
      expect((await f.claim(id)).items).toEqual([]);
      vi.setSystemTime(new Date(+date + 1));
      expect((await f.claim(id === 'one' ? 'two' : 'one')).items).toEqual([]);
      const items = (await f.claim(id)).items;
      expect(items).toHaveLength(choice === 'prefill' ? 0 : 1);
      if (items.length) expect(items[0]).toMatchObject({ integrationId: id, sendIntentId: intentId });
    }
  );

  it('keeps a deliberate explicit account on a preexisting draft', async () => {
    const f = fixture();
    f.seedActor();
    f.seedActor('two', '456');
    f.db.rows('post')[0].createdAt = new Date(+now - 60_000);
    f.setDefault('two');
    await f.enqueue({ explicitIntegrationId: 'one' });
    expect((await f.claim()).items[0]?.integrationId).toBe('one');
  });

  it.each(['POST', 'REPLY'] as const)('does not replay an expired legacy %s without a stop receipt', async action => {
    const f = fixture(action);
    f.seedActor();
    f.seedActor('two', '456');
    f.setDefault('one');
    await f.enqueue();
    const item = (await f.claim()).items[0];
    vi.setSystemTime(new Date(+now + 115_000));
    const start = await preparePermit(f, item);
    vi.setSystemTime(new Date(+now + 121_000));
    await expect(start()).rejects.toThrow('SEND_LEASE_EXPIRED');
    expect(await f.claim()).toMatchObject({ items: [], reason: 'SEND_RECONCILIATION_REQUIRED' });
    if (action === 'POST') {
      f.db.rows('projectSendBinding')[0].integrationId = 'two';
      await expect(f.sends.rescheduleQueuedPost('org', 'root', 'owner', new Date(), 0, 1, true,
        { requestId: 'reselect-legacy', integrationId: 'two' })).rejects.toThrow('SEND_ACCOUNT_CHANGE_UNSAFE');
    }
    expect(f.db.rows('sendExecution')).toHaveLength(1);
    expect(f.db.rows('sendExecution')[0]).toMatchObject({ id: item.executionId, status: 'RESERVED' });
    expect(f.db.rows('sendQuotaReservation')).toHaveLength(0);
    await f.executions.stop({ org: 'org', user: 'owner', nodeId: 'node-one', token: 'token' },
      item.executionId, 0, item.leaseToken, { eventId: 'legacy-stopped', lastPhase: 'PREPARED',
        permitHash: '', journalDigest: 'a'.repeat(64), noPendingSubmit: true, executorStoppedAt: new Date().toISOString() });
    if (action === 'POST') {
      await f.sends.rescheduleQueuedPost('org', 'root', 'owner', new Date(), 0, 1, true,
        { requestId: 'reselect-after-stop', integrationId: 'two' });
    } else {
      await f.sends.retry('org', 'root', 'owner', new Date());
    }
    vi.setSystemTime(Date.now() + 180_000);
    const nextAuth = action === 'POST' ? { ...reviewAuth, nodeId: 'node-two' } : reviewAuth;
    const next = (await f.claim(action === 'POST' ? 'two' : 'one')).items[0];
    expect(next.sendIntentId).toBe(item.sendIntentId);
    const startAfterStop = await preparePermit(f, next, nextAuth, 'permit-after-stop');
    expect(await startAfterStop()).toMatchObject({ granted: true });
  });

  it.each(['POST', 'REPLY'] as const)('denies a replacement %s permit when legacy execution history lacks a stop', async action => {
    const f = fixture(action);
    f.seedActor();
    f.setDefault('one');
    await f.enqueue();
    const item = (await f.claim()).items[0];
    // An earlier replica could expire a reservation and reserve a replacement without a stop.
    const previous = structuredClone(f.db.rows('sendExecution')[0]);
    f.db.seed('sendExecution', { ...previous, id: 'expired-without-stop', status: 'EXPIRED' });
    const start = await preparePermit(f, item);
    await expect(start()).rejects.toThrow('STOP_CONFIRMATION_REQUIRED');
    expect(f.db.rows('sendSegment')[0].permitHash).toBeFalsy();
    expect(f.db.rows('sendQuotaReservation')).toHaveLength(0);
  });

  it('retains the hold across default changes with an exposed legacy draft', async () => {
    const f = fixture();
    f.db.rows('userOrganization')[0].role = 'ADMIN';
    f.seedActor();
    f.seedActor('two', '456');
    f.setDefault('one');
    await f.enqueue();
    const auth = { org: 'org', user: 'owner', nodeId: 'node-one', token: 'token' };
    const item = (await f.claim()).items[0];
    await f.executions.draftExposure(auth, item.executionId, 0, item.leaseToken);
    for (const integrationId of ['two', 'one']) {
      await f.bindings.saveDefaults('org', 'owner', {
        requestId: `exposed-${integrationId}`, accounts: { x: { POST: { integrationId } } },
      }, 'project');
    }
    const challenge = await f.executions.preflight(auth, item.executionId, 0, item.leaseToken);
    const session = f.db.rows('extensionNodeSession')[0];
    session.probeId = 'fresh';
    await f.db.$transaction((tx: any) => confirmSendPreflight(tx, f.db.rows('extensionNode')[0], {
      platform: 'x', id: '123', identityNamespace: 'x.rest_id', loggedIn: true, evidenceKind: 'LIVE_COOKIE_ID',
      probeId: 'fresh', identityObservedAt: now.toISOString(), preflightChallenge: challenge.challenge,
    }, session, 'old', now));
    await expect(f.executions.start(auth, item.executionId, 0, item.leaseToken))
      .rejects.toThrow('SEND_BINDING_RECONFIRMATION_REQUIRED');
    expect(f.db.rows('sendSegment')[0]).toMatchObject({ status: 'PENDING', result: { status: 'draft_exposed' } });
    expect(f.db.rows('sendQuotaReservation')).toHaveLength(0);
  });

  it('reports account reselection ahead of an offline local-video browser', async () => {
    const f = fixture();
    f.seedActor();
    f.setDefault('one');
    await f.enqueue();
    f.db.rows('post')[0].image = JSON.stringify([{ storageType: 'local_opfs',
      localAssetId: 'ac2ad10a-793a-442a-80ce-076f0a3f0a21', ownerNodeId: 'missing-node',
      fileName: 'sample.mp4', mimeType: 'video/mp4', fileSize: 200 }]);
    expect(await f.sends.businessSummary('org', 'owner', 'root')).toMatchObject({
      timing: { reason: 'LOCAL_VIDEO_OWNER_OFFLINE' },
    });
    f.db.rows('projectSendBinding')[0].integrationId = 'two';
    expect(await f.sends.businessSummary('org', 'owner', 'root')).toMatchObject({
      status: 'QUEUED', timing: { reason: 'SEND_BINDING_RECONFIRMATION_REQUIRED' },
    });
  });

  it('retains the REQUIRED barrier even after the system is relaxed again', async () => {
    const f = fixture();
    f.seedActor();
    await f.enqueue();
    f.setDefault('one');
    f.db.rows('settings').find(row => row.key === SEND_ACCOUNT_POLICY_KEY).value = {
      mode: 'OPTIONAL',
      revision: 3,
      lastRequiredRevision: 2,
    };
    expect((await f.claim()).items).toEqual([]);
    expect(f.db.rows('sendIntent')[0].integrationId).toBeNull();
    expect(f.db.rows('post')[0].accountResolution).toBe(
      'PRESELECTION_REQUIRED'
    );
  });
  it.each([
    'disabled-relation',
    'wrong-actor',
    'unaudited',
    'owner-left',
  ])('does not bind an ineligible actor: %s', async (reason) => {
    const f = fixture();
    f.seedActor();
    await f.enqueue();
    f.setDefault('one');
    if (reason === 'disabled-relation')
      f.db.rows('integrationProject')[0].disabled = true;
    if (reason === 'wrong-actor')
      f.db.rows('extensionNodeSession')[0].accountIdentity.id = '999';
    if (reason === 'unaudited')
      f.db.rows('accountWriteState')[0].rolloutReady = false;
    if (reason === 'owner-left')
      f.db.rows('userOrganization')[0].disabled = true;
    expect((await f.claim()).items).toEqual([]);
    expect(f.db.rows('sendIntent')[0].integrationId).toBeNull();
  });
  it('requires engageEnabled for a current-session reply', async () => {
    const f = fixture('REPLY');
    f.seedActor();
    await f.enqueue();
    f.setDefault('one');
    f.db.rows('integrationProject')[0].engageEnabled = false;
    expect((await f.claim()).items).toEqual([]);
  });
  it('honors valid defaults and never treats an invalid default as unbound', async () => {
    const f = fixture();
    f.seedActor();
    f.db.seed('projectSendBinding', {
      organizationId: 'org',
      projectId: 'project',
      platform: 'x',
      action: 'POST',
      integrationId: 'one',
    });
    expect((await f.enqueue()).integrationId).toBe('one');
    const g = fixture();
    g.seedActor();
    g.db.seed('projectSendBinding', {
      organizationId: 'org',
      projectId: 'project',
      platform: 'x',
      action: 'POST',
      integrationId: 'missing',
    });
    await expect(g.enqueue()).rejects.toThrow('ACCOUNT_NOT_ASSIGNED');
  });
  it('respects a stricter owner preference', async () => {
    const f = fixture();
    f.db.seed('userSendPreference', {
      userId: 'owner',
      requirePreselectedAccount: true,
    });
    await expect(f.enqueue()).rejects.toThrow('SEND_BINDING_REQUIRED');
  });
  it('accepts the old API route field but queues new work only for the plugin', async () => {
    const f = fixture();
    f.seedActor();
    expect((await f.enqueue({ publishMethod: 'API' })).publishMethod).toBe(
      'EXTENSION'
    );
  });
});

it('rolls back first binding if reservation preparation fails in the same transaction', async () => {
  const f = fixture();
  f.seedActor();
  await f.enqueue();
  f.setDefault('one');
  f.db.rows('post')[0].image = '[{}]';
  expect((await f.claim()).items).toEqual([]);
  expect(f.db.rows('sendIntent')[0]).toMatchObject({
    integrationId: null,
    routeRevision: 0,
  });
  expect(f.db.rows('post')[0]).toMatchObject({
    integrationId: null,
    accountResolution: 'AWAITING_CURRENT_ACTOR',
  });
  expect(f.db.rows('sendExecution')).toHaveLength(0);
});
it.each([true, false])(
  'serializes first binding and a system-policy tightening, binding first: %s',
  async (bindingFirst) => {
    const f = fixture();
    f.seedActor();
    await f.enqueue();
    f.setDefault('one');
    f.db.seed('user', { id: 'admin', isSuperAdmin: true });
    const tighten = () =>
      f.policies.saveSystem('admin', {
        expectedRevision: 1,
        requestId: 'tighten',
        value: { mode: 'REQUIRED' },
      });
    // Invocation order is not lock order: discovery now precedes the short binding transaction.
    let locked!: () => void;
    const bindingLock = new Promise<void>((resolve) => { locked = resolve; });
    const lock = f.policies.lockSystemInTransaction.bind(f.policies);
    vi.spyOn(f.policies, 'lockSystemInTransaction').mockImplementation(async (tx) => {
      const result = await lock(tx);
      locked();
      return result;
    });
    const claiming = bindingFirst ? f.claim() : null;
    if (bindingFirst) await bindingLock;
    const results = bindingFirst
      ? await Promise.all([claiming!, tighten()])
      : await Promise.all([tighten(), f.claim()]);
    const claim: any = results[bindingFirst ? 0 : 1];
    expect(claim.items).toHaveLength(bindingFirst ? 1 : 0);
    expect(f.db.rows('sendIntent')[0].integrationId).toBe(
      bindingFirst ? 'one' : null
    );
  }
);
it('does not convert an explicit but missing account into CURRENT_SESSION', async () => {
  const f = fixture();
  f.db.rows('post')[0].accountSelectionMode = 'EXPLICIT';
  await expect(f.enqueue()).rejects.toThrow('SEND_BINDING_REQUIRED');
});
it('requires reconfirming an old draft whose account-selection provenance is unknown', async () => {
  const f = fixture();
  f.seedActor();
  f.db.rows('post')[0].integrationId = 'one';
  f.db.rows('post')[0].accountSelectionMode = null;
  await expect(f.enqueue()).rejects.toThrow(
    'SEND_BINDING_RECONFIRMATION_REQUIRED'
  );
  expect(
    (await f.enqueue({ explicitIntegrationId: 'one' })).integrationId
  ).toBe('one');
});

it('keeps dispatch metadata through first actor binding while freezing pure account identity', async () => {
 const f=fixture(); f.seedActor();
 await f.enqueue({publishNow:true});
 expect(f.db.rows('post')[0].sendTarget).toEqual({dispatch:{mode:'now',requestedAt:now.toISOString()}});
 expect(f.db.rows('sendIntent')[0].target).toBeNull();
 f.setDefault('one');
 const item=(await f.claim()).items[0];
 expect(item?.targetAccount).toMatchObject({id:'123',idNamespace:'x.rest_id'});
 expect(item?.targetAccount).not.toHaveProperty('dispatch');
 expect(readPublishNowRequestedAt(f.db.rows('post')[0].sendTarget)).toEqual(now);
 expect(f.db.rows('sendIntent')[0].target).not.toHaveProperty('dispatch');
 expect(f.db.rows('sendExecution')[0].target).not.toHaveProperty('dispatch');
});

it.each(['POST', 'REPLY'] as const)('allows optional %s binding after the retired identity TTL', async action => {
  const f = fixture(action);
  f.seedActor();
  await f.enqueue();
  f.setDefault('one');
  f.db.rows('extensionNodeSession')[0].verificationExpiresAt = new Date('2020-01-01T00:00:00Z');
  expect((await f.claim()).items).toHaveLength(1);
  expect(f.db.rows('sendIntent')[0].integrationId).not.toBeNull();
});
