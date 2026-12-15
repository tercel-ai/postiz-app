import 'reflect-metadata';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AutomationService } from '../automation.service';
import {
  DEFAULT_CHANNEL_DAILY_LIMIT,
  DEFAULT_REPLY_WARMUP_TIERS,
  PLATFORM_REPLY_RISK_CEILING,
} from '../../engage/engage-reply-schedule';

const org = { id: 'org-1' } as any;

function makeService(over: {
  activePlanId?: string | null;
  config?: any;
  publishing?: any;
  lastPublishedAt?: Date | null;
  count?: any;
  pacing?: any;
  /** Per-platform daily safety ceilings, as the admin setting resolves them. */
  ceilings?: Record<string, number>;
  warmupTiers?: { days: number; factor: number }[];
  channelDailyLimits?: Record<string, number>;
  lastSentAtByPlatform?: Record<string, Date>;
  /** When this org FIRST replied per platform — the warm-up clock. */
  firstSentAtByPlatform?: Record<string, Date>;
  /** Replies already sent today per platform — the gap's remaining budget. */
  sentTodayByPlatform?: Record<string, number>;
} = {}) {
  const getActivePlanId = vi
    .fn()
    .mockResolvedValue({ id: over.activePlanId === undefined ? 'plan-1' : over.activePlanId });
  const getConfigCore = vi.fn().mockResolvedValue(over.config ?? null);
  const saveConfigRaw = vi.fn().mockResolvedValue({});
  const resolve = vi.fn().mockResolvedValue(
    over.publishing ?? {
      automationEnabled: true,
      publishingEnabled: false,
      publishingConfigured: false,
      enabledPlatforms: null,
      platformDecisions: {},
      windows: {},
    }
  );
  const getLastPublishedAt = vi.fn().mockResolvedValue(over.lastPublishedAt ?? null);
  // The two publish-window passes. Both are best-effort follow-ups to a save,
  // so the harness gives them benign defaults and the tests assert WHEN they run.
  const alignPlanDraftPublishDates = vi
    .fn()
    .mockResolvedValue({ aligned: 0, skipped: null });
  const rescheduleQueuedPlanPosts = vi
    .fn()
    .mockResolvedValue({ rescheduled: 0, skipped: [], inactive: null });
  const schedulePlanPosts = vi
    .fn()
    .mockResolvedValue({ scheduled: [], failed: [], total: 0, alreadyScheduled: 0 });
  const countOpportunities = vi.fn().mockResolvedValue(over.count ?? { total: 0 });
  const saveConfig = vi.fn().mockResolvedValue({});
  const upsertReplyAccountSettings = vi.fn().mockResolvedValue({});
  const getPacing = vi
    .fn()
    .mockResolvedValue(over.pacing ?? { minGapMinutes: 25 });
  // The account-safety ceilings the page must REPORT against (built-ins unless a
  // case is about an admin override).
  const getReplyDailyCeilings = vi
    .fn()
    .mockResolvedValue(over.ceilings ?? PLATFORM_REPLY_RISK_CEILING);
  const getReplyWarmupTiers = vi
    .fn()
    .mockResolvedValue(over.warmupTiers ?? DEFAULT_REPLY_WARMUP_TIERS);
  const getChannelDailyLimits = vi
    .fn()
    .mockResolvedValue(over.channelDailyLimits ?? DEFAULT_CHANNEL_DAILY_LIMIT);
  // The warm-up clock, org-wide per platform. Defaults to "we have been driving
  // every one of these accounts for a year", so cases that are not about warm-up
  // see undiscounted ceilings — derived from the platforms actually asked for,
  // so a new platform in a fixture never silently falls to day 0.
  // The day's progress per platform, so `nextCheckAt` can report the gap the
  // driver will actually wait. Empty by default = nothing sent yet today.
  const countTodaySentRepliesByPlatform = vi
    .fn()
    .mockResolvedValue(over.sentTodayByPlatform ?? {});
  const getFirstSentReplyAtByPlatform = vi
    .fn()
    .mockImplementation(async (_orgId: string, platforms: string[]) =>
      over.firstSentAtByPlatform ??
      Object.fromEntries(
        platforms.map((platform) => [platform, new Date('2025-01-01T00:00:00.000Z')])
      )
    );
  const getLastSentReplyAtByPlatform = vi
    .fn()
    .mockResolvedValue(over.lastSentAtByPlatform ?? {});
  // QUEUE -> DRAFT when a switch goes off. Returns a zero result by default so
  // the common case reads as "nothing to put back", not as a failure.
  const uncommitPlanPosts = vi
    .fn()
    .mockResolvedValue({ uncommitted: 0, groups: 0 });

  const service = new AutomationService(
    {
      getLastPublishedAt,
      schedulePlanPosts,
      alignPlanDraftPublishDates,
      rescheduleQueuedPlanPosts,
      uncommitPlanPosts,
    } as any,
    { getActivePlanId, getPlanRenewalStatus: vi.fn().mockResolvedValue({ canRenew: false, nextCheckAt: null, lastFailureCode: null }) } as any,
    { countOpportunities, saveConfig, upsertReplyAccountSettings } as any,
    {
      getConfigCore,
      saveConfig: saveConfigRaw,
      getLastSentReplyAtByPlatform,
      getFirstSentReplyAtByPlatform,
      countTodaySentRepliesByPlatform,
    } as any,
    { resolve } as any,
    {
      getPacing,
      getReplyDailyCeilings,
      getReplyWarmupTiers,
      getChannelDailyLimits,
    } as any
  );

  return {
    service,
    getActivePlanId,
    getConfigCore,
    saveConfigRaw,
    resolve,
    getLastPublishedAt,
    schedulePlanPosts,
    alignPlanDraftPublishDates,
    rescheduleQueuedPlanPosts,
    countOpportunities,
    saveConfig,
    upsertReplyAccountSettings,
    getPacing,
    getReplyDailyCeilings,
    getReplyWarmupTiers,
    getChannelDailyLimits,
    getLastSentReplyAtByPlatform,
    getFirstSentReplyAtByPlatform,
    countTodaySentRepliesByPlatform,
    uncommitPlanPosts,
  };
}

