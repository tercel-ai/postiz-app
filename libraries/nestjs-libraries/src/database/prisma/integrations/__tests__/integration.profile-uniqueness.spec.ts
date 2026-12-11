import { describe, expect, it, vi } from 'vitest';
import { SocialAccountIdentityService } from '../../../../extension/social-account-identity.service';
import { IntegrationRepository } from '../integration.repository';
import { memorySendDatabase } from '../../../../extension/__tests__/support/memory-send-database';

function fixture() {
  const db = memorySendDatabase();
  const repository = new IntegrationRepository(
    { model: db } as any, {} as any, {} as any, {} as any,
    {} as any, {} as any, {} as any
  );
  const seed = (data: Record<string, unknown>) => db.seed('integration', {
    organizationId: 'org', providerIdentifier: 'devto', type: 'social',
    identityNamespace: 'legacy', internalId: 'old', profile: '@Alice', ...data,
  });
  const connect = (username?: string, internalId = 'new', type: 'social' | 'article' = 'social') =>
    repository.createOrUpdateIntegration(undefined, false, 'org', 'Alice', undefined,
      type, internalId, 'devto', 'secret', '', 0, username);
  return { db, repository, seed, connect };
}

describe('social account deletion', () => {
  it('clears its project and organization sending defaults without changing other accounts', async () => {
    const f = fixture();
    f.seed({ id: 'deleted' });
    f.seed({ id: 'other', internalId: 'another-actor' });
    for (const scope of ['projectSendBinding', 'organizationSendBinding']) {
      f.db.seed(scope, { organizationId: 'org', integrationId: 'deleted', action: 'POST', revision: 2 });
      f.db.seed(scope, { organizationId: 'org', integrationId: 'deleted', action: 'REPLY', revision: 3 });
      f.db.seed(scope, { organizationId: 'org', integrationId: 'other', action: 'POST', revision: 1 });
    }

    await expect(f.repository.deleteChannel('org', 'deleted'))
      .resolves.toMatchObject({ deletedAt: expect.any(Date) });
    await f.repository.deleteChannel('org', 'deleted');
    for (const scope of ['projectSendBinding', 'organizationSendBinding']) {
      expect(f.db.rows(scope)).toMatchObject([
        { integrationId: null, revision: 3 },
        { integrationId: null, revision: 4 },
        { integrationId: 'other', revision: 1 },
      ]);
    }
  });
});

describe('verified OAuth refresh writes', () => {
  it('rotates only the linked row and will not restore it if it was removed after initiation', async () => {
    const f = fixture();
    f.seed({ id: 'original', deletedAt: null, inBetweenSteps: false });
    const refresh = () => f.repository.createOrUpdateIntegration(
      undefined, false, 'org', 'Alice', undefined, 'social', 'old', 'devto',
      'rotated', 'grant', 3600, 'alice', false, 'old', undefined, undefined,
      'legacy', undefined, 'original',
    );
    await expect(f.repository.findOAuthRefreshTarget('org', 'devto', 'old')).resolves.toMatchObject({ id: 'original' });
    await expect(f.repository.findOAuthRefreshTarget('other', 'devto', 'old')).resolves.toBeNull();
    await expect(refresh()).resolves.toMatchObject({ id: 'original', token: 'rotated' });
    await f.repository.updateIntegration('original', { deletedAt: new Date() });
    await expect(refresh()).rejects.toThrow('INVALID_REFRESH_TARGET');
    expect(f.db.rows('integration')).toHaveLength(1);
    expect(f.db.rows('integration')[0].deletedAt).toBeInstanceOf(Date);
  });
});

