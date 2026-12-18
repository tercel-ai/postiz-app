import 'reflect-metadata';
import type { Organization, User } from '@prisma/client';
import type { Request } from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ioRedis } from '@gitroom/nestjs-libraries/redis/redis.service';
import { oauthCallbackOrigin } from '@gitroom/nestjs-libraries/integrations/social/oauth-callback-context';
import { IntegrationsController } from '../integrations.controller';
import { IntegrationService } from '@gitroom/nestjs-libraries/database/prisma/integrations/integration.service';

vi.mock('@gitroom/nestjs-libraries/redis/redis.service', () => ({
  ioRedis: { get: vi.fn(), set: vi.fn(), del: vi.fn() },
}));

const org = { id: 'org', users: [{ role: 'ADMIN' }] } as unknown as Organization;
const user = { id: 'user' } as User;
const body = { state: 'oauth-state', timezone: '0', code: 'oauth-code' };
const account = {
  id: 'account',
  organizationId: org.id,
  providerIdentifier: 'x',
  internalId: '123',
  identityNamespace: 'legacy',
  deletedAt: null as Date | null,
};
const request = (origin?: string) => ({ headers: { origin } } as Request);
let redis: Map<string, string>;

beforeEach(() => {
  redis = new Map();
  vi.mocked(ioRedis.get).mockImplementation(async (key) => redis.get(String(key)) ?? null);
  vi.mocked(ioRedis.set).mockImplementation((async (key: string, value: string) => {
    redis.set(key, value);
    return 'OK';
  }) as typeof ioRedis.set);
  vi.mocked(ioRedis.del).mockImplementation(async (key) => Number(redis.delete(String(key))));
  vi.stubEnv('FRONTEND_URL', 'https://app.example.test');
  vi.stubEnv('STRIPE_PUBLISHABLE_KEY', '');
});
afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});

function fixture(controlled = false) {
  const provider = {
    generateAuthUrl: vi.fn(async (_external?: unknown) => ({
      state: body.state, url: oauthCallbackOrigin(), codeVerifier: 'verifier',
    })),
    authenticate: vi.fn(async () => ({
      accessToken: 'access', refreshToken: 'refresh', id: '123',
      name: 'name', username: 'handle', expiresIn: 3600,
    })),
  };
  const integrations = {
    getIntegrationById: vi.fn(async (_org: string, id: string) => id === account.id ? account : null),
    findOAuthRefreshTarget: vi.fn(async (_org: string, providerId: string, id: string) =>
      providerId === 'x' && [account.id, account.internalId].includes(id) ? account : null),
    createOrUpdateIntegration: vi.fn(async (..._args: unknown[]) => ({ id: account.id })),
    reportExtensionSession: vi.fn(async () => ({ ok: true })),
    saveProviderPage: vi.fn(),
  };
  const nodes = { report: vi.fn(async () => ({ results: [] })) };
  const permissions = { check: vi.fn(async () => ({ can: () => true })), channelCreationLimit: vi.fn(async () => 5) };
  const modes = { isControlled: async () => controlled,
    get: async () => ({ systemEnabled: true, controlledDrain: { remainingCount: 1 } }) };
  const settings = { get: vi.fn(async (): Promise<string[]> => []) };
  const controller = new IntegrationsController(
    {
      getAllowedSocialsIntegrations: () => ['x', 'mastodon-custom', 'tiktok'],
      getSocialIntegration: () => provider,
    } as never,
    integrations as never,
    {} as never,
    { startRefreshWorkflow: vi.fn(async () => undefined) } as never,
    { syncAccountMetricsById: vi.fn(async () => undefined) } as never,
    { syncIntegration: vi.fn(async () => undefined) } as never,
    permissions as never,
    nodes as never,
    modes as never,
    settings as never
  );
  const start = (refresh?: string) =>
    controller.getIntegrationUrl(request(), org, 'x', refresh!, undefined!, undefined!, user);
  const connect = (refresh?: string, organization = org) =>
    controller.connectSocialMedia(organization, 'x', { ...body, refresh }, user);
  return { controller, provider, integrations, nodes, settings, permissions, start, connect };
}