describe('AutomationService.getOverview', () => {
  beforeEach(() => vi.restoreAllMocks());

  it('shows separate publishing/reply defaults and a cleared binding revision without enabling execution', async () => {
    vi.stubEnv('ACCOUNT_BOUND_SENDING_ENABLED', 'true');
    try {
      const { service } = makeService();
      (service as any)._modes = { isControlled: vi.fn().mockResolvedValue(true) };
      (service as any)._bindings = { list: vi.fn().mockResolvedValue([
        { platform: 'x', action: 'POST', integrationId: 'post-account', revision: 4, accountDisabled: false },
        { platform: 'x', action: 'REPLY', integrationId: 'reply-account', revision: 7, accountDisabled: true },
        { platform: 'reddit', action: 'REPLY', integrationId: null, revision: 9, accountDisabled: true },
      ]) };
      (service as any)._extensionNodes = { accountViews: vi.fn().mockResolvedValue(new Map([['reply-account', { sendAvailability: 'AVAILABLE', terminals: [{ terminalId: 'online' }] }]])) };
      const result = await service.getOverview(org, 'project', 'user');
      expect(result.publishing.platforms.x).toMatchObject({ accountBinding: { integrationId: 'post-account', revision: 4 }, bindingRevision: 4 });
      expect(result.replies.platforms.x).toMatchObject({ accountBinding: { integrationId: 'reply-account', revision: 7 }, sendAvailability: 'ACCOUNT_DISABLED' });
      expect(result.replies.platforms.reddit).toMatchObject({ accountBinding: null, bindingRevision: 9 });
      expect(result.publishing.enabled).toBe(false);
      expect(result.replies.autoReplyEnabled).toBe(false);
    } finally { vi.unstubAllEnvs(); }
  });



  it('distinguishes "never configured" from "everything turned off"', async () => {
    const unconfigured = await makeService({
      publishing: {
        automationEnabled: true,
        publishingEnabled: false,
        publishingConfigured: false,
        enabledPlatforms: null,
        platformDecisions: {},
        windows: {},
      },
    }).service.getOverview(org, 'proj-1');
    // Never configured: no platform carries an `enabled` decision at all, which
    // is what tells this apart from "every platform deliberately off" below.
    expect(unconfigured.publishing.enabled).toBe(false);
    expect(unconfigured.publishing.platforms).toEqual({});

    const allOff = await makeService({
      publishing: {
        automationEnabled: true,
        publishingEnabled: false,
        publishingConfigured: true,
        enabledPlatforms: [],
        platformDecisions: { x: false, reddit: false },
        windows: {},
      },
    }).service.getOverview(org, 'proj-1');
    // Every platform explicitly off — the decisions are present and false.
    expect(allOff.publishing.enabled).toBe(false);
    expect(allOff.publishing.platforms).toEqual({
      x: { enabled: false },
      reddit: { enabled: false },
    });
  });

  it('reports EFFECTIVE windows, so an admin-imposed window is visible', async () => {
    const { service } = makeService({
      publishing: {
        automationEnabled: true,
        publishingEnabled: true,
        publishingConfigured: true,
        enabledPlatforms: ['x', 'reddit'],
        platformDecisions: { x: true, reddit: true },
        windows: {
          x: { windowStart: '09:00', windowEnd: '17:00', timezone: 'Asia/Shanghai' },
          reddit: { windowStart: '10:00', windowEnd: '20:00' },
        },
      },
    });

    const res = await service.getOverview(org, 'proj-1');

    // The zones disagree (one window carries none), so there is no unanimous
    // default to hoist and the one that has a zone states it itself.
    expect(res.publishing.timezone).toBeUndefined();
    expect(res.publishing.platforms).toEqual({
      x: { enabled: true, window: { start: '09:00', end: '17:00', timezone: 'Asia/Shanghai' } },
      reddit: { enabled: true, window: { start: '10:00', end: '20:00' } },
    });
  });

  it('keeps the publishing keys out of the reply policies it returns', async () => {
    const { service } = makeService({
      config: {
        enabled: true,
        metadata: {
          autoReplyEnabled: true,
          replyPolicies: {
            x: {
              autoReplyEnabled: true,
              length: 'short',
              publishingEnabled: true,
              publishingWindowStart: '09:00',
            },
          },
        },
      },
    });

    const res = await service.getOverview(org, 'proj-1');

    // Returning them under both halves would invite a client to write them back
    // through the reply endpoint, which is exactly the clobbering this split ends.
    // `nextCheckAt` is asserted separately below — it is a live timestamp, not
    // part of what this test is checking.
    expect(res.replies.platforms).toMatchObject({
      x: { autoReplyEnabled: true, length: 'short' },
    });
    expect(res.replies.platforms.x).not.toHaveProperty('publishingEnabled');
    expect(res.replies.platforms.x).not.toHaveProperty('publishingWindowStart');
    expect(res.replies).toMatchObject({ scanEnabled: true, autoReplyEnabled: true });
  });

  it('saves renewal independently of publishing, replies and the master', async () => {
    const { service, saveConfigRaw } = makeService();
    await service.savePlanRenewal(org, 'proj-1', true);
    expect(saveConfigRaw).toHaveBeenCalledWith('org-1', {
      metadata: { planRenewalEnabled: true },
    }, 'proj-1');
  });

  it('defaults replies to off for a project with no engage config row', async () => {
    const { service, getConfigCore } = makeService({ config: null });

    const res = await service.getOverview(org, 'proj-1');

    expect(res.replies).toMatchObject({
      scanEnabled: false,
      autoReplyEnabled: false,
      platforms: {},
    });
    expect(res.planRenewal.enabled).toBe(false);
    // The retired tri-state is gone from the payload entirely.
    expect(res.replies).not.toHaveProperty('autoReplyMode');
    // Read-only: loading the page must not create an EngageConfig row.
    expect(getConfigCore).toHaveBeenCalledWith('org-1', 'proj-1');
  });
});

// The three-level chain surfaced to the client. `enabled` on each feature is the
// feature's OWN switch; `active` is the AND with the master. Reporting them
// separately is what lets a UI show "publishing is on, Automation is off overall"
// instead of silently losing the setting the moment the master goes off.
describe('AutomationService.getOverview — switch chain', () => {
  beforeEach(() => vi.restoreAllMocks());

  const withSwitches = (over: Record<string, unknown>) => ({
    automationEnabled: true,
    publishingEnabled: true,
    publishingConfigured: true,
    enabledPlatforms: ['x'],
    platformDecisions: { x: true },
    windows: {},
    ...over,
  });

  it('reports the master switch at the top level', async () => {
    const off = await makeService({
      publishing: withSwitches({ automationEnabled: false }),
    }).service.getOverview(org, 'proj-1');
    expect(off.enabled).toBe(false);

    const on = await makeService({ publishing: withSwitches({}) }).service.getOverview(
      org,
      'proj-1'
    );
    expect(on.enabled).toBe(true);
  });

  it('keeps the publishing feature switch reported ON under a dead master', async () => {
    const res = await makeService({
      publishing: withSwitches({ automationEnabled: false, publishingEnabled: true }),
    }).service.getOverview(org, 'proj-1');

    expect(res.publishing.enabled).toBe(true);
    // `active` is no longer transmitted — the client computes
    // `overview.enabled && publishing.enabled`, so it cannot disagree with a
    // server-sent copy of itself.
    expect(res.publishing).not.toHaveProperty('active');
    expect(res.enabled).toBe(false);
    // The platform selection survives — a master switch suspends, it does not
    // reset.
    expect(res.publishing.platforms).toEqual({ x: { enabled: true } });
  });

  it('reports the three reply switches separately, so the client can AND them', async () => {
    // scan / reply / master are three different reasons for silence, and the
    // payload keeps them apart. `active` itself is still NOT transmitted — it is
    // the AND, which the client computes and so cannot disagree with a
    // server-sent copy of itself (same rule as publishing above).
    const cases: Array<[boolean, boolean, boolean, boolean]> = [
      [true, true, true, true],
      [true, true, false, false],
      [true, false, true, false],
      [false, true, true, false],
      [false, true, false, false],
    ];
    for (const [master, scan, reply, expected] of cases) {
      const res = await makeService({
        publishing: withSwitches({ automationEnabled: master }),
        config: { enabled: scan, metadata: { autoReplyEnabled: reply, replyPolicies: {} } },
      }).service.getOverview(org, 'proj-1');
      expect(res.replies).not.toHaveProperty('active');
      expect(res.replies).not.toHaveProperty('enabled');
      expect(res.replies.scanEnabled).toBe(scan);
      expect(res.replies.autoReplyEnabled).toBe(reply);
      expect(
        res.enabled && res.replies.scanEnabled && res.replies.autoReplyEnabled,
        `master=${master} scan=${scan} reply=${reply}`
      ).toBe(expected);
    }
  });

  it('reads a project still carrying the retired autoReplyMode', async () => {
    // No migration: an untouched row keeps its old key, and must not read as off.
    const res = await makeService({
      publishing: withSwitches({}),
      config: { enabled: true, metadata: { autoReplyMode: 'review', replyPolicies: {} } },
    }).service.getOverview(org, 'proj-1');

    expect(res.replies.autoReplyEnabled).toBe(true);
  });
});

describe('AutomationService.saveEnabled', () => {
  beforeEach(() => vi.restoreAllMocks());

  it('writes ONLY the master column, so no configuration is lost', async () => {
    const { service, saveConfigRaw, saveConfig } = makeService();

    const res = await service.saveEnabled(org, 'proj-1', false);

    expect(saveConfigRaw).toHaveBeenCalledWith(
      'org-1',
      { metadata: { automationEnabled: false } },
      'proj-1'
    );
    // Not through EngageService.saveConfig — that one starts the global Engage
    // workflows and kicks a scan whenever it sees `enabled`.
    expect(saveConfig).not.toHaveBeenCalled();
    // Turning the master OFF is a suspension — nothing is rescheduled, nothing
    // is committed, and the response says so rather than reporting an empty
    // move.
    expect(res).toEqual({
      saved: true,
      enabled: false,
      rescheduled: null,
      scheduled: null,
      // Suspension now includes putting automation's queued posts back to
      // DRAFT — see the dedicated cases below.
      uncommitted: { uncommitted: 0, groups: 0 },
    });
  });

  it('commits the drafts stranded during the suspension when the master goes back on', async () => {
    const { service, schedulePlanPosts, getActivePlanId } = makeService();

    const res = await service.saveEnabled(org, 'proj-1', true);

    // Platforms are left undefined so the PROJECT's own saved selection
    // decides — the master switch carries no platform list of its own, and
    // passing one here would silently narrow what a resume publishes.
    expect(getActivePlanId).toHaveBeenCalledWith('org-1', 'proj-1');
    expect(schedulePlanPosts).toHaveBeenCalledWith(
      'org-1',
      'plan-1',
      'proj-1',
      undefined,
      undefined
    );
    expect(res.scheduled).toEqual({
      scheduled: [],
      failed: [],
      total: 0,
      alreadyScheduled: 0,
    });
  });

  it('does not commit when the master was ALREADY on', async () => {
    const { service, schedulePlanPosts } = makeService({
      publishing: {
        automationEnabled: true,
        publishingEnabled: true,
        publishingConfigured: true,
        enabledPlatforms: ['x'],
        platformDecisions: { x: true },
        windows: {},
      },
    });

    await service.saveEnabled(org, 'proj-1', true);

    expect(schedulePlanPosts).not.toHaveBeenCalled();
  });

  it('realigns when publishing goes from not-running to running', async () => {
    const { service, alignPlanDraftPublishDates, rescheduleQueuedPlanPosts } =
      makeService();

    await service.saveEnabled(org, 'proj-1', true);

    expect(alignPlanDraftPublishDates).toHaveBeenCalledWith('org-1', 'proj-1');
    expect(rescheduleQueuedPlanPosts).toHaveBeenCalledWith('org-1', 'proj-1');
  });

  it('does not realign when publishing was ALREADY running', async () => {
    const { service, alignPlanDraftPublishDates, rescheduleQueuedPlanPosts } =
      makeService({
        publishing: {
          automationEnabled: true,
          publishingEnabled: true,
          publishingConfigured: true,
          enabledPlatforms: ['x'],
          platformDecisions: { x: true },
          windows: {},
        },
      });

    await service.saveEnabled(org, 'proj-1', true);

    // Nothing transitioned, so nothing may rewrite a schedule that was already
    // running — a no-op save must stay a no-op.
    expect(alignPlanDraftPublishDates).not.toHaveBeenCalled();
    expect(rescheduleQueuedPlanPosts).not.toHaveBeenCalled();
  });

  it('does not realign when the master is switched OFF', async () => {
    const { service, alignPlanDraftPublishDates, rescheduleQueuedPlanPosts } =
      makeService();

    await service.saveEnabled(org, 'proj-1', false);

    // A switch suspends, it does not reset — and it certainly does not reshuffle.
    expect(alignPlanDraftPublishDates).not.toHaveBeenCalled();
    expect(rescheduleQueuedPlanPosts).not.toHaveBeenCalled();
  });

  it('turns the master back on without restating anything else', async () => {
    const { service, saveConfigRaw } = makeService();

    await service.saveEnabled(org, 'proj-1', true);

    expect(saveConfigRaw).toHaveBeenCalledWith(
      'org-1',
      { metadata: { automationEnabled: true } },
      'proj-1'
    );
  });
});