describe('active social profile uniqueness', () => {
  it('rejects a new identity using the normalized profile of an active account', async () => {
    const f = fixture(); f.seed({ id: 'original' });
    await expect(f.connect(' u/ALICE ')).rejects.toThrow('ACCOUNT_PROFILE_CONFLICT');
    expect(f.db.rows('integration')).toHaveLength(1);
    expect(f.db.rows('integration')[0].internalId).toBe('old');
  });

  it('keeps exact-identity reconnects and their settings on the same record', async () => {
    const f = fixture(); f.seed({ id: 'original' });
    expect((await f.connect('alice', 'old')).id).toBe('original');
    expect(f.db.rows('integration')).toHaveLength(1);
  });

  it('persists rotated credentials for an existing identity despite a pre-cleanup duplicate', async () => {
    const f = fixture();
    f.seed({ id: 'original', token: 'old-token' });
    f.seed({ id: 'preexisting-duplicate', internalId: 'different-id' });
    const result = await f.connect('alice', 'old');
    expect(result.id).toBe('original');
    expect(f.db.rows('integration').find(row => row.id === 'original').token).toBe('secret');
    expect(f.db.rows('integration').find(row => row.id === 'preexisting-duplicate').internalId).toBe('different-id');
  });

  it('allows an unchanged normalized profile in updates while historical duplicates await cleanup', async () => {
    const f = fixture();
    f.seed({ id: 'original' });
    f.seed({ id: 'preexisting-duplicate', internalId: 'different-id' });
    await expect(f.repository.updateIntegration('original', { profile: 'alice', token: 'rotated' }))
      .resolves.toMatchObject({ id: 'original', token: 'rotated' });
    await expect(f.repository.recordExtensionSession([
      { id: 'original', metadata: null },
    ], 'original', 'alice', new Date(), { profile: 'alice' })).resolves.toBeUndefined();
  });

  it('reserves the profile of disabled accounts until they are deleted', async () => {
    const f = fixture(); f.seed({ id: 'disabled', disabled: true });
    await expect(f.connect('alice')).rejects.toThrow('ACCOUNT_PROFILE_CONFLICT');
  });

  it('does not reserve profiles from deleted, other-organization or other-provider accounts', async () => {
    const f = fixture();
    f.seed({ id: 'deleted', deletedAt: new Date() });
    f.seed({ id: 'other-org', organizationId: 'another' });
    f.seed({ id: 'other-provider', providerIdentifier: 'linkedin-page' });
    f.seed({ id: 'article', type: 'article' });
    expect((await f.connect('alice')).internalId).toBe('new');
  });

  it('checks the retained profile when reconnect restores a deleted account without a username', async () => {
    const f = fixture();
    f.seed({ id: 'deleted', internalId: 'restored', deletedAt: new Date() });
    f.seed({ id: 'active' });
    await expect(f.connect(undefined, 'restored')).rejects.toThrow('ACCOUNT_PROFILE_CONFLICT');
    expect(f.db.rows('integration').find(row => row.id === 'deleted').deletedAt).not.toBeNull();
  });

  it('allows blank social profiles and article profiles', async () => {
    const f = fixture(); f.seed({ id: 'active' });
    await expect(f.connect(' @ ')).resolves.toBeDefined();
    await expect(f.connect('alice', 'article-new', 'article')).resolves.toBeDefined();
  });

  it('rejects colliding profile edits without changing either account', async () => {
    const f = fixture(); f.seed({ id: 'active' });
    f.seed({ id: 'edited', internalId: 'other', profile: 'bob' });
    await expect(f.repository.updateIntegration('edited', { profile: 'ALICE' }))
      .rejects.toThrow('ACCOUNT_PROFILE_CONFLICT');
    expect(f.db.rows('integration').find(row => row.id === 'edited').profile).toBe('bob');
  });

  it.each([
    [{ deletedAt: null }, { deletedAt: new Date() }],
    [{ organizationId: 'org' }, { organizationId: 'other' }],
    [{ providerIdentifier: 'devto' }, { providerIdentifier: 'other' }],
    [{ type: 'social' }, { type: 'article' }],
  ])('checks retained profiles when eligibility changes: %j', async (params, original) => {
    const f = fixture(); f.seed({ id: 'active' });
    f.seed({ id: 'edited', internalId: 'other', ...original });
    await expect(f.repository.updateIntegration('edited', params as any))
      .rejects.toThrow('ACCOUNT_PROFILE_CONFLICT');
  });

  it('permits deleting a duplicate and unrelated updates needed for cleanup', async () => {
    const f = fixture(); f.seed({ id: 'active' }); f.seed({ id: 'edited', internalId: 'other' });
    await expect(f.repository.updateIntegration('edited', { deletedAt: new Date() })).resolves.toBeDefined();
    await expect(f.repository.updateIntegration('active', { name: 'Renamed' })).resolves.toBeDefined();
  });

  it('rejects a session report that would rename a matched account to an occupied profile atomically', async () => {
    const f = fixture(); f.seed({ id: 'active' });
    f.seed({ id: 'matched', internalId: 'other', profile: 'bob', activeSessionClient: 'API' });
    await expect(f.repository.recordExtensionSession([
      { id: 'active', metadata: null }, { id: 'matched', metadata: null },
    ], 'matched', 'Alice', new Date(), { profile: '@Alice' }))
      .rejects.toThrow('ACCOUNT_PROFILE_CONFLICT');
    expect(f.db.rows('integration').find(row => row.id === 'matched').profile).toBe('bob');
    expect(f.db.rows('integration')[0].extensionSessionCheckedAt).toBeUndefined();
  });

  it('serializes concurrent profile claims and rejects the later identity', async () => {
    const f = fixture();
    const transaction = vi.spyOn(f.db, '$transaction');
    const results = await Promise.allSettled([f.connect('Alice', 'one'), f.connect('@alice', 'two')]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(f.db.rows('integration')).toHaveLength(1);
    expect(transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: 'Serializable' });
  });
});