describe('provider catalog at connection boundaries', () => {
  it.each([true, false])('uses the same fail-closed lookup for node reporting (Controlled=%s)', async controlled => {
    const f = fixture(controlled);
    f.settings.get.mockResolvedValue(['tiktok']);
    f.permissions.channelCreationLimit.mockRejectedValueOnce(new Error('Unavailable'));
    const report = { reportSequence: 1, platforms: [{ platform: 'tiktok', loggedIn: true }] } as any;
    await f.controller.reportExtensionSession(org, user, report, 'node', 'token', 'ACCOUNT_BOUND_V1');
    expect(f.permissions.channelCreationLimit).toHaveBeenCalledWith(org.id, user.id, { failOnUnavailable: true });
    expect(f.nodes.report).toHaveBeenCalledWith(org.id, user.id, 'node', 'token', report, {
      canCreateChannels: false, maxChannels: undefined, creationEntitlementUnavailable: true, allowedProviderIds: ['tiktok'],
    });
    expect(f.permissions.check).not.toHaveBeenCalled();
  });
  it('rejects new OAuth starts and does not grant a refresh exception for an unverified target', async () => {
    const f = fixture();
    await expect(f.start()).rejects.toMatchObject({ status: 403 });
    await expect(f.start('not-linked')).rejects.toMatchObject({ status: 400 });
    expect(f.provider.generateAuthUrl).not.toHaveBeenCalled();
  });

  it('does not substitute a callback form value for verified refresh state', async () => {
    const f = fixture();
    redis.set(`login:${body.state}`, 'verifier');
    await expect(f.connect(account.id)).rejects.toMatchObject({ status: 403 });
    expect(f.provider.authenticate).not.toHaveBeenCalled();
  });

  it('permits a same-organization refresh on a closed platform and passes an update-only target', async () => {
    const f = fixture();
    const timer = vi.spyOn(global, 'setTimeout').mockImplementationOnce(() => undefined as never);
    try {
      await f.start(account.internalId);
      await expect(f.connect()).resolves.toMatchObject({ id: account.id });
      expect(f.integrations.createOrUpdateIntegration.mock.calls[0].at(-1)).toBe(account.id);
    } finally {
      timer.mockRestore();
    }
  });

  it.each([['tiktok-app-open-id', true], ['a-different-open-id', false]])(
    'verifies a reconnected TikTok OAuth grant independently of its numeric browser actor (%s)',
    async (id, accepted) => {
      const f = fixture();
      const tiktok = {
        ...account, providerIdentifier: 'tiktok', identityNamespace: 'tiktok.user_id',
        internalId: '7123456789012345678', rootInternalId: 'tiktok-app-open-id', token: 'prior-token',
      };
      f.integrations.findOAuthRefreshTarget.mockResolvedValue(tiktok);
      f.integrations.getIntegrationById.mockResolvedValue(tiktok);
      f.provider.authenticate.mockResolvedValue({
        accessToken: 'access', refreshToken: 'refresh', id, name: 'name', username: 'handle', expiresIn: 3600,
      });
      await f.controller.getIntegrationUrl(request(), org, 'tiktok', tiktok.id, undefined!, undefined!, user);
      const timer = vi.spyOn(global, 'setTimeout').mockImplementationOnce(() => undefined as never);
      try {
        const connect = f.controller.connectSocialMedia(org, 'tiktok', body, user);
        if (accepted) {
          await expect(connect).resolves.toMatchObject({ id: tiktok.id });
          expect(f.integrations.createOrUpdateIntegration.mock.calls[0][6]).toBe(tiktok.rootInternalId);
          expect(f.integrations.createOrUpdateIntegration.mock.calls[0].at(-1)).toBe(tiktok.id);
        } else {
          await expect(connect).rejects.toThrow('Please refresh the channel that needs to be refreshed');
          expect(f.integrations.createOrUpdateIntegration).not.toHaveBeenCalled();
        }
      } finally {
        timer.mockRestore();
      }
    }
  );

  it('rejects a pending OAuth refresh targeting a TikTok browser account that has no grant', async () => {
    const f = fixture();
    const tiktok = {
      ...account, providerIdentifier: 'tiktok', identityNamespace: 'tiktok.user_id',
      internalId: '7123456789012345678', rootInternalId: '7123456789012345678', token: '',
    };
    f.integrations.getIntegrationById.mockResolvedValue(tiktok);
    redis.set(`login:${body.state}`, 'verifier');
    redis.set(`refresh:${body.state}`, JSON.stringify({
      org: org.id, provider: 'tiktok', id: tiktok.id, internalId: tiktok.internalId,
    }));
    await expect(f.controller.connectSocialMedia(org, 'tiktok', body, user)).rejects.toMatchObject({ status: 400 });
    expect(f.provider.authenticate).not.toHaveBeenCalled();
  });

  it('consumes an OAuth login state only once across simultaneous callbacks', async () => {
    const f = fixture();
    const timer = vi.spyOn(global, 'setTimeout').mockImplementationOnce(() => undefined as never);
    try {
      await f.start(account.id);
      const results = await Promise.allSettled([f.connect(), f.connect()]);
      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
      expect(f.provider.authenticate).toHaveBeenCalledTimes(1);
    } finally {
      timer.mockRestore();
    }
  });

  it.each([false, true])('rejects deleted pending page selection before provider access (controlled=%s)', async (controlled) => {
    const f = fixture(controlled);
    const getIntegrationById = vi.fn(async () => ({ ...account, inBetweenSteps: true, deletedAt: new Date() }));
    const getSocialIntegration = vi.fn();
    const service = new IntegrationService({ getIntegrationById } as never, { getSocialIntegration } as never,
      {} as never, {} as never, {} as never, {} as never);
    f.integrations.getIntegrationById.mockImplementation(getIntegrationById);
    f.integrations.saveProviderPage.mockImplementation(service.saveProviderPage.bind(service));

    await expect(f.controller.saveProviderPage(account.id, { id: 'page' }, org)).rejects.toMatchObject({ status: 404 });
    expect(getSocialIntegration).not.toHaveBeenCalled();
  });

  it('rejects a refresh callback in a different organization', async () => {
    const f = fixture();
    await f.start(account.id);
    await expect(f.connect(undefined, { ...org, id: 'other' })).rejects.toMatchObject({ status: 400 });
    expect(f.provider.authenticate).not.toHaveBeenCalled();
  });

  it.each([false, true])('passes the current catalog to session reporting (controlled=%s)', async (controlled) => {
    const f = fixture(controlled);
    const report = { platforms: [], ...(controlled ? { reportSequence: 1 } : {}) } as never;
    await f.controller.reportExtensionSession(org, user, report);
    expect(controlled ? f.nodes.report : f.integrations.reportExtensionSession).toHaveBeenCalled();
    const opts = controlled ? f.nodes.report.mock.lastCall : f.integrations.reportExtensionSession.mock.lastCall;
    expect((opts as unknown[] | undefined)?.at(-1)).toMatchObject({ canCreateChannels: true, allowedProviderIds: [] });
  });

  it('isolates external registration and authorization URL generation by request origin', async () => {
    const f = fixture();
    f.settings.get.mockResolvedValue(['mastodon-custom']);
    const seen: string[] = [];
    let releaseFirst!: () => void;
    let firstEntered!: () => void;
    const first = new Promise<void>((resolve) => { firstEntered = resolve; });
    const blocked = new Promise<void>((resolve) => { releaseFirst = resolve; });
    Object.assign(f.provider, {
      externalUrl: async (instance: string) => {
        if (instance === 'first') {
          firstEntered();
          await blocked;
        }
        seen.push(oauthCallbackOrigin());
        return {};
      },
    });
    const call = (origin: string, instance: string) =>
      f.controller.getIntegrationUrl(request(origin), org, 'mastodon-custom', undefined!, instance, undefined!, user);

    const pending = call('http://localhost:3000', 'first');
    await first;
    expect(process.env.FRONTEND_URL).toBe('https://app.example.test');
    await expect(call('http://localhost:3001', 'second')).resolves.toEqual({ url: 'http://localhost:3001' });
    releaseFirst();
    await expect(pending).resolves.toEqual({ url: 'http://localhost:3000' });
    expect(seen).toEqual(['http://localhost:3001', 'http://localhost:3000']);
  });
});