describe('AutomationService.savePublishing', () => {
  beforeEach(() => vi.restoreAllMocks());

  it('writes an explicit true/false for every platform, so the stored set equals the request', async () => {
    const { service, saveConfigRaw } = makeService({
      config: { metadata: { replyPolicies: { reddit: { publishingEnabled: true, length: 'long' } } } },
    });

    await service.savePublishing(org, 'proj-1', { platforms: ['x'] });

    const [, data] = saveConfigRaw.mock.calls[0];
    const policies = data.metadata.replyPolicies as Record<string, any>;
    expect(policies.x.publishingEnabled).toBe(true);
    // Previously enabled and absent from the request → explicitly turned off,
    // never left in an undecided middle state.
    expect(policies.reddit.publishingEnabled).toBe(false);
    // The reply-side key it shared the object with survives untouched.
    expect(policies.reddit.length).toBe('long');
  });

  it('stores a per-platform window only for the platforms named', async () => {
    const { service, saveConfigRaw } = makeService();

    await service.savePublishing(org, 'proj-1', {
      platforms: ['x', 'reddit'],
      windows: { x: { start: '09:00', end: '17:00', timezone: 'Asia/Shanghai' } },
    });

    const policies = saveConfigRaw.mock.calls[0][1].metadata.replyPolicies as Record<string, any>;
    expect(policies.x).toMatchObject({
      publishingWindowStart: '09:00',
      publishingWindowEnd: '17:00',
      publishingTimezone: 'Asia/Shanghai',
    });
    expect(policies.reddit.publishingWindowStart).toBeUndefined();
  });

  it('does NOT route the write through EngageService, so saving cannot start a scan', async () => {
    const { service, saveConfig, saveConfigRaw } = makeService();

    await service.savePublishing(org, 'proj-1', { platforms: ['x'] });

    // EngageService.saveConfig starts the global engage workflows and kicks an
    // immediate scan whenever it sees `enabled`. Publishing has no business
    // doing either.
    expect(saveConfig).not.toHaveBeenCalled();
    expect(saveConfigRaw).toHaveBeenCalled();
    // `enabled` is the ENGAGE feature's column — a publishing save must never
    // touch it, or saving platforms would start a scan.
    expect(saveConfigRaw.mock.calls[0][1]).not.toHaveProperty('enabled');
  });

  it('saves without committing when `commit` is absent', async () => {
    const { service, schedulePlanPosts } = makeService();

    const res = await service.savePublishing(org, 'proj-1', { platforms: ['x'] });

    expect(schedulePlanPosts).not.toHaveBeenCalled();
    expect(res).toEqual({
      saved: true,
      scheduled: null,
      rescheduled: { moved: 0, skipped: [] },
      // Nothing was switched off, so nothing was put back to DRAFT.
      uncommitted: null,
    });
  });

  it('resolves the plan id server-side and passes the projectId down when committing', async () => {
    const { service, schedulePlanPosts, getActivePlanId } = makeService();

    await service.savePublishing(org, 'proj-1', {
      platforms: ['x'],
      commit: true,
      publishMethod: 'extension',
    });

    // The client never names a plan, so it cannot borrow one from another project.
    expect(getActivePlanId).toHaveBeenCalledWith('org-1', 'proj-1');
    // projectId is a REQUIRED positional argument, not a trailing option —
    // schedulePlanPosts cannot be reached without one, so the ownership
    // assertion inside it cannot be skipped.
    expect(schedulePlanPosts).toHaveBeenCalledWith(
      'org-1',
      'plan-1',
      'proj-1',
      'extension',
      ['x']
    );
  });

  it('commits project-wide when no plan is ACTIVE, so an expired plan is still reachable', async () => {
    const { service, saveConfigRaw, schedulePlanPosts } = makeService({
      activePlanId: null,
    });

    const res = await service.savePublishing(org, 'proj-1', {
      platforms: ['x'],
      commit: true,
    });

    expect(saveConfigRaw).toHaveBeenCalled();
    // A null plan id used to short-circuit the commit entirely. `getActivePlanId`
    // only counts a plan inside its startsAt..endsAt window, so a plan that ran
    // past its end date stopped being reachable while its DRAFT posts were still
    // live rows — and the supersede sweep only deletes drafts when a NEWER plan
    // materializes, so nothing queued them and nothing cleaned them up. Null is
    // passed through instead, widening the batch to the project's live plan posts.
    expect(schedulePlanPosts).toHaveBeenCalledWith(
      'org-1',
      null,
      'proj-1',
      undefined,
      ['x']
    );
    expect(res.scheduled).toEqual({
      scheduled: [],
      failed: [],
      total: 0,
      alreadyScheduled: 0,
    });
  });

  it('commits on the OFF -> ON edge even when the client asked for no commit', async () => {
    const { service, schedulePlanPosts } = makeService();

    await service.savePublishing(org, 'proj-1', {
      platforms: ['x'],
      enabled: true,
    });

    // Switching the feature on IS the instruction to publish what is scheduled.
    // Without this, a project whose plan materialized while publishing was off
    // kept its posts in DRAFT and no control on the page could ever move them.
    expect(schedulePlanPosts).toHaveBeenCalledWith(
      'org-1',
      'plan-1',
      'proj-1',
      undefined,
      ['x']
    );
  });

  it('does not commit a settings-only save that leaves an already-on switch on', async () => {
    const { service, schedulePlanPosts } = makeService({
      publishing: {
        automationEnabled: true,
        publishingEnabled: true,
        publishingConfigured: true,
        enabledPlatforms: ['x'],
        platformDecisions: { x: true },
        windows: {},
      },
    });

    // Only the OFF -> ON edge auto-commits. Editing a window on a project that
    // is already publishing must not silently queue a batch behind the user.
    await service.savePublishing(org, 'proj-1', {
      platforms: ['x'],
      enabled: true,
      windows: { x: { start: '09:00', end: '18:00' } },
    });

    expect(schedulePlanPosts).not.toHaveBeenCalled();
  });

  // ── Switching OFF parks the queue (QUEUE -> DRAFT) ────────────────────────
  //
  // The switch has always described itself as a suspension, but until now it
  // only stopped new drafts from ENTERING the queue: whatever was already
  // queued kept going out, because the extension's publish-due query does not
  // (and must not) know what the switches say. Parking the rows is what makes
  // the calendar tell the truth — and it keeps the decision server-side, where
  // no client version can disagree with it.

  it('parks automation’s queued posts when scheduled publishing is switched off', async () => {
    const { service, uncommitPlanPosts } = makeService({
      publishing: {
        automationEnabled: true,
        publishingEnabled: true,
        publishingConfigured: true,
        enabledPlatforms: ['x'],
        platformDecisions: { x: true },
        windows: {},
      },
    });

    await service.savePublishing(org, 'proj-1', { platforms: ['x'], enabled: false });

    // No platform list: the feature is off, so every platform is parked.
    expect(uncommitPlanPosts).toHaveBeenCalledWith('org-1', 'proj-1', undefined);
  });

  it('parks only the dropped platform’s posts on a settings-only save', async () => {
    // Unticking reddit must not touch x's queue — the user changed one platform.
    const { service, uncommitPlanPosts } = makeService({
      publishing: {
        automationEnabled: true,
        publishingEnabled: true,
        publishingConfigured: true,
        enabledPlatforms: ['x', 'reddit'],
        platformDecisions: { x: true, reddit: true },
        windows: {},
      },
    });

    await service.savePublishing(org, 'proj-1', { platforms: ['x'] });

    expect(uncommitPlanPosts).toHaveBeenCalledWith('org-1', 'proj-1', ['reddit']);
  });

  it('parks nothing when the save adds a platform without removing one', async () => {
    const { service, uncommitPlanPosts } = makeService({
      publishing: {
        automationEnabled: true,
        publishingEnabled: true,
        publishingConfigured: true,
        enabledPlatforms: ['x'],
        platformDecisions: { x: true },
        windows: {},
      },
    });

    await service.savePublishing(org, 'proj-1', { platforms: ['x', 'reddit'] });

    expect(uncommitPlanPosts).not.toHaveBeenCalled();
  });

  it('commits again when a platform that was explicitly OFF is ticked back on', async () => {
    // The round trip this exists for: untick reddit (posts park as DRAFT), tick
    // it again — without this the drafts would sit there with nothing to queue
    // them, since a settings-only save otherwise needs an explicit `commit`.
    const { service, schedulePlanPosts } = makeService({
      publishing: {
        automationEnabled: true,
        publishingEnabled: true,
        publishingConfigured: true,
        enabledPlatforms: ['x'],
        platformDecisions: { x: true, reddit: false },
        windows: {},
      },
    });

    await service.savePublishing(org, 'proj-1', { platforms: ['x', 'reddit'] });

    expect(schedulePlanPosts).toHaveBeenCalled();
  });

  it('does NOT commit a platform being configured for the first time', async () => {
    // "Never decided" is not "put it back": there are no parked drafts to
    // restore, and queueing a batch off a settings save is what the explicit
    // `commit` flag exists to prevent.
    const { service, schedulePlanPosts } = makeService({
      publishing: {
        automationEnabled: true,
        publishingEnabled: true,
        publishingConfigured: true,
        enabledPlatforms: ['x'],
        platformDecisions: { x: true },
        windows: {},
      },
    });

    await service.savePublishing(org, 'proj-1', { platforms: ['x', 'reddit'] });

    expect(schedulePlanPosts).not.toHaveBeenCalled();
  });

  it('never commits on the way off, whatever platforms the save names', async () => {
    // `enabled: false` alongside a re-ticked platform must not queue anything.
    const { service, schedulePlanPosts } = makeService({
      publishing: {
        automationEnabled: true,
        publishingEnabled: true,
        publishingConfigured: true,
        enabledPlatforms: ['x'],
        platformDecisions: { x: true, reddit: false },
        windows: {},
      },
    });

    await service.savePublishing(org, 'proj-1', {
      platforms: ['x', 'reddit'],
      enabled: false,
    });

    expect(schedulePlanPosts).not.toHaveBeenCalled();
  });

  it('parks the queue when the MASTER switch goes off', async () => {
    const { service, uncommitPlanPosts } = makeService();

    await service.saveEnabled(org, 'proj-1', false);

    expect(uncommitPlanPosts).toHaveBeenCalledWith('org-1', 'proj-1', undefined);
  });

  it('parks nothing when the master switch goes ON', async () => {
    const { service, uncommitPlanPosts } = makeService();

    await service.saveEnabled(org, 'proj-1', true);

    expect(uncommitPlanPosts).not.toHaveBeenCalled();
  });

  it('still saves when parking the queue fails — the settings write already succeeded', async () => {
    const { service, uncommitPlanPosts, saveConfigRaw } = makeService();
    uncommitPlanPosts.mockRejectedValue(new Error('db down'));

    const res = await service.saveEnabled(org, 'proj-1', false);

    expect(saveConfigRaw).toHaveBeenCalled();
    expect(res.saved).toBe(true);
    expect(res.uncommitted).toBeNull();
  });

  it('does not commit when the switch goes OFF', async () => {
    const { service, schedulePlanPosts } = makeService({
      publishing: {
        automationEnabled: true,
        publishingEnabled: true,
        publishingConfigured: true,
        enabledPlatforms: ['x'],
        platformDecisions: { x: true },
        windows: {},
      },
    });

    await service.savePublishing(org, 'proj-1', {
      platforms: ['x'],
      enabled: false,
    });

    expect(schedulePlanPosts).not.toHaveBeenCalled();
  });

  it('realigns DRAFTs before queued posts, and both before the commit', async () => {
    const {
      service,
      alignPlanDraftPublishDates,
      rescheduleQueuedPlanPosts,
      schedulePlanPosts,
    } = makeService();

    await service.savePublishing(org, 'proj-1', {
      platforms: ['x'],
      commit: true,
    });

    // Drafts first: the QUEUE pass measures its minimum gap against them, so
    // spacing against a draft that is itself about to move is spacing against
    // a slot nobody uses.
    expect(alignPlanDraftPublishDates).toHaveBeenCalledWith('org-1', 'proj-1');
    expect(rescheduleQueuedPlanPosts).toHaveBeenCalledWith('org-1', 'proj-1');
    const draftOrder = alignPlanDraftPublishDates.mock.invocationCallOrder[0];
    const queueOrder = rescheduleQueuedPlanPosts.mock.invocationCallOrder[0];
    const commitOrder = schedulePlanPosts.mock.invocationCallOrder[0];
    expect(draftOrder).toBeLessThan(queueOrder);
    expect(queueOrder).toBeLessThan(commitOrder);
  });

  it('reports queued posts it could not move', async () => {
    const { service, rescheduleQueuedPlanPosts } = makeService();
    rescheduleQueuedPlanPosts.mockResolvedValue({
      rescheduled: 2,
      skipped: [{ id: 'p9', reason: 'claimed' }],
      inactive: null,
    });

    const res = await service.savePublishing(org, 'proj-1', { platforms: ['x'] });

    // A scheduled send that could NOT be moved is a real exception to what the
    // user just asked for, so it is named rather than swallowed.
    expect(res.rescheduled).toEqual({
      moved: 2,
      skipped: [{ id: 'p9', reason: 'claimed' }],
    });
  });

  it('still reports the save as successful when a realign throws', async () => {
    const { service, rescheduleQueuedPlanPosts, saveConfigRaw } = makeService();
    rescheduleQueuedPlanPosts.mockRejectedValue(new Error('temporal down'));

    const res = await service.savePublishing(org, 'proj-1', { platforms: ['x'] });

    // The settings ARE saved; tidying the schedule is a follow-up and must not
    // turn a successful write into an error.
    expect(saveConfigRaw).toHaveBeenCalled();
    expect(res.saved).toBe(true);
    expect(res.rescheduled).toBeNull();
  });
});