describe('TikTok OAuth and browser identity', () => {
  const actor = '7123456789012345678';
  const grant = 'tiktok_app_open_id';
  function tiktokFixture() {
    const { db, repository, seed } = fixture();
    const identify = (extensionRecovery?: { integrationId: string; verifiedByUserId: string; probeId: string }) =>
      new SocialAccountIdentityService(db).resolve('org', 'tiktok', 'tiktok.user_id', actor, {
        source: 'EXTENSION', maxChannels: null, canCreate: true, handle: 'alice', extensionRecovery,
      });
    const connect = (existing?: string, openId = grant) => repository.createOrUpdateIntegration(
      undefined, false, 'org', 'Alice', undefined, 'social', openId, 'tiktok', 'oauth-token', 'rotated',
      3600, 'Alice', false, existing ? openId : undefined, undefined, undefined, 'legacy', undefined, existing,
    );
    return { db, repository, seed, identify, connect };
  }
  const liveSession = (f: ReturnType<typeof tiktokFixture>, integrationId: string, overrides = {}) =>
    f.db.seed('extensionNodeSession', {
      organizationId: 'org', integrationId, platform: 'tiktok', verificationStatus: 'VERIFIED',
      identityObservedAt: new Date(), verificationExpiresAt: new Date(Date.now() + 60_000),
      evidenceKind: 'LIVE_PAGE_ACTOR', extensionNode: { status: 'ACTIVE' },
      accountIdentity: { id: actor, namespace: 'tiktok.user_id', handle: 'alice' }, ...overrides,
    });

  it.each([null, 'id'])('keeps the full OAuth grant on browser recovery from legacy root %s', async rootInternalId => {
    const f = tiktokFixture();
    f.seed({ id: 'tiktok', providerIdentifier: 'tiktok', internalId: grant, rootInternalId, token: 'prior-token', inBetweenSteps: false });
    await expect(f.identify()).resolves.toMatchObject({ recovery: { integrationId: 'tiktok' } });
    await expect(f.identify({ integrationId: 'tiktok', verifiedByUserId: 'owner', probeId: 'probe' }))
      .resolves.toMatchObject({ account: { internalId: actor, rootInternalId: grant, token: 'prior-token' } });
    await expect(f.repository.findOAuthRefreshTarget('org', 'tiktok', grant)).resolves.toMatchObject({ id: 'tiktok' });
    await expect(f.connect('tiktok')).resolves.toMatchObject({
      id: 'tiktok', identityNamespace: 'tiktok.user_id', internalId: actor, rootInternalId: grant, token: 'oauth-token',
    });
    await expect(f.connect('tiktok', 'different-open-id')).rejects.toThrow('INVALID_REFRESH_TARGET');
  });

  it('rotates a browser-linked OAuth credential in place using the numeric identity from the refresh job', async () => {
    const f = tiktokFixture();
    const { account } = await f.identify();
    liveSession(f, account!.id);
    await f.connect();
    const rotate = () => f.repository.createOrUpdateIntegration(
      undefined, false, 'org', 'Alice', undefined, 'social', actor, 'tiktok', 'oauth-rotated', 'rotated',
      3600, 'Alice', false, undefined, undefined, undefined, 'tiktok.user_id',
    );
    await expect(rotate()).resolves.toMatchObject({ id: account!.id, rootInternalId: grant, token: 'oauth-rotated' });
    expect(f.db.rows('integration')).toHaveLength(1);
    await f.repository.updateIntegration(account!.id, { deletedAt: new Date() });
    await expect(rotate()).rejects.toThrow('INVALID_REFRESH_TARGET');
  });

  it('stores the complete grant on a new OAuth-only record', async () => {
    const f = tiktokFixture();
    await expect(f.connect()).resolves.toMatchObject({ internalId: grant, rootInternalId: grant, token: 'oauth-token' });
  });

  it('adds OAuth to a browser-first account with the same verified live actor and retains original sends', async () => {
    const f = tiktokFixture();
    const { account } = await f.identify();
    await expect(f.repository.findOAuthRefreshTarget('org', 'tiktok', account!.id)).resolves.toBeNull();
    liveSession(f, account!.id);
    f.db.seed('sendIntent', { organizationId: 'org', integrationId: account!.id });
    await expect(f.connect()).resolves.toMatchObject({
      id: account!.id, identityNamespace: 'tiktok.user_id', internalId: actor, rootInternalId: grant, token: 'oauth-token',
    });
    expect(f.db.rows('integration')).toHaveLength(1);
    await expect(f.connect(account!.id)).resolves.toMatchObject({ id: account!.id, token: 'oauth-token' });
    await expect(f.connect(undefined, 'different-open-id')).rejects.toThrow('ACCOUNT_PROFILE_CONFLICT');
    expect(f.db.rows('sendIntent')).toMatchObject([{ integrationId: account!.id }]);
  });

  it.each([
    { identityObservedAt: new Date(0) },
    { verificationExpiresAt: new Date(0) },
    { accountIdentity: { id: '7463456789012345678', namespace: 'tiktok.user_id', handle: 'alice' } },
    { accountIdentity: { id: actor, namespace: 'tiktok.user_id', handle: 'somebody_else' } },
    { extensionNode: { status: 'REVOKED' } },
  ])('rejects a handle match without fresh evidence of the same browser account (%j)', async overrides => {
    const f = tiktokFixture();
    const { account } = await f.identify();
    liveSession(f, account!.id, overrides);
    await expect(f.connect()).rejects.toThrow('ACCOUNT_PROFILE_CONFLICT');
    expect(f.db.rows('integration')).toMatchObject([{ id: account!.id, token: '' }]);
  });
});
