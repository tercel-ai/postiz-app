import { describe, it, expect, vi } from 'vitest';
import { UsersService } from '../users.service';
import { AiseeClient } from '../../ai-pricing/aisee.client';

function build(opts: {
  enabled?: boolean;
  pkg?: unknown;
  applied?: unknown;
}) {
  const aiseeClient = {
    enabled: opts.enabled ?? true,
    getUserCreditPackage: vi.fn(async () => opts.pkg ?? null),
  } as any;
  const postPlanLimits = {
    applyOverrides: vi.fn(async (pkg: unknown) => opts.applied ?? pkg),
  } as any;
  const service = new UsersService(
    {} as any,
    {} as any,
    aiseeClient,
    postPlanLimits
  );
  return { service, aiseeClient, postPlanLimits };
}

const ACTIVE_PKG = {
  postSendLimit: 100,
  postChannelLimit: 10,
  interval: 'month',
  periodStart: '2026-06-01T00:00:00.000Z',
  periodEnd: '2999-01-01T00:00:00.000Z',
  name: 'Pro Plan (Monthly)',
  status: 'active',
};

describe('UsersService.getUserLimits', () => {
  it('returns null when billing is disabled (no overrides applied)', async () => {
    const { service, postPlanLimits } = build({ enabled: false });
    expect(await service.getUserLimits('u1')).toBeNull();
    expect(postPlanLimits.applyOverrides).not.toHaveBeenCalled();
  });

  it.each(['network', 'http', 'invalid JSON', 'unexpected object', 'missing status', 'missing period', 'bad cap', 'no subscription', 'active subscription'])(
    'distinguishes an unavailable channel entitlement from a successful package lookup (%s)', async scenario => {
      vi.stubEnv('AISEE_ORCHESTRATOR_URL', 'https://core.test');
      vi.stubEnv('JWT_SECRET', 'test-secret');
      const fetch = vi.fn(async () => {
        if (scenario === 'network') throw new TypeError('fetch failed');
        if (scenario === 'http') return new Response('{}', { status: 503 });
        if (scenario === 'invalid JSON') return new Response('invalid JSON');
        if (scenario === 'unexpected object') return Response.json({ success: false });
        if (scenario === 'missing status') return Response.json({ credit_package: {} });
        if (scenario === 'missing period') return Response.json({ status: 'active', credit_package: {} });
        if (scenario === 'bad cap') return Response.json({ status: 'active', period_end: ACTIVE_PKG.periodEnd,
          credit_package: { post_channel_limit: true } });
        if (scenario === 'active subscription') return Response.json({
          name: ACTIVE_PKG.name, status: ACTIVE_PKG.status, period_start: ACTIVE_PKG.periodStart,
          period_end: ACTIVE_PKG.periodEnd,
          credit_package: { post_send_limit: 100, post_channel_limit: 7, interval: 'month' },
        });
        return Response.json({});
      });
      vi.stubGlobal('fetch', fetch);
      const plans = { applyOverrides: vi.fn(async pkg => scenario === 'bad cap' ? pkg : { ...pkg, postChannelLimit: null }) };
      const service = new UsersService({} as any, {} as any, new AiseeClient(), plans as any);
      try {
        const limits = service.getUserLimits('u1', { failOnUnavailable: true });
        if (scenario === 'no subscription')
          await expect(limits).resolves.toMatchObject({ postChannelLimit: 0, blockedReason: 'no_package' });
        else if (scenario === 'active subscription')
          await expect(limits).resolves.toMatchObject({ postChannelLimit: null });
        else
          await expect(limits).rejects.toMatchObject({ message: 'ACCOUNT_CHANNEL_ENTITLEMENT_UNAVAILABLE', status: 503 });
        expect(fetch).toHaveBeenCalledTimes(1);
      } finally {
        vi.unstubAllEnvs();
        vi.unstubAllGlobals();
      }
    }
  );

  it.each(['headers', 'body'])('bounds a strict package lookup stalled before %s', async stage => {
    vi.stubEnv('AISEE_ORCHESTRATOR_URL', 'https://core.test');
    vi.stubEnv('JWT_SECRET', 'test-secret');
    const controller = new AbortController();
    const deadline = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
    const response = vi.fn(async (_url: string, { signal }: RequestInit) => {
      function stall() {
        return new Promise<never>((_resolve, reject) => {
          signal!.addEventListener('abort', () => reject(signal!.reason), { once: true });
        });
      }
      return stage === 'headers' ? stall() : { ok: true, status: 200, json: stall };
    });
    vi.stubGlobal('fetch', response);
    try {
      const result = new AiseeClient().getUserCreditPackage('u1', { failOnUnavailable: true });
      const rejected = expect(result).rejects.toThrow('ACCOUNT_CHANNEL_ENTITLEMENT_UNAVAILABLE');
      await Promise.resolve();
      controller.abort();
      await rejected;
      expect(deadline).toHaveBeenCalledWith(4_000);
      expect(response.mock.calls[0][1].signal).toBe(controller.signal);
    } finally {
      deadline.mockRestore();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });

  it('returns the marked sentinel when there is no package — never overridable', async () => {
    const { service, postPlanLimits } = build({ pkg: null });
    expect(await service.getUserLimits('u1')).toEqual({
      postChannelLimit: 0,
      postSendLimit: 0,
      noActiveSubscription: true,
      blockedReason: 'no_package',
    });
    expect(postPlanLimits.applyOverrides).not.toHaveBeenCalled();
  });

  it('returns the marked sentinel when the package is stale beyond grace — never overridable', async () => {
    const { service, postPlanLimits } = build({
      pkg: { ...ACTIVE_PKG, periodEnd: '2020-01-01T00:00:00.000Z' },
    });
    expect(await service.getUserLimits('u1')).toEqual({
      postChannelLimit: 0,
      postSendLimit: 0,
      noActiveSubscription: true,
      blockedReason: 'stale_period',
      status: 'active',
    });
    expect(postPlanLimits.applyOverrides).not.toHaveBeenCalled();
  });

  // aisee-core (UserCreditPackageStatus.is_valid_subscription) — not a periodEnd
  // comparison here — decides whether a subscription may spend credits. These
  // two blocks pin this side to that definition in both directions.
  describe('honours the status aisee-core sends', () => {
    const hoursAgo = (h: number) =>
      new Date(Date.now() - h * 60 * 60 * 1000).toISOString();

    // The regression: renewal is confirmed by a Stripe webhook that lands AFTER
    // periodEnd, so every paying user passes through a window where the period
    // is past but the subscription is perfectly valid. The old periodEnd test
    // reported those users as having no subscription — a silent downgrade that
    // also hard-blocked posting.
    for (const status of ['active', 'trialing', 'past_due', 'cancelling']) {
      it(`serves a ${status} package whose period just ended (renewal in flight)`, async () => {
        const pkg = { ...ACTIVE_PKG, status, periodEnd: hoursAgo(6) };
        const { service, postPlanLimits } = build({ pkg, applied: pkg });
        const limits = await service.getUserLimits('u1');
        expect(postPlanLimits.applyOverrides).toHaveBeenCalledWith(pkg);
        expect(limits && 'noActiveSubscription' in limits).toBe(false);
      });
    }

    // Status is authoritative in the other direction too: a package inside its
    // period is still blocked once aisee-core marks it invalid (an immediate
    // cancellation, a refund, an abandoned checkout).
    for (const status of [
      'cancelled',
      'expired',
      'abandoned',
      'incomplete',
      'incomplete_expired',
      'pending',
    ]) {
      it(`blocks a ${status} package even while its period is still open`, async () => {
        const { service, postPlanLimits } = build({
          pkg: { ...ACTIVE_PKG, status },
        });
        expect(await service.getUserLimits('u1')).toEqual({
          postChannelLimit: 0,
          postSendLimit: 0,
          noActiveSubscription: true,
          blockedReason: 'invalid_status',
          status,
        });
        expect(postPlanLimits.applyOverrides).not.toHaveBeenCalled();
      });
    }

    it('matches the status case-insensitively', async () => {
      const pkg = { ...ACTIVE_PKG, status: 'ACTIVE' };
      const { service, postPlanLimits } = build({ pkg, applied: pkg });
      const limits = await service.getUserLimits('u1');
      expect(limits && 'noActiveSubscription' in limits).toBe(false);
      expect(postPlanLimits.applyOverrides).toHaveBeenCalled();
    });
  });

  describe('renewal grace window', () => {
    const daysAgo = (d: number) =>
      new Date(Date.now() - d * 24 * 60 * 60 * 1000).toISOString();

    it('still serves a valid package one day past its period', async () => {
      const pkg = { ...ACTIVE_PKG, periodEnd: daysAgo(1) };
      const { service } = build({ pkg, applied: pkg });
      const limits = await service.getUserLimits('u1');
      expect(limits && 'noActiveSubscription' in limits).toBe(false);
    });

    // Past the window a still-"active" record means aisee-core neither renewed
    // nor expired it — a missed renewal webhook. Serving a paid plan off that
    // forever would turn one lost webhook into a permanent free upgrade.
    it('blocks a valid-status package well past the window', async () => {
      const { service, postPlanLimits } = build({
        pkg: { ...ACTIVE_PKG, periodEnd: daysAgo(30) },
      });
      expect(await service.getUserLimits('u1')).toEqual({
        postChannelLimit: 0,
        postSendLimit: 0,
        noActiveSubscription: true,
        blockedReason: 'stale_period',
        status: 'active',
      });
      expect(postPlanLimits.applyOverrides).not.toHaveBeenCalled();
    });

    it('blocks when periodEnd is missing or unparseable', async () => {
      for (const periodEnd of [undefined, '', 'not-a-date']) {
        const { service } = build({ pkg: { ...ACTIVE_PKG, periodEnd } });
        expect(await service.getUserLimits('u1')).toEqual({
          postChannelLimit: 0,
          postSendLimit: 0,
          noActiveSubscription: true,
          blockedReason: 'stale_period',
          status: 'active',
        });
      }
    });
  });

  // Regression guard. A field only SOME block branches carry cannot be read
  // after `'noActiveSubscription' in limits` narrowing, and reaches HTTP clients
  // as something nobody can rely on — which is exactly what an earlier `status`
  // field did here. Every block branch must answer why it blocked.
  describe('every block branch reports why', () => {
    const cases: Array<[string, Parameters<typeof build>[0], string]> = [
      ['no package', { pkg: null }, 'no_package'],
      [
        'invalid status',
        { pkg: { ...ACTIVE_PKG, status: 'cancelled' } },
        'invalid_status',
      ],
      [
        'stale period',
        { pkg: { ...ACTIVE_PKG, periodEnd: '2020-01-01T00:00:00.000Z' } },
        'stale_period',
      ],
    ];

    for (const [name, opts, expected] of cases) {
      it(`${name} → ${expected}`, async () => {
        const { service } = build(opts);
        const limits = await service.getUserLimits('u1');

        expect(limits).toBeTruthy();
        expect('noActiveSubscription' in limits!).toBe(true);
        expect((limits as any).blockedReason).toBe(expected);
      });
    }

    it('names the aisee status whenever a package was returned', async () => {
      const { service } = build({ pkg: { ...ACTIVE_PKG, status: 'past_due_forever' } });
      expect((await service.getUserLimits('u1')) as any).toMatchObject({
        blockedReason: 'invalid_status',
        status: 'past_due_forever',
      });
    });

    it('omits status only when there was no package to read it from', async () => {
      const { service } = build({ pkg: null });
      expect((await service.getUserLimits('u1')) as any).not.toHaveProperty('status');
    });
  });

  it('applies post_plan_limits overrides to an active package', async () => {
    const { service, postPlanLimits } = build({
      pkg: ACTIVE_PKG,
      applied: { ...ACTIVE_PKG, postSendLimit: 0 },
    });
    const limits = await service.getUserLimits('u1');
    expect(postPlanLimits.applyOverrides).toHaveBeenCalledWith(ACTIVE_PKG);
    expect(limits).toMatchObject({ postSendLimit: 0, postChannelLimit: 10 });
    expect(limits && 'noActiveSubscription' in limits).toBe(false);
  });
});