describe('AutomationService.saveReplies', () => {
  beforeEach(() => vi.restoreAllMocks());

  it('rejects an empty body rather than writing nothing and reporting success', async () => {
    const { service } = makeService();
    await expect(service.saveReplies(org, 'proj-1', {})).rejects.toMatchObject({
      status: 400,
    });
  });

  it('replaces a platform reply policy and preserves its publishing keys', async () => {
    const { service, saveConfig } = makeService({
      config: {
        metadata: {
          replyPolicies: {
            x: {
              length: 'short',
              defaultStrategy: 'helpful',
              publishingEnabled: true,
              publishingWindowStart: '09:00',
            },
          },
        },
      },
    });

    await service.saveReplies(org, 'proj-1', {
      policies: { x: { length: 'long' } },
    });

    const policies = saveConfig.mock.calls[0][1].replyPolicies as Record<string, any>;
    // `defaultStrategy` is GONE: the incoming policy is the whole reply half of
    // this platform, not a patch on it. The publishing keys stand.
    expect(policies.x).toEqual({
      length: 'long',
      publishingEnabled: true,
      publishingWindowStart: '09:00',
    });
  });

  it('stores the active hours and daily limit beside the rest of the reply half', async () => {
    // The two keys ARE the schedule the driver gates on, and they live in the
    // reply half of the shared policy blob — next to, and never colliding with,
    // the publishing window's own `publishing*` keys.
    const { service, saveConfig } = makeService({
      config: {
        metadata: {
          replyPolicies: {
            x: { publishingEnabled: true, publishingWindowStart: '09:00' },
          },
        },
      },
    });

    await service.saveReplies(org, 'proj-1', {
      policies: {
        x: {
          autoReplyEnabled: true,
          windowStart: '08:00',
          windowEnd: '18:00',
          timezone: 'Asia/Shanghai',
          dailyReplyLimit: 4,
        },
      },
    });

    const policies = saveConfig.mock.calls[0][1].replyPolicies as Record<string, any>;
    expect(policies.x).toEqual({
      autoReplyEnabled: true,
      windowStart: '08:00',
      windowEnd: '18:00',
      timezone: 'Asia/Shanghai',
      dailyReplyLimit: 4,
      publishingEnabled: true,
      publishingWindowStart: '09:00',
    });
  });

  // The API speaks `activeHours: { start, end, timezone? }` — what the GET
  // reports, and what a publish window already uses — while the column keeps
  // the flat window keys. Publishing translates the same way, so a client can
  // write back exactly what it read without knowing the column at all.
  it('folds an activeHours object down to the stored window keys', async () => {
    const { service, saveConfig } = makeService();

    await service.saveReplies(org, 'proj-1', {
      policies: {
        x: {
          autoReplyEnabled: true,
          activeHours: { start: '09:00', end: '17:00', timezone: 'Asia/Shanghai' },
        },
      },
    });

    const policies = saveConfig.mock.calls[0][1].replyPolicies as Record<string, any>;
    expect(policies.x).toEqual({
      autoReplyEnabled: true,
      windowStart: '09:00',
      windowEnd: '17:00',
      timezone: 'Asia/Shanghai',
    });
    expect(policies.x).not.toHaveProperty('activeHours');
  });

  // A read-modify-write carries BOTH spellings: the GET echoes the stored keys
  // back beside the `activeHours` it computed. Honouring the flat keys there
  // would silently discard the edit the client actually made.
  it('lets activeHours win over the flat keys a GET echoed back', async () => {
    const { service, saveConfig } = makeService();

    await service.saveReplies(org, 'proj-1', {
      policies: {
        x: {
          activeHours: { start: '10:00', end: '14:00' },
          windowStart: '08:00',
          windowEnd: '18:00',
        },
      },
    });

    const policies = saveConfig.mock.calls[0][1].replyPolicies as Record<string, any>;
    expect(policies.x.windowStart).toBe('10:00');
    expect(policies.x.windowEnd).toBe('14:00');
  });

  // The window the client just sent is the WHOLE window: a zone left over from
  // an earlier save would enforce those hours somewhere nobody asked for.
  it('clears a stored zone when activeHours names none', async () => {
    const { service, saveConfig } = makeService({
      config: {
        metadata: {
          replyPolicies: {
            x: { windowStart: '09:00', windowEnd: '17:00', timezone: 'Asia/Shanghai' },
          },
        },
      },
    });

    await service.saveReplies(org, 'proj-1', {
      policies: { x: { activeHours: { start: '10:00', end: '14:00' } } },
    });

    const policies = saveConfig.mock.calls[0][1].replyPolicies as Record<string, any>;
    expect(policies.x).not.toHaveProperty('timezone');
  });

  it('still accepts the flat window keys from an older client', async () => {
    const { service, saveConfig } = makeService();

    await service.saveReplies(org, 'proj-1', {
      policies: { x: { windowStart: '09:00', windowEnd: '17:00' } },
    });

    const policies = saveConfig.mock.calls[0][1].replyPolicies as Record<string, any>;
    expect(policies.x).toEqual({ windowStart: '09:00', windowEnd: '17:00' });
  });

  it('clears the reply policy of every platform the caller omits', async () => {
    // Whole-set semantics. Under a merge, "stop replying on reddit" could not be
    // said at all: the client can only overwrite keys whose names it knows.
    const { service, saveConfig } = makeService({
      config: {
        metadata: {
          replyPolicies: {
            x: { length: 'short' },
            reddit: { autoReplyEnabled: true, checkIntervalMinutes: 30 },
            linkedin: { length: 'long' },
          },
        },
      },
    });

    await service.saveReplies(org, 'proj-1', {
      autoReplyEnabled: true,
      policies: { x: { length: 'long' } },
    });

    expect(saveConfig.mock.calls[0][1].replyPolicies).toEqual({ x: { length: 'long' } });
  });

  it('clears every platform when handed an empty map', async () => {
    const { service, saveConfig } = makeService({
      config: {
        metadata: {
          replyPolicies: {
            x: { length: 'short', defaultStrategy: 'helpful' },
            reddit: { autoReplyEnabled: true },
          },
        },
      },
    });

    await service.saveReplies(org, 'proj-1', { autoReplyEnabled: true, policies: {} });

    expect(saveConfig.mock.calls[0][1].replyPolicies).toEqual({});
  });

  it('keeps the publishing half of a cleared platform', async () => {
    // The column is shared with the publishing endpoint. Dropping whole entries
    // here would delete windows and enablement this endpoint does not own.
    const { service, saveConfig } = makeService({
      config: {
        metadata: {
          replyPolicies: {
            x: { length: 'short' },
            reddit: {
              length: 'long',
              publishingEnabled: true,
              publishingWindowStart: '09:00',
              publishingWindowEnd: '17:00',
              publishingTimezone: 'Asia/Shanghai',
            },
          },
        },
      },
    });

    await service.saveReplies(org, 'proj-1', { policies: { x: { length: 'long' } } });

    // reddit loses its reply policy but keeps its publish window; x is replaced.
    expect(saveConfig.mock.calls[0][1].replyPolicies).toEqual({
      x: { length: 'long' },
      reddit: {
        publishingEnabled: true,
        publishingWindowStart: '09:00',
        publishingWindowEnd: '17:00',
        publishingTimezone: 'Asia/Shanghai',
      },
    });
  });

  it('drops a platform whose entry is left with nothing at all', async () => {
    // An empty object would be a second spelling of "never configured", which an
    // absent entry already means to getOverview.
    const { service, saveConfig } = makeService({
      config: { metadata: { replyPolicies: { x: { length: 'short' } } } },
    });

    await service.saveReplies(org, 'proj-1', { policies: { x: {} } });

    expect(saveConfig.mock.calls[0][1].replyPolicies).toEqual({});
  });

  it('normalizes an incoming platform key instead of storing a second entry', async () => {
    const { service, saveConfig } = makeService({
      config: { metadata: { replyPolicies: { x: { publishingEnabled: true } } } },
    });

    await service.saveReplies(org, 'proj-1', { policies: { X: { length: 'long' } } });

    expect(saveConfig.mock.calls[0][1].replyPolicies).toEqual({
      x: { publishingEnabled: true, length: 'long' },
    });
  });

  it('drops publishing keys a caller tries to smuggle through the reply endpoint', async () => {
    const { service, saveConfig } = makeService({
      config: { metadata: { replyPolicies: { x: { publishingEnabled: true } } } },
    });

    await service.saveReplies(org, 'proj-1', {
      policies: { x: { length: 'long', publishingEnabled: false } as any },
    });

    const policies = saveConfig.mock.calls[0][1].replyPolicies as Record<string, any>;
    // The stored value stands — publishing is the other endpoint's to change.
    expect(policies.x.publishingEnabled).toBe(true);
    expect(policies.x.length).toBe('long');
  });

  it('writes config flags through EngageService so enabling engage still starts it', async () => {
    const { service, saveConfig } = makeService();

    await service.saveReplies(org, 'proj-1', { autoReplyEnabled: true });

    expect(saveConfig).toHaveBeenCalledWith(org, {
      projectId: 'proj-1',
      enabled: true,
      autoReplyEnabled: true,
    });
  });

  it('turns SCANNING on with replying — replying to nothing is a dead end', async () => {
    // Engage scanning is what produces the opportunities a reply answers. With
    // it off the page would show a switch that is on and permanently idle, and
    // carries no control that explains why.
    const { service, saveConfig } = makeService({
      config: { enabled: false, metadata: { autoReplyEnabled: false, replyPolicies: {} } },
    });

    await service.saveReplies(org, 'proj-1', { autoReplyEnabled: true });

    expect(saveConfig).toHaveBeenCalledWith(org, {
      projectId: 'proj-1',
      enabled: true,
      autoReplyEnabled: true,
    });
  });

  it('leaves scanning alone when replying goes off — the coupling is one-way', async () => {
    // Discovery is the Engage page's own feature. Stopping it would empty that
    // page as a side effect of a decision made on the Automation page, and the
    // switch chain already says turning Automation off stops replying, not
    // finding.
    const { service, saveConfig } = makeService({
      config: { enabled: true, metadata: { autoReplyEnabled: true, replyPolicies: {} } },
    });

    await service.saveReplies(org, 'proj-1', { autoReplyEnabled: false });

    expect(saveConfig).toHaveBeenCalledWith(org, {
      projectId: 'proj-1',
      autoReplyEnabled: false,
    });
  });

  it('leaves scanning alone on a policies-only save', async () => {
    const { service, saveConfig } = makeService({
      config: { enabled: false, metadata: { autoReplyEnabled: false, replyPolicies: {} } },
    });

    await service.saveReplies(org, 'proj-1', { policies: { x: { length: 'long' } } });

    // Editing a platform's policy is not a decision about whether replying runs.
    expect(saveConfig.mock.calls[0][1]).not.toHaveProperty('enabled');
    expect(saveConfig.mock.calls[0][1]).not.toHaveProperty('autoReplyEnabled');
  });

  it('leaves scanning alone when replying goes off — the coupling is one-way', async () => {
    // Discovery is the Engage page's own feature. Stopping it would empty that
    // page as a side effect of a decision made on the Automation page, and the
    // switch chain already says turning Automation off stops replying, not
    // finding.
    const { service, saveConfig } = makeService({
      config: { enabled: true, metadata: { autoReplyEnabled: true, replyPolicies: {} } },
    });

    await service.saveReplies(org, 'proj-1', { autoReplyEnabled: false });

    expect(saveConfig).toHaveBeenCalledWith(org, {
      projectId: 'proj-1',
      autoReplyEnabled: false,
    });
  });

  it('leaves scanning alone on a policies-only save', async () => {
    const { service, saveConfig } = makeService({
      config: { enabled: false, metadata: { autoReplyEnabled: false, replyPolicies: {} } },
    });

    await service.saveReplies(org, 'proj-1', { policies: { x: { length: 'long' } } });

    // Editing a platform's policy is not a decision about whether replying runs.
    expect(saveConfig.mock.calls[0][1]).not.toHaveProperty('enabled');
    expect(saveConfig.mock.calls[0][1]).not.toHaveProperty('autoReplyEnabled');
  });

  it('writes the switch straight through — there is no mode to resolve', async () => {
    const { service, saveConfig, getConfigCore } = makeService();

    await service.saveReplies(org, 'proj-1', { autoReplyEnabled: false });

    expect(saveConfig).toHaveBeenCalledWith(org, {
      projectId: 'proj-1',
      autoReplyEnabled: false,
    });
    // Nothing has to be read to decide the write, so a bare switch flip stays a
    // single round trip. The retired tri-state needed the current row to answer
    // "which mode does ON mean"; a boolean does not.
    expect(getConfigCore).not.toHaveBeenCalled();
  });

  it('switches ON without reading the row either', async () => {
    const { service, saveConfig, getConfigCore } = makeService({ config: null });

    await service.saveReplies(org, 'proj-1', { autoReplyEnabled: true });

    expect(saveConfig).toHaveBeenCalledWith(org, {
      projectId: 'proj-1',
      enabled: true,
      autoReplyEnabled: true,
    });
    expect(getConfigCore).not.toHaveBeenCalled();
  });
  it('never writes per-account settings', async () => {
    // `IntegrationProject.engageEnabled` is an Engage setting that no gate even
    // reads. Writing it from a managed-reply save meant this page silently
    // reached into another feature's configuration for every account at once.
    const { service, upsertReplyAccountSettings } = makeService();

    const res = await service.saveReplies(org, 'proj-1', { autoReplyEnabled: true });

    expect(upsertReplyAccountSettings).not.toHaveBeenCalled();
    expect(res).toEqual({ saved: true });
  });
});

// The payload states each platform once, with both halves of its state, instead
// of a `platforms` array beside a parallel `windows` map (publishing) or an
// `accounts` list the client had to join by providerIdentifier (replies).
describe('AutomationService.getOverview — one entry per platform', () => {
  beforeEach(() => vi.restoreAllMocks());

  it('hoists the timezone when every window agrees, and states it once', async () => {
    const { service } = makeService({
      publishing: {
        automationEnabled: true,
        publishingEnabled: true,
        publishingConfigured: true,
        enabledPlatforms: ['x', 'reddit'],
        platformDecisions: { x: true, reddit: true, linkedin: false },
        windows: {
          x: { windowStart: '09:00', windowEnd: '18:00', timezone: 'Asia/Taipei' },
          reddit: { windowStart: '07:00', windowEnd: '12:00', timezone: 'Asia/Taipei' },
          linkedin: { windowStart: '09:00', windowEnd: '18:00', timezone: 'Asia/Taipei' },
        },
      },
    });

    const res = await service.getOverview(org, 'proj-1');

    expect(res.publishing.timezone).toBe('Asia/Taipei');
    // Stated once above, so no window repeats it.
    for (const entry of Object.values(res.publishing.platforms)) {
      expect(entry.window).not.toHaveProperty('timezone');
    }
  });

  it('keeps a divergent zone on the window that diverges', async () => {
    const { service } = makeService({
      publishing: {
        automationEnabled: true,
        publishingEnabled: true,
        publishingConfigured: true,
        enabledPlatforms: ['x', 'linkedin'],
        platformDecisions: { x: true, linkedin: true },
        windows: {
          x: { windowStart: '09:00', windowEnd: '18:00', timezone: 'Asia/Taipei' },
          linkedin: { windowStart: '08:00', windowEnd: '20:00', timezone: 'America/New_York' },
        },
      },
    });

    const res = await service.getOverview(org, 'proj-1');

    // No unanimous zone, so nothing is hoisted and each states its own — a
    // hoisted default here would misstate one of the two.
    expect(res.publishing.timezone).toBeUndefined();
    expect(res.publishing.platforms.x.window).toMatchObject({ timezone: 'Asia/Taipei' });
    expect(res.publishing.platforms.linkedin.window).toMatchObject({ timezone: 'America/New_York' });
  });

  it('does not hoist a zone onto a window that has none', async () => {
    // A window with no zone is UTC, not "unset" — it does not agree with a
    // sibling that names one, and hoisting would state the wrong zone for it.
    const { service } = makeService({
      publishing: {
        automationEnabled: true,
        publishingEnabled: true,
        publishingConfigured: true,
        enabledPlatforms: ['x', 'reddit'],
        platformDecisions: { x: true, reddit: true },
        windows: {
          x: { windowStart: '09:00', windowEnd: '18:00', timezone: 'Asia/Taipei' },
          reddit: { windowStart: '07:00', windowEnd: '12:00' },
        },
      },
    });

    const res = await service.getOverview(org, 'proj-1');

    expect(res.publishing.timezone).toBeUndefined();
    expect(res.publishing.platforms.x.window).toMatchObject({ timezone: 'Asia/Taipei' });
    expect(res.publishing.platforms.reddit.window).not.toHaveProperty('timezone');
  });

  it('surfaces a platform that has only an admin window and no decision', async () => {
    // `enabled` absent = the project never decided. The window still has to show,
    // or the dialog would render its default hours for a platform an admin has
    // actually restricted.
    const { service } = makeService({
      publishing: {
        automationEnabled: true,
        publishingEnabled: false,
        publishingConfigured: false,
        enabledPlatforms: null,
        platformDecisions: {},
        windows: { linkedin: { windowStart: '08:00', windowEnd: '20:00' } },
      },
    });

    const res = await service.getOverview(org, 'proj-1');

    expect(res.publishing.platforms.linkedin).toEqual({
      window: { start: '08:00', end: '20:00' },
    });
    expect(res.publishing.platforms.linkedin).not.toHaveProperty('enabled');
  });

  it('omits reply accounts entirely — Automation never picks an account', async () => {
    // Everything sends through the extension's own browser session, so the
    // identity is whoever the user is signed in as. Choosing a specific account
    // is a per-post edit on a different surface.
    const { service } = makeService({
      config: {
        enabled: true,
        metadata: { autoReplyEnabled: true, replyPolicies: { x: { autoReplyEnabled: true } } },
      },
    });

    const res = await service.getOverview(org, 'proj-1');

    expect(res.replies.platforms.x).toMatchObject({ autoReplyEnabled: true });
    expect(res.replies.platforms.x).not.toHaveProperty('accounts');
  });
});

// The next time AIsee will check a platform for reply opportunities — the same
// anchor and interval the driver itself gates on
// (EngageAutoReplyService.getDueReplies), so this can never disagree with what
// the driver actually does.
describe('AutomationService.getOverview — replies.platforms[].nextCheckAt', () => {
  beforeEach(() => vi.restoreAllMocks());

  const withSwitches = (over: Record<string, unknown>) => ({
    automationEnabled: true,
    publishingEnabled: true,
    publishingConfigured: true,
    enabledPlatforms: ['x'],
    platformDecisions: { x: true },
    windows: {},
    ...over,
  });

  const activeConfig = {
    enabled: true,
    metadata: {
      autoReplyEnabled: true,
      replyPolicies: { x: { autoReplyEnabled: true } },
    },
  };

  it('is null when the platform has never replied before, minus the master switch', async () => {
    const { service } = makeService({
      config: activeConfig,
      publishing: withSwitches({ automationEnabled: false }),
    });

    const res = await service.getOverview(org, 'proj-1');

    expect(res.replies.platforms.x.nextCheckAt).toBeNull();
  });

  it('is null when scanning is off, even with replying and the platform both on', async () => {
    const { service } = makeService({
      config: { ...activeConfig, enabled: false },
      publishing: withSwitches({}),
    });

    const res = await service.getOverview(org, 'proj-1');

    expect(res.replies.platforms.x.nextCheckAt).toBeNull();
  });

  it('is null when the platform itself never turned replying on', async () => {
    const { service } = makeService({
      config: {
        enabled: true,
        metadata: {
          autoReplyEnabled: true,
          replyPolicies: { x: { autoReplyEnabled: false } },
        },
      },
      publishing: withSwitches({}),
    });

    const res = await service.getOverview(org, 'proj-1');

    expect(res.replies.platforms.x.nextCheckAt).toBeNull();
  });

  it('is "now" for an active platform that has never sent a reply', async () => {
    const now = new Date('2026-08-21T10:00:00.000Z');
    vi.useFakeTimers();
    vi.setSystemTime(now);
    try {
      const { service } = makeService({
        config: activeConfig,
        publishing: withSwitches({}),
      });

      const res = await service.getOverview(org, 'proj-1');

      expect(res.replies.platforms.x.nextCheckAt).toBe(now.toISOString());
    } finally {
      vi.useRealTimers();
    }
  });

  // The gap is BUDGET-based and jittered, so these pin the clock and assert the
  // band rather than one exact minute. Asserting a single number would either
  // re-implement the jitter in the test (and pass whatever the code did) or
  // depend on what time the suite happens to run at.
  const gapMinutes = (nextCheckAt: string, lastSentAt: Date) =>
    (new Date(nextCheckAt).getTime() - lastSentAt.getTime()) / 60_000;

  const atClock = async (iso: string, run: () => Promise<void>) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(iso));
    try {
      await run();
    } finally {
      vi.useRealTimers();
    }
  };

  it('spaces the next check by what is LEFT of the window over what is still owed', async () => {
    const lastSentAt = new Date('2026-08-21T08:00:00.000Z');
    // 09:00 with a 09:00–17:00 window and nothing sent yet: 480 minutes left,
    // 4 still owed — a 120-minute pace, ±25% of jitter.
    await atClock('2026-08-21T09:00:00.000Z', async () => {
      const { service, getLastSentReplyAtByPlatform } = makeService({
        config: {
          enabled: true,
          metadata: {
            autoReplyEnabled: true,
            replyPolicies: {
              x: {
                autoReplyEnabled: true,
                windowStart: '09:00',
                windowEnd: '17:00',
                dailyReplyLimit: 4,
              },
            },
          },
        },
        publishing: withSwitches({}),
        pacing: { minGapMinutes: 10 },
        lastSentAtByPlatform: { x: lastSentAt },
      });

      const res = await service.getOverview(org, 'proj-1');

      expect(getLastSentReplyAtByPlatform).toHaveBeenCalledWith('org-1', 'proj-1', ['x']);
      const gap = gapMinutes(res.replies.platforms.x.nextCheckAt as string, lastSentAt);
      expect(gap).toBeGreaterThanOrEqual(90);
      expect(gap).toBeLessThanOrEqual(150);
    });
  });

  // The point of budget pacing: a platform that has already placed most of its
  // day has FEWER replies left to fit in LESS window, and the page must report
  // the tighter gap the driver will actually wait.
  it('shortens the gap as the day is spent', async () => {
    const lastSentAt = new Date('2026-08-21T12:00:00.000Z');
    // 13:00, window closes at 17:00 — 240 minutes left. Three of four sent, so
    // one is owed: a 240-minute pace against the 120 an empty day would give.
    await atClock('2026-08-21T13:00:00.000Z', async () => {
      const { service } = makeService({
        config: {
          enabled: true,
          metadata: {
            autoReplyEnabled: true,
            replyPolicies: {
              x: {
                autoReplyEnabled: true,
                windowStart: '09:00',
                windowEnd: '17:00',
                dailyReplyLimit: 4,
              },
            },
          },
        },
        publishing: withSwitches({}),
        pacing: { minGapMinutes: 10 },
        lastSentAtByPlatform: { x: lastSentAt },
        sentTodayByPlatform: { x: 3 },
      });

      const res = await service.getOverview(org, 'proj-1');

      // Capped at what the window has left, so the last reply stays reachable.
      const gap = gapMinutes(res.replies.platforms.x.nextCheckAt as string, lastSentAt);
      expect(gap).toBeLessThanOrEqual(240);
      expect(gap).toBeGreaterThan(120);
    });
  });

  // The retired cadence knob. A stored value is still echoed back — the policy
  // blob is copied verbatim — but no number on this page may be computed from
  // it, or the page would promise a rhythm the driver no longer runs on.
  it('ignores a stored checkIntervalMinutes', async () => {
    const lastSentAt = new Date('2026-08-21T08:00:00.000Z');
    await atClock('2026-08-21T09:00:00.000Z', async () => {
      const { service } = makeService({
        config: {
          enabled: true,
          metadata: {
            autoReplyEnabled: true,
            replyPolicies: {
              x: { autoReplyEnabled: true, checkIntervalMinutes: 480 },
            },
          },
        },
        publishing: withSwitches({}),
        pacing: { minGapMinutes: 10 },
        lastSentAtByPlatform: { x: lastSentAt },
      });

      const res = await service.getOverview(org, 'proj-1');

      // The default 8 AM–6 PM schedule has 9 hours left at 09:00 across 4
      // replies — nowhere near the stored 480 minutes.
      const gap = gapMinutes(res.replies.platforms.x.nextCheckAt as string, lastSentAt);
      expect(gap).toBeLessThan(480);
      expect(res.replies.platforms.x.checkIntervalMinutes).toBe(480);
    });
  });

  it('never spaces tighter than the org-wide pacing floor', async () => {
    const lastSentAt = new Date('2026-08-21T08:00:00.000Z');
    await atClock('2026-08-21T09:00:00.000Z', async () => {
      const { service } = makeService({
        config: activeConfig,
        publishing: withSwitches({}),
        // Above anything the budget can derive, so the operator's floor applies.
        pacing: { minGapMinutes: 600 },
        lastSentAtByPlatform: { x: lastSentAt },
      });

      const res = await service.getOverview(org, 'proj-1');

      expect(res.replies.platforms.x.nextCheckAt).toBe(
        new Date(lastSentAt.getTime() + 600 * 60_000).toISOString()
      );
    });
  });
});

// The schedule the driver will actually run each platform on — reported with
// the defaults already applied, because a platform that has never been
// configured is still driven (8 AM–6 PM, 4 a day). A client rendering the
// stored blob alone would show blanks for hours that are being enforced.
describe('AutomationService.getOverview — replies.platforms[].activeHours/dailyReplyLimit', () => {
  beforeEach(() => vi.restoreAllMocks());

  const withSwitches = (over: Record<string, unknown> = {}) => ({
    automationEnabled: true,
    publishingEnabled: true,
    publishingConfigured: true,
    enabledPlatforms: ['x'],
    platformDecisions: { x: true },
    windows: {},
    ...over,
  });

  it('reports the defaults for a platform that has configured no schedule', async () => {
    const { service } = makeService({
      config: {
        enabled: true,
        metadata: {
          autoReplyEnabled: true,
          replyPolicies: { x: { autoReplyEnabled: true } },
        },
      },
      publishing: withSwitches(),
    });

    const res = await service.getOverview(org, 'proj-1');

    expect(res.replies.platforms.x.activeHours).toEqual({ start: '08:00', end: '18:00' });
    expect(res.replies.platforms.x.dailyReplyLimit).toBe(4);
  });

  it('reports the platform\'s own hours and timezone when it set them', async () => {
    const { service } = makeService({
      config: {
        enabled: true,
        metadata: {
          autoReplyEnabled: true,
          replyPolicies: {
            x: {
              autoReplyEnabled: true,
              windowStart: '10:00',
              windowEnd: '16:00',
              timezone: 'Asia/Shanghai',
              dailyReplyLimit: 2,
            },
          },
        },
      },
      publishing: withSwitches(),
    });

    const res = await service.getOverview(org, 'proj-1');

    // The zone is HOISTED, exactly as publishing hoists its window zone: one
    // platform means a unanimous set, so it is stated once on `replies` and not
    // repeated inside `activeHours`.
    expect(res.replies.timezone).toBe('Asia/Shanghai');
    expect(res.replies.platforms.x.activeHours).toEqual({
      start: '10:00',
      end: '16:00',
    });
    expect(res.replies.platforms.x.dailyReplyLimit).toBe(2);
  });

  it('states a platform zone only where it DIFFERS from the hoisted one', async () => {
    const { service } = makeService({
      config: {
        enabled: true,
        metadata: {
          autoReplyEnabled: true,
          replyPolicies: {
            x: { autoReplyEnabled: true, timezone: 'Asia/Shanghai' },
            reddit: { autoReplyEnabled: true, timezone: 'Asia/Shanghai' },
            medium: { autoReplyEnabled: true, timezone: 'Europe/Berlin' },
          },
        },
      },
      publishing: withSwitches({
        enabledPlatforms: ['x', 'reddit', 'medium'],
        platformDecisions: { x: true, reddit: true, medium: true },
      }),
    });

    const res = await service.getOverview(org, 'proj-1');

    // Not unanimous, so nothing is hoisted and every platform carries its own.
    expect(res.replies.timezone).toBeUndefined();
    expect(res.replies.platforms.x.activeHours.timezone).toBe('Asia/Shanghai');
    expect(res.replies.platforms.medium.activeHours.timezone).toBe('Europe/Berlin');
  });

  // A platform with no stored zone is not "unset", it is UTC — so it does not
  // agree with a sibling that names one, and hoisting that sibling's zone would
  // state the wrong zone for it.
  it('hoists nothing when one platform is on UTC and another names a zone', async () => {
    const { service } = makeService({
      config: {
        enabled: true,
        metadata: {
          autoReplyEnabled: true,
          replyPolicies: {
            x: { autoReplyEnabled: true, timezone: 'Asia/Shanghai' },
            reddit: { autoReplyEnabled: true },
          },
        },
      },
      publishing: withSwitches({
        enabledPlatforms: ['x', 'reddit'],
        platformDecisions: { x: true, reddit: true },
      }),
    });

    const res = await service.getOverview(org, 'proj-1');

    expect(res.replies.timezone).toBeUndefined();
    expect(res.replies.platforms.x.activeHours.timezone).toBe('Asia/Shanghai');
    expect(res.replies.platforms.reddit.activeHours).not.toHaveProperty('timezone');
  });

  it('states no zone at all when every platform runs on UTC', async () => {
    const { service } = makeService({
      config: {
        enabled: true,
        metadata: {
          autoReplyEnabled: true,
          replyPolicies: { x: { autoReplyEnabled: true } },
        },
      },
      publishing: withSwitches(),
    });

    const res = await service.getOverview(org, 'proj-1');

    expect(res.replies).not.toHaveProperty('timezone');
    expect(res.replies.platforms.x.activeHours).toEqual({ start: '08:00', end: '18:00' });
  });

  // The page must show what will be ENFORCED, not what was asked for.
  it('reports a limit clamped to the platform safety ceiling', async () => {
    const { service } = makeService({
      config: {
        enabled: true,
        metadata: {
          autoReplyEnabled: true,
          replyPolicies: { reddit: { autoReplyEnabled: true, dailyReplyLimit: 99 } },
        },
      },
      publishing: withSwitches({
        enabledPlatforms: ['reddit'],
        platformDecisions: { reddit: true },
      }),
    });

    const res = await service.getOverview(org, 'proj-1');

    expect(res.replies.platforms.reddit.dailyReplyLimit).toBe(
      PLATFORM_REPLY_RISK_CEILING.reddit
    );
  });

  // The ceiling is the SAFETY one, not the editorial volume an operation plan
  // is generated against — a deliberate 10 a day on x used to come back as 4,
  // because a content-quality suggestion was standing in for a rate limit.
  it('does not clamp to the editorial reply volume', async () => {
    const { service } = makeService({
      config: {
        enabled: true,
        metadata: {
          autoReplyEnabled: true,
          replyPolicies: { x: { autoReplyEnabled: true, dailyReplyLimit: 10 } },
        },
      },
      publishing: withSwitches(),
    });

    const res = await service.getOverview(org, 'proj-1');

    expect(res.replies.platforms.x.dailyReplyLimit).toBe(10);
  });

  // An account we have only just started driving runs at a fraction of the
  // ceiling, and the page has to say the discounted number — showing the full
  // one would promise a rate the driver spends the first month refusing.
  it('discounts the ceiling while the account is still warming up', async () => {
    const now = new Date();
    const { service } = makeService({
      config: {
        enabled: true,
        metadata: {
          autoReplyEnabled: true,
          replyPolicies: { x: { autoReplyEnabled: true, dailyReplyLimit: 30 } },
        },
      },
      publishing: withSwitches(),
      // First reply two days ago → the 0-6 day tier, ×0.3 of x's 30.
      firstSentAtByPlatform: { x: new Date(now.getTime() - 2 * 86_400_000) },
    });

    const res = await service.getOverview(org, 'proj-1');

    expect(res.replies.platforms.x.dailyReplyLimit).toBe(9);
    expect(res.replies.platforms.x.warmupFactor).toBe(0.3);
  });

  it('states no warmupFactor once the account is fully warmed up', async () => {
    const { service } = makeService({
      config: {
        enabled: true,
        metadata: {
          autoReplyEnabled: true,
          replyPolicies: { x: { autoReplyEnabled: true } },
        },
      },
      publishing: withSwitches(),
    });

    const res = await service.getOverview(org, 'proj-1');

    expect(res.replies.platforms.x).not.toHaveProperty('warmupFactor');
    expect(res.replies.platforms.x.dailyReplyLimit).toBe(4);
  });

  // An org that has NEVER replied on a platform is day 0, not "unknown, go
  // ahead" — it is the account most worth starting slowly on.
  it('treats a platform with no reply history as day zero', async () => {
    const { service } = makeService({
      config: {
        enabled: true,
        metadata: {
          autoReplyEnabled: true,
          replyPolicies: { x: { autoReplyEnabled: true, dailyReplyLimit: 30 } },
        },
      },
      publishing: withSwitches(),
      firstSentAtByPlatform: {},
    });

    const res = await service.getOverview(org, 'proj-1');

    expect(res.replies.platforms.x.dailyReplyLimit).toBe(9);
  });

  it('reports the same-channel cap where the platform has one', async () => {
    const { service } = makeService({
      config: {
        enabled: true,
        metadata: {
          autoReplyEnabled: true,
          replyPolicies: {
            reddit: { autoReplyEnabled: true },
            x: { autoReplyEnabled: true },
          },
        },
      },
      publishing: withSwitches({
        enabledPlatforms: ['reddit', 'x'],
        platformDecisions: { reddit: true, x: true },
      }),
    });

    const res = await service.getOverview(org, 'proj-1');

    expect(res.replies.platforms.reddit.channelDailyLimit).toBe(
      DEFAULT_CHANNEL_DAILY_LIMIT.reddit
    );
    // x has no channel at all, so there is no concentration to cap.
    expect(res.replies.platforms.x).not.toHaveProperty('channelDailyLimit');
  });

  it('reports against the ADMIN ceiling when one is configured', async () => {
    const { service } = makeService({
      config: {
        enabled: true,
        metadata: {
          autoReplyEnabled: true,
          replyPolicies: { x: { autoReplyEnabled: true, dailyReplyLimit: 20 } },
        },
      },
      publishing: withSwitches(),
      ceilings: { ...PLATFORM_REPLY_RISK_CEILING, x: 8 },
    });

    const res = await service.getOverview(org, 'proj-1');

    expect(res.replies.platforms.x.dailyReplyLimit).toBe(8);
  });
});

// The status banner reports when the project last actually published. It
// previously showed a hardcoded "Just now" beside a hardcoded "In 24 min"
// countdown — neither measured anything, so both read as facts while being
// decoration.
describe('AutomationService.getOverview — lastPublishedAt', () => {
  beforeEach(() => vi.restoreAllMocks());

  it('reports the last publish time as an ISO string', async () => {
    const when = new Date('2026-08-19T07:30:00.000Z');
    const { service, getLastPublishedAt } = makeService({ lastPublishedAt: when });

    const res = await service.getOverview(org, 'proj-1');

    expect(getLastPublishedAt).toHaveBeenCalledWith('org-1', 'proj-1');
    expect(res.lastPublishedAt).toBe('2026-08-19T07:30:00.000Z');
  });

  it('reports null for a project that has never published', async () => {
    // Distinct from "0 minutes ago" — the banner has to be able to say "None
    // yet" rather than implying something just went out.
    const { service } = makeService({ lastPublishedAt: null });

    expect((await service.getOverview(org, 'proj-1')).lastPublishedAt).toBeNull();
  });

  it('asks for it project-wide, not per plan', async () => {
    // Engage replies are Post rows with no operationPlanId; scoping the lookup
    // to a plan would make a project that only replies look inactive.
    const { service, getLastPublishedAt } = makeService();

    await service.getOverview(org, 'proj-1');

    expect(getLastPublishedAt).toHaveBeenCalledWith('org-1', 'proj-1');
  });
});
