import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  EngageScanTasksService,
  buildTrackedKeywordQuery,
  buildRedditChannelKeywordQuery,
  ingestDropReason,
} from '../engage-scan-tasks.service';
import type { ClaimArgs } from '../engage-scan-lease.service';
import { DEFAULT_SCAN_PACING } from '../engage-scan-config.service';
import { markEngageScanWork } from '../engage-scan-hint';

// DEFAULT_SCAN_PACING deliberately keeps extension initial === incremental for
// both platforms (account safety caps the extension at 1 page regardless of
// phase) — asserting `pacing.maxPages` against DEFAULT_SCAN_PACING cannot
// distinguish the two phases. Tests that need to prove WHICH phase was chosen
// use this override, where the two differ, instead.
const DISTINCT_PHASE_PACING = {
  ...DEFAULT_SCAN_PACING,
  extension: {
    ...DEFAULT_SCAN_PACING.extension,
    x: {
      initial: { maxPages: 5, pageSize: 20, pageDelayMs: 8000, jitterMs: 60000 },
      incremental: { maxPages: 1, pageSize: 20, pageDelayMs: 8000, jitterMs: 60000 },
    },
  },
};

function build(opts: {
  orgContext?: any;
  orgContexts?: any[];
  unitByToken?: any;
  subscribers?: any[];
  claimResults?: any[];
  pacing?: any;
  scanPlatforms?: any[];
  attempts?: { platform: string; scanType: string; scanKey: string; lastScanStartedAt: Date | null; lastScannedAt: Date | null }[];
} = {}) {
  let claimCall = 0;
  // The scan loop enumerates units across EVERY enabled project-scoped config
  // (getEnabledConfigsForOrg already excludes the legacy null-project row).
  // `orgContexts` drives the multi-config case; `orgContext` stays as a
  // single-config shorthand.
  const allContexts = opts.orgContexts ?? [opts.orgContext].filter(Boolean);
  const engageRepo = {
    getEnabledOrgContext: vi.fn(async () => opts.orgContext ?? null),
    getEnabledConfigsForOrg: vi.fn(async () => allContexts),
    findScanCursorByToken: vi.fn(async () => opts.unitByToken ?? null),
    getOrgContextsForUnit: vi.fn(async () => opts.subscribers ?? []),
  };
  const lease = {
    readAttemptTimes: vi.fn(async () => opts.attempts ?? []),
    claim: vi.fn(async (_args: ClaimArgs) => (opts.claimResults ?? [])[claimCall++] ?? null),
    completeByToken: vi.fn(async () => true),
    releaseByToken: vi.fn(async () => true),
  };
  const ingest = {
    ingestForOrg: vi.fn(async () => 3),
    // Pass-through by default: the TTL gate has its own spec, and these tests
    // drive fan-out/cursor behaviour. A test that wants the gate stubs this.
    filterExpiredByPublishTime: vi.fn(async (posts: any[]) => ({
      kept: posts,
      dropped: 0,
    })),
    // Each post scores == its own `score` field so a test can drive the min-score
    // gate; keyword-match count is the number of posts scored.
    scoreAllForOrg: vi.fn((posts: any[]) =>
      posts.map((p) => ({ ...p, score: p.score ?? 100 }))
    ),
  };
  const config = {
    getPacing: vi.fn(async () => opts.pacing ?? DEFAULT_SCAN_PACING),
    getFreshnessWindowMs: vi.fn(async () => 24 * 3_600_000),
    // Resolves `settings.providers.user_allowed_platforms || ENGAGE_SUPPORTED_PLATFORMS`
    // in prod; the mock lets a test drive the effective allowlist directly.
    getSupportedScanPlatforms: vi.fn(async () => opts.scanPlatforms ?? ['x', 'reddit']),
    getIngestMinScore: vi.fn(async () => 60),
  };
  const entitlement = { getScanIntervalHours: vi.fn(async () => 6) };

  const svc = new EngageScanTasksService(
    engageRepo as any,
    lease as any,
    ingest as any,
    config as any,
    entitlement as any
  );
  return { svc, engageRepo, lease, ingest, config };
}

function snap(over: any = {}) {
  return {
    id: 'cur1',
    platform: 'reddit',
    scanType: 'keyword',
    scanKey: 'ai',
    lastSeenExternalId: null,
    lastSeenAt: null,
    leaseToken: 'tok_abc',
    ...over,
  };
}

describe('EngageScanTasksService.sync — claim (bootstrap)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('creates Toutiao keyword units but not unsupported account or channel units', () => {
    const { svc } = build();
    const units = (svc as any)._enumerateUnits({ keywords: [{ keyword: ' DeepSeek ', enabled: true }],
      monitoredChannels: [{ platform: 'toutiao', channelId: '123' }],
      trackedAccounts: [{ platform: 'toutiao', username: '456' }] }, ['toutiao']);
    expect(units).toEqual([{ platform: 'toutiao', scanType: 'keyword', scanKey: 'deepseek' }]);
  });

  it.each([['youtube', 'youtubeSearch'], ['tiktok', 'tiktokSearch'], ['douyin', 'douyinSearch'], ['xiaohongshu', 'xiaohongshuSearch']] as const)(
    'claims only %s keyword units for an executor that supports the platform', async (platform, capability) => {
    const leaseSnapshot = snap({ platform, scanKey: 'ai agent' });
    const pacing = {
      ...DEFAULT_SCAN_PACING,
      extension: { ...DEFAULT_SCAN_PACING.extension, [platform]: DEFAULT_SCAN_PACING.extension.x },
    };
    const { svc, lease } = build({
      orgContext: {
        keywords: [{ keyword: ' AI Agent ', enabled: true }],
        monitoredChannels: [{ platform, channelId: 'channel' }],
        trackedAccounts: [{ platform, username: 'creator' }],
      },
      scanPlatforms: [platform],
      claimResults: [leaseSnapshot],
      pacing,
    });

    await expect(svc.sync('org1', {})).resolves.toEqual({ accepted: 0, nextTasks: [] });
    expect(lease.claim).not.toHaveBeenCalled();
    const result = await svc.sync('org1', { [capability]: true, want: 2 });
    expect(result.nextTasks).toMatchObject([{ platform, scanType: 'keyword', scanKey: 'ai agent' }]);
    expect(lease.claim).toHaveBeenCalledTimes(1);
  });

  it('claims a new keyword before old and repeatedly attempted units, then checks the oldest attempt first', async () => {
    const unit = (scanKey: string) => ({ platform: 'youtube', scanType: 'keyword', scanKey });
    const old = new Date('2026-12-18T00:00:00Z');
    const recent = new Date('2026-12-20T00:00:00Z');
    const { svc, lease } = build({
      orgContext: {
        keywords: ['failed', 'reset', 'old', 'new'].map((keyword) => ({ keyword, enabled: true })),
        monitoredChannels: [],
        trackedAccounts: [],
      },
      scanPlatforms: ['youtube'],
      attempts: [
        { ...unit('failed'), lastScanStartedAt: recent, lastScannedAt: null },
        { ...unit('reset'), lastScanStartedAt: null, lastScannedAt: recent },
        { ...unit('old'), lastScanStartedAt: old, lastScannedAt: old },
      ],
      claimResults: [snap(unit('new'))],
    });

    const result = await svc.sync('org1', { want: 1, youtubeSearch: true });
    expect(result.nextTasks.map((task) => task.scanKey)).toEqual(['new']);
    expect(lease.claim.mock.calls.map(([args]) => args.scanKey)).toEqual(['new']);

    // Once `new` is already leased, the existing claim gate skips it and the
    // oldest attempt gets the next chance before recently attempted rows.
    lease.claim.mockClear();
    await svc.sync('org1', { want: 1, youtubeSearch: true });
    expect(lease.claim.mock.calls.map(([args]) => args.scanKey)).toEqual(['new', 'old', 'failed', 'reset']);
  });

  it('returns [] when the org has no enabled config', async () => {
    const { svc } = build({ orgContext: null });
    expect(await svc.sync('org1', {})).toEqual({ accepted: 0, nextTasks: [] });
  });

  it('treats an explicitly empty resolved allowlist as "no units" (does not fall back to env)', async () => {
    const { svc, lease } = build({
      orgContext: {
        keywords: [{ keyword: 'AI', enabled: true }],
        monitoredChannels: [],
        trackedAccounts: [],
      },
      scanPlatforms: [],
    });

    await expect(svc.sync('org1', {})).resolves.toEqual({
      accepted: 0,
      nextTasks: [],
    });
    expect(lease.claim).not.toHaveBeenCalled();
  });

  it('claims up to `want` units and exposes the leaseToken as taskId (not the cursor id)', async () => {
    const { svc } = build({
      orgContext: {
        keywords: [{ keyword: 'AI', enabled: true }],
        monitoredChannels: [],
        trackedAccounts: [],
      },
      claimResults: [snap({ platform: 'x', leaseToken: 'tokX' }), snap({ platform: 'reddit', leaseToken: 'tokR' })],
    });
    const res = await svc.sync('org1', { want: 2 });
    expect(res.nextTasks).toHaveLength(2);
    expect(res.nextTasks.map((t) => t.taskId)).toEqual(['tokX', 'tokR']);
    expect(res.nextTasks[0]).not.toHaveProperty('id');
    // initial phase (no cursor) → extension reddit/x initial pacing
    expect(res.nextTasks[1].pacing.maxPages).toBe(
      DEFAULT_SCAN_PACING.extension.reddit.initial.maxPages
    );
    expect(res.nextTasks[1].pacing.hourlyRequestCap).toBe(
      DEFAULT_SCAN_PACING.extension.session.hourlyRequestCap
    );
  });

  it('fans keyword units out to the resolved allowlist (providers.user_allowed_platforms → linkedin included, x dropped)', async () => {
    const { svc, lease } = build({
      // Simulates settings.providers.user_allowed_platforms = [reddit, linkedin].
      scanPlatforms: ['reddit', 'linkedin'],
      orgContext: {
        keywords: [{ keyword: 'AI', enabled: true }],
        monitoredChannels: [],
        trackedAccounts: [],
      },
      claimResults: [
        snap({ platform: 'reddit', leaseToken: 'tokR' }),
        snap({ platform: 'linkedin', leaseToken: 'tokL' }),
      ],
    });
    await svc.sync('org1', { want: 5 });
    const claimedPlatforms = lease.claim.mock.calls.map((c: any[]) => c[0].platform);
    // Only the allowlisted platforms are enumerated for the keyword — never x.
    expect(claimedPlatforms).toEqual(['reddit', 'linkedin']);
    expect(claimedPlatforms).not.toContain('x');
  });

  it('reactivates a dormant unit to the "initial" (deeper) phase when its cursor is older than the freshness window', async () => {
    // Uses DISTINCT_PHASE_PACING: under the real DEFAULT_SCAN_PACING, extension
    // initial and incremental maxPages are numerically identical (both capped
    // at 1 for account safety), so asserting against the default would pass
    // whether or not the phase logic ran at all.
    const { svc, config } = build({
      pacing: DISTINCT_PHASE_PACING,
      orgContext: {
        keywords: [{ keyword: 'world cup', enabled: true }],
        monitoredChannels: [],
        trackedAccounts: [],
      },
      claimResults: [
        snap({
          platform: 'x',
          lastSeenExternalId: '2071350323029975545',
          lastSeenAt: new Date(Date.now() - 8 * 24 * 3_600_000), // 8 days stale
        }),
      ],
    });
    const res = await svc.sync('org1', { want: 1 });
    expect(config.getFreshnessWindowMs).toHaveBeenCalledWith('x');
    expect(res.nextTasks[0].pacing.maxPages).toBe(
      DISTINCT_PHASE_PACING.extension.x.initial.maxPages
    );
  });

  it('keeps a unit on the "incremental" (single-page) phase when its cursor is within the freshness window', async () => {
    const { svc } = build({
      pacing: DISTINCT_PHASE_PACING,
      orgContext: {
        keywords: [{ keyword: 'world cup', enabled: true }],
        monitoredChannels: [],
        trackedAccounts: [],
      },
      claimResults: [
        snap({
          platform: 'x',
          lastSeenExternalId: '2071350323029975545',
          lastSeenAt: new Date(Date.now() - 3_600_000), // 1 hour ago
        }),
      ],
    });
    const res = await svc.sync('org1', { want: 1 });
    expect(res.nextTasks[0].pacing.maxPages).toBe(
      DISTINCT_PHASE_PACING.extension.x.incremental.maxPages
    );
  });

  it('treats a cursor with a timestamp but no id (or vice versa) as unverifiable and reactivates to "initial" rather than trusting it', async () => {
    const { svc } = build({
      pacing: DISTINCT_PHASE_PACING,
      orgContext: {
        keywords: [{ keyword: 'world cup', enabled: true }],
        monitoredChannels: [],
        trackedAccounts: [],
      },
      claimResults: [
        snap({
          platform: 'x',
          lastSeenExternalId: '2071350323029975545',
          lastSeenAt: null, // half-set cursor — freshness can't be verified
        }),
      ],
    });
    const res = await svc.sync('org1', { want: 1 });
    expect(res.nextTasks[0].pacing.maxPages).toBe(
      DISTINCT_PHASE_PACING.extension.x.initial.maxPages
    );
  });

  it('stops at `want` even if more units are due', async () => {
    const { svc, lease } = build({
      orgContext: {
        keywords: [{ keyword: 'a', enabled: true }, { keyword: 'b', enabled: true }],
        monitoredChannels: [],
        trackedAccounts: [],
      },
      claimResults: [snap(), snap(), snap(), snap()],
    });
    const res = await svc.sync('org1', { want: 1 });
    expect(res.nextTasks).toHaveLength(1);
    expect(lease.claim).toHaveBeenCalledTimes(1); // stopped early
  });

  it('claims only selected units and treats manual selection as a forced claim', async () => {
    const { svc, lease } = build({
      orgContext: {
        keywords: [{ keyword: 'AI', enabled: true }],
        monitoredChannels: [{ platform: 'reddit', channelId: 'LocalLLM' }],
        trackedAccounts: [{ platform: 'x', username: '@Alice' }],
      },
      claimResults: [
        snap({ platform: 'reddit', scanType: 'keyword', scanKey: 'ai', leaseToken: 'tokKw' }),
        snap({ platform: 'x', scanType: 'tracked', scanKey: 'alice', leaseToken: 'tokAcct' }),
      ],
    });

    const res = await svc.sync('org1', {
      want: 2,
      selectedUnits: [
        { platform: 'reddit', scanType: 'keyword', scanKey: 'ai' },
        { platform: 'x', scanType: 'tracked', scanKey: 'alice' },
      ],
    } as any);

    expect(res.nextTasks.map((t) => t.taskId)).toEqual(['tokKw', 'tokAcct']);
    expect(lease.claim).toHaveBeenCalledTimes(2);
    expect(lease.claim.mock.calls.map(([args]) => ({
      platform: args.platform,
      scanType: args.scanType,
      scanKey: args.scanKey,
      force: args.force,
    }))).toEqual([
      { platform: 'reddit', scanType: 'keyword', scanKey: 'ai', force: true },
      { platform: 'x', scanType: 'tracked', scanKey: 'alice', force: true },
    ]);
  });

  it('fans a keyword out to article/forum platforms and enumerates their tracked accounts', async () => {
    const { svc, lease } = build({
      scanPlatforms: ['devto', 'hackernews'],
      orgContext: {
        keywords: [{ keyword: 'AI', enabled: true }],
        monitoredChannels: [],
        // dev.to normalises the handle to lowercase (case-insensitive); the
        // hackernews account has no tracked entry here.
        trackedAccounts: [{ platform: 'devto', username: 'Ben' }],
      },
      claimResults: [
        snap({ platform: 'devto', scanType: 'keyword', scanKey: 'ai', leaseToken: 't1' }),
        snap({ platform: 'hackernews', scanType: 'keyword', scanKey: 'ai', leaseToken: 't2' }),
        snap({ platform: 'devto', scanType: 'tracked', scanKey: 'ben', leaseToken: 't3' }),
      ],
    });
    await svc.sync('org1', { want: 5 });
    const claimed = lease.claim.mock.calls.map(([a]: any[]) => ({
      platform: a.platform,
      scanType: a.scanType,
      scanKey: a.scanKey,
    }));
    expect(claimed).toEqual([
      { platform: 'devto', scanType: 'keyword', scanKey: 'ai' },
      { platform: 'hackernews', scanType: 'keyword', scanKey: 'ai' },
      { platform: 'devto', scanType: 'tracked', scanKey: 'ben' },
    ]);
  });

  it('does not claim selected units outside the org config', async () => {
    const { svc, lease } = build({
      orgContext: {
        keywords: [{ keyword: 'AI', enabled: true }],
        monitoredChannels: [],
        trackedAccounts: [],
      },
      claimResults: [snap({ leaseToken: 'tokUnexpected' })],
    });

    const res = await svc.sync('org1', {
      want: 1,
      selectedUnits: [
        { platform: 'reddit', scanType: 'channel', scanKey: 'not-in-config' },
      ],
    } as any);

    expect(res.nextTasks).toEqual([]);
    expect(lease.claim).not.toHaveBeenCalled();
  });

  it('enumerates units across ALL enabled project-scoped configs and dedups a keyword shared across projects', async () => {
    const { svc, lease } = build({
      // Two project-scoped configs (the repo already excludes the legacy
      // null-project row). 'shared' appears in both → one global unit per
      // platform.
      orgContexts: [
        {
          keywords: [{ keyword: 'shared', enabled: true }],
          monitoredChannels: [],
          trackedAccounts: [],
        },
        {
          keywords: [
            { keyword: 'shared', enabled: true },
            { keyword: 'projectonly', enabled: true },
          ],
          monitoredChannels: [{ platform: 'reddit', channelId: 'ProjSub' }],
          trackedAccounts: [],
        },
      ],
      claimResults: [
        snap({ platform: 'x', scanType: 'keyword', scanKey: 'shared', leaseToken: 't1' }),
        snap({ platform: 'reddit', scanType: 'keyword', scanKey: 'shared', leaseToken: 't2' }),
        snap({ platform: 'x', scanType: 'keyword', scanKey: 'projectonly', leaseToken: 't3' }),
        snap({ platform: 'reddit', scanType: 'keyword', scanKey: 'projectonly', leaseToken: 't4' }),
        snap({ platform: 'reddit', scanType: 'channel', scanKey: 'projsub', leaseToken: 't5' }),
      ],
    });

    const res = await svc.sync('org1', { want: 20 });

    // 'shared' → 1 unit per platform (deduped), not 2; 'projectonly' from the
    // project config is included; the project's monitored channel is included.
    const claimed = lease.claim.mock.calls.map(([a]) => `${a.platform}:${a.scanType}:${a.scanKey}`);
    // Channel keys are normalized like tracked keys since the scan-target merge
    // (both go through normalizeUsername), so 'ProjSub' claims as 'projsub'.
    expect(claimed).toContain('reddit:channel:projsub');
    expect(claimed).toContain('x:keyword:projectonly');
    expect(claimed.filter((k) => k === 'x:keyword:shared')).toHaveLength(1);
    expect(claimed.filter((k) => k === 'reddit:keyword:shared')).toHaveLength(1);
    expect(res.nextTasks).toHaveLength(5);
  });

  it('builds tracked/reddit-channel queries from keywords pooled across all configs', async () => {
    const { svc, lease } = build({
      orgContexts: [
        {
          keywords: [{ keyword: 'alpha', enabled: true }],
          monitoredChannels: [],
          trackedAccounts: [{ platform: 'x', username: '@Alice' }],
        },
        {
          keywords: [{ keyword: 'beta', enabled: true }],
          monitoredChannels: [],
          trackedAccounts: [],
        },
      ],
      claimResults: [
        snap({ platform: 'x', scanType: 'tracked', scanKey: 'alice', leaseToken: 'tok' }),
      ],
      scanPlatforms: ['x'],
    });

    const res = await svc.sync('org1', {
      want: 1,
      selectedUnits: [{ platform: 'x', scanType: 'tracked', scanKey: 'alice' }],
    } as any);

    // rawQuery pools keywords from BOTH configs: from:alice (alpha OR beta).
    expect(res.nextTasks[0].rawQuery).toBe(buildTrackedKeywordQuery('alice', ['alpha', 'beta']));
  });
});

// The 1-min fast-lane probe the extension polls (see engage-scan-hint.ts). It
// only decides WHEN to ask; `sync` stays the authority on what is claimable.
describe('EngageScanTasksService — fast-lane hint', () => {
  // Unique per test: vitest.config.ts loads dotenv, so when .env defines
  // REDIS_URL these hit a REAL, SHARED Redis and a fixed org would collide
  // with any other spec file running in parallel.
  let org: string;
  let seq = 0;
  beforeEach(() => {
    vi.clearAllMocks();
    org = `spec-tasks-${process.pid}-${++seq}`;
  });

  it('reports pending work once it has been marked', async () => {
    const { svc } = build();
    expect(await svc.hasPendingWork(org)).toBe(false);
    await markEngageScanWork(org);
    expect(await svc.hasPendingWork(org)).toBe(true);
  });

  it('drops the hint when a claim comes back empty', async () => {
    await markEngageScanWork(org);
    const { svc } = build({
      orgContext: {
        keywords: [{ keyword: 'AI', enabled: true }],
        monitoredChannels: [],
        trackedAccounts: [],
      },
      claimResults: [], // every unit cadence-blocked → nothing to hand out
    });
    const res = await svc.sync(org, { want: 1 });
    expect(res.nextTasks).toHaveLength(0);
    expect(await svc.hasPendingWork(org)).toBe(false);
  });

  // A partial batch means the chained loop is mid-drain and will be straight
  // back for more — clearing here would drop it out of the fast lane early.
  it('keeps the hint while tasks are still being handed out', async () => {
    await markEngageScanWork(org);
    const { svc } = build({
      orgContext: {
        keywords: [{ keyword: 'AI', enabled: true }],
        monitoredChannels: [],
        trackedAccounts: [],
      },
      claimResults: [snap()],
    });
    const res = await svc.sync(org, { want: 1 });
    expect(res.nextTasks).toHaveLength(1);
    expect(await svc.hasPendingWork(org)).toBe(true);
  });

  // The claim walked its units before this keyword committed, so its empty
  // result says nothing about it. Retracting here would park exactly the
  // keyword the fast lane exists for onto the 15-min backstop.
  it('keeps a hint raised while the claim was running', async () => {
    const { svc, lease } = build({
      orgContext: {
        keywords: [{ keyword: 'AI', enabled: true }],
        monitoredChannels: [],
        trackedAccounts: [],
      },
      claimResults: [],
    });
    lease.claim.mockImplementation(async () => {
      await markEngageScanWork(org); // new work lands mid-claim
      return null;
    });
    const res = await svc.sync(org, { want: 1 });
    expect(res.nextTasks).toHaveLength(0);
    expect(await svc.hasPendingWork(org)).toBe(true);
  });

  // selectedUnits asks about SPECIFIC units, so an empty result says nothing
  // about the rest of the org — an org-wide retraction from the Options panel's
  // unit-scoped query would park genuinely due work.
  it('does not retract an org-wide hint on the unit-scoped debug path', async () => {
    await markEngageScanWork(org);
    const { svc } = build({
      orgContext: {
        keywords: [{ keyword: 'AI', enabled: true }],
        monitoredChannels: [],
        trackedAccounts: [],
      },
      claimResults: [],
    });
    const res = await svc.sync(org, {
      want: 1,
      selectedUnits: [{ platform: 'reddit', scanType: 'keyword', scanKey: 'gone' }],
    });
    expect(res.nextTasks).toHaveLength(0);
    expect(await svc.hasPendingWork(org)).toBe(true);
  });

  it('completes an ingest-only request without claiming or clearing the work hint', async () => {
    await markEngageScanWork(org);
    const unit = snap();
    const { svc, engageRepo, lease } = build({
      unitByToken: unit,
      claimResults: [snap({ scanKey: 'another keyword' })],
    });

    const result = await svc.sync(org, {
      completed: { taskId: unit.leaseToken, posts: [] },
      selectedUnits: [],
    });

    expect(result.nextTasks).toEqual([]);
    expect(lease.completeByToken).toHaveBeenCalledOnce();
    expect(engageRepo.getEnabledConfigsForOrg).not.toHaveBeenCalled();
    expect(lease.claim).not.toHaveBeenCalled();
    expect(await svc.hasPendingWork(org)).toBe(true);
  });
});

describe('EngageScanTasksService.ingestCollectedPosts', () => {
  beforeEach(() => vi.clearAllMocks());

  it('scores + persists collected posts against EVERY enabled project-scoped config', async () => {
    const { svc, ingest } = build({
      orgContexts: [
        { projectId: 'p0', keywords: [{ keyword: 'alpha', enabled: true }], monitoredChannels: [], trackedAccounts: [] },
        { projectId: 'p1', keywords: [{ keyword: 'beta', enabled: true }], monitoredChannels: [], trackedAccounts: [] },
      ],
    });

    const res = await svc.ingestCollectedPosts('org1', [{ id: 'x', postPublishedAt: new Date() }] as any);

    // One config ingested per config with a keyword match (3 accepted each).
    expect(ingest.ingestForOrg).toHaveBeenCalledTimes(2);
    expect(res.accepted).toBe(6);
    expect(res.keywordMatched).toBe(2); // one post × two configs
  });

  it('returns no-config reason when the org has no enabled config at all', async () => {
    const { svc } = build({ orgContexts: [] });
    const res = await svc.ingestCollectedPosts('org1', [{ id: 'x', postPublishedAt: new Date() }] as any);
    expect(res.reason).toBe('no engage config found for org');
  });
});

describe('EngageScanTasksService.sync — ingest completed', () => {
  beforeEach(() => vi.clearAllMocks());

  it('drops an ingest with an invalid/expired lease token', async () => {
    const { svc, ingest, lease } = build({ unitByToken: null });
    const res = await svc.sync('org1', {
      completed: { taskId: 'stale', posts: [] },
    });
    expect(res.accepted).toBe(0);
    expect(ingest.ingestForOrg).not.toHaveBeenCalled();
    expect(lease.completeByToken).not.toHaveBeenCalled();
  });

  it('persists partial Xiaohongshu results only once without advancing the cursor', async () => {
    const { svc, ingest, lease } = build({
      unitByToken: { platform: 'xiaohongshu', scanType: 'keyword', scanKey: 'ai' },
      subscribers: [{ organizationId: 'org1' }],
    });
    lease.releaseByToken.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const posts = [{ platform: 'xiaohongshu', externalPostId: '6b2f7f26000000001203d55c', postPublishedAt: new Date() }];
    const body = { completed: { taskId: 'partial', posts, exhausted: false }, selectedUnits: [] } as any;
    await svc.sync('org1', body);
    expect(lease.releaseByToken).toHaveBeenCalledWith('partial', 'org1');
    expect(ingest.ingestForOrg).toHaveBeenCalledWith({ organizationId: 'org1' }, posts);
    expect((await svc.sync('org1', body)).accepted).toBe(0);
    expect(ingest.ingestForOrg).toHaveBeenCalledTimes(1);
    expect(lease.completeByToken).not.toHaveBeenCalled();
    expect(lease.claim).not.toHaveBeenCalled();
  });

  it('fans out to subscribers, derives cursor from posts, then completes by token', async () => {
    // Clearly-past dates so the future-clamp (W1) never filters them.
    const newest = new Date('2020-01-02T12:00:00.000Z');
    const { svc, engageRepo, ingest, lease } = build({
      unitByToken: { id: 'cur1', platform: 'reddit', scanType: 'keyword', scanKey: 'ai' },
      subscribers: [{ organizationId: 'o1' }, { organizationId: 'o2' }],
    });
    const posts = [
      { externalPostId: 't3_old', postPublishedAt: new Date('2020-01-01T10:00:00.000Z') },
      { externalPostId: 't3_new', postPublishedAt: newest },
    ];
    const res = await svc.sync('org1', {
      completed: { taskId: 'tok_abc', posts } as any,
    });

    expect(engageRepo.getOrgContextsForUnit).toHaveBeenCalledWith('reddit', 'keyword', 'ai');
    expect(ingest.ingestForOrg).toHaveBeenCalledTimes(2); // o1 + o2
    expect(res.accepted).toBe(6); // 3 per org (mock)
    // cursor derived from the NEWEST post, not trusting the client
    const [token, completingOrgId, cursor] = lease.completeByToken.mock
      .calls[0] as any[];
    expect(token).toBe('tok_abc');
    // The lease is completed AS the submitting org, so a token held by someone
    // else cannot close this unit (the WHERE in completeByToken matches on it).
    expect(completingOrgId).toBe('org1');
    expect(cursor).toEqual({ lastSeenExternalId: 't3_new', lastSeenAt: newest });
  });

  it('looks the lease up scoped to the SUBMITTING org, not by token alone', async () => {
    // Without the org in the lookup, any authenticated caller holding a token
    // could submit posts that then fan out to every other subscriber of that
    // unit — the cross-tenant path this scoping closes.
    const { svc, engageRepo } = build({
      unitByToken: { id: 'cur1', platform: 'reddit', scanType: 'keyword', scanKey: 'ai' },
    });
    await svc.sync('org1', {
      completed: { taskId: 'tok_abc', posts: [] },
    });
    expect(engageRepo.findScanCursorByToken).toHaveBeenCalledWith(
      'tok_abc',
      'org1'
    );
  });

  it('isolates a per-org ingest failure and STILL completes the lease (W2)', async () => {
    const { svc, ingest, lease } = build({
      unitByToken: { id: 'cur1', platform: 'reddit', scanType: 'keyword', scanKey: 'ai' },
      subscribers: [{ organizationId: 'o1' }, { organizationId: 'o2' }],
    });
    ingest.ingestForOrg.mockRejectedValueOnce(new Error('LLM down')); // o1 throws
    const res = await svc.sync('org1', {
      completed: { taskId: 'tok_abc', posts: [] } as any,
    });
    expect(ingest.ingestForOrg).toHaveBeenCalledTimes(2); // o2 still attempted
    expect(res.accepted).toBe(3); // only o2 counted
    expect(lease.completeByToken).toHaveBeenCalledTimes(1); // lease NOT stranded
  });

  it('releases (without advancing) when subscriber resolution throws (W2)', async () => {
    const { svc, engageRepo, lease } = build({
      unitByToken: { id: 'cur1', platform: 'reddit', scanType: 'keyword', scanKey: 'ai' },
    });
    engageRepo.getOrgContextsForUnit.mockRejectedValueOnce(new Error('DB down'));
    const res = await svc.sync('org1', {
      completed: { taskId: 'tok_abc', posts: [] } as any,
    });
    expect(res.accepted).toBe(0);
    expect(lease.releaseByToken).toHaveBeenCalledWith('tok_abc', 'org1');
    expect(lease.completeByToken).not.toHaveBeenCalled(); // cursor not advanced
  });

  it('ignores a future-dated post when deriving the cursor (W1 — no cross-org poisoning)', async () => {
    const past = new Date('2020-01-01T10:00:00.000Z');
    const future = new Date('2099-01-01T00:00:00.000Z');
    const { svc, lease } = build({
      unitByToken: { id: 'cur1', platform: 'reddit', scanType: 'keyword', scanKey: 'ai' },
      subscribers: [{ organizationId: 'o1' }],
    });
    const posts = [
      { externalPostId: 't3_real', postPublishedAt: past },
      { externalPostId: 't3_forged', postPublishedAt: future },
    ];
    await svc.sync('org1', { completed: { taskId: 'tok_abc', posts } as any });
    const [, , cursor] = lease.completeByToken.mock.calls[0] as any[];
    // The forged future post must NOT become the cursor (id or timestamp).
    expect(cursor).toEqual({ lastSeenExternalId: 't3_real', lastSeenAt: past });
  });
});

describe('buildTrackedKeywordQuery', () => {
  it('returns undefined for empty keyword list', () => {
    expect(buildTrackedKeywordQuery('elonmusk', [])).toBeUndefined();
  });

  it('builds correct from:account (kw) query for a single keyword', () => {
    expect(buildTrackedKeywordQuery('sama', ['openai'])).toBe(
      'from:sama (openai)'
    );
  });

  it('joins multiple keywords with OR', () => {
    expect(buildTrackedKeywordQuery('sama', ['openai', 'claude', 'gpt'])).toBe(
      'from:sama (openai OR claude OR gpt)'
    );
  });

  it('quotes multi-word keywords', () => {
    expect(buildTrackedKeywordQuery('sama', ['open source', 'claude ai'])).toBe(
      'from:sama ("open source" OR "claude ai")'
    );
  });

  it('truncates keywords that would exceed the 460-char budget', () => {
    const manyKws = Array.from({ length: 100 }, (_, i) => `keyword${i}`);
    const result = buildTrackedKeywordQuery('user', manyKws);
    expect(result).toBeDefined();
    expect(result!.length).toBeLessThanOrEqual(460);
    expect(result).toMatch(/^from:user \(/);
  });

  it('returns undefined when username alone exceeds budget', () => {
    const longUser = 'u'.repeat(450);
    const result = buildTrackedKeywordQuery(longUser, ['openai']);
    expect(result).toBeUndefined();
  });
});

describe('buildRedditChannelKeywordQuery', () => {
  it('returns undefined for empty keyword list', () => {
    expect(buildRedditChannelKeywordQuery([])).toBeUndefined();
  });

  it('returns a single keyword as-is', () => {
    expect(buildRedditChannelKeywordQuery(['openai'])).toBe('openai');
  });

  it('joins multiple keywords with OR', () => {
    expect(buildRedditChannelKeywordQuery(['openai', 'claude', 'gpt'])).toBe(
      'openai OR claude OR gpt'
    );
  });

  it('quotes multi-word keywords', () => {
    expect(buildRedditChannelKeywordQuery(['open source', 'large language model'])).toBe(
      '"open source" OR "large language model"'
    );
  });

  it('truncates keywords that would exceed the 480-char budget', () => {
    const manyKws = Array.from({ length: 100 }, (_, i) => `keyword${i}`);
    const result = buildRedditChannelKeywordQuery(manyKws);
    expect(result).toBeDefined();
    expect(result!.length).toBeLessThanOrEqual(480);
  });

  it('produces a query usable as a Reddit search q param (no from: prefix)', () => {
    const result = buildRedditChannelKeywordQuery(['openai', 'claude']);
    expect(result).not.toMatch(/^from:/);
  });
});

// A completed unit that stores nothing reports `accepted: 0`, which conflates
// five unrelated causes. These assert that each one is distinguishable from the
// response alone — the executor has no other view into the fan-out.
describe('ingestDropReason', () => {
  it('is silent when anything was stored', () => {
    expect(
      ingestDropReason({ rawCount: 10, staleFiltered: 8, ctxCount: 1, accepted: 2 })
    ).toBeUndefined();
  });

  it('names the TTL gate when every post is expired', () => {
    // The real Quora case: 10 answers scanned, youngest 90 days old, all
    // dropped before the fan-out ever ran.
    const reason = ingestDropReason({
      rawCount: 10,
      staleFiltered: 10,
      ctxCount: 1,
      accepted: 0,
    });
    expect(reason).toContain('all 10');
    expect(reason).toContain('opportunity TTL');
  });

  it('reports an empty scrape as such, not as a TTL drop', () => {
    expect(
      ingestDropReason({ rawCount: 0, staleFiltered: 0, ctxCount: 1, accepted: 0 })
    ).toBe('the scanner returned no posts');
  });

  it('names the missing subscriber when no org config claims the unit', () => {
    expect(
      ingestDropReason({ rawCount: 5, staleFiltered: 0, ctxCount: 0, accepted: 0 })
    ).toContain('no enabled engage config');
  });

  it('falls back to the per-org keyword/score gates', () => {
    expect(
      ingestDropReason({ rawCount: 5, staleFiltered: 0, ctxCount: 2, accepted: 0 })
    ).toBe('none of the remaining 5 matched a keyword or cleared the score gate');
  });

  it('reports BOTH gates when the TTL took only some of the posts', () => {
    // Losing 8 of 10 to the TTL and the last 2 to keywords is a different fix
    // from losing all 10 to either one alone, so both numbers have to survive.
    const reason = ingestDropReason({
      rawCount: 10,
      staleFiltered: 8,
      ctxCount: 1,
      accepted: 0,
    });
    expect(reason).toContain('8 of 10');
    expect(reason).toContain('remaining 2');
  });
});

describe('EngageScanTasksService.ingestManualPost', () => {
  const manualPost: any = {
    id: 'manual-1',
    platform: 'reddit',
    externalPostId: 'ext-1',
    externalPostUrl: 'https://reddit.com/manual-1',
    authorUsername: 'someone',
    postContent: 'body',
    postPublishedAt: new Date(),
    metricLikes: 0,
    metricReplies: 0,
    metricRetweets: 0,
    metricQuotes: 0,
    metricScore: 0,
    metricComments: 0,
  };

  it('delegates to the ingest service using the resolved project config context', async () => {
    const orgContext = {
      organizationId: 'org1',
      projectId: 'proj-1',
      keywords: [{ id: 'k1', keyword: 'foo', enabled: true }],
      trackedAccounts: [],
      monitoredChannels: [],
    };
    const { svc, ingest, engageRepo } = build({ orgContext });
    (ingest as any).ingestManualPost = vi.fn(async () => 'opp-123');

    const id = await svc.ingestManualPost('org1', 'proj-1', manualPost);

    expect(engageRepo.getEnabledOrgContext).toHaveBeenCalledWith('org1', 'proj-1');
    expect((ingest as any).ingestManualPost).toHaveBeenCalledWith(orgContext, manualPost);
    expect(id).toBe('opp-123');
  });

  it('falls back to an empty stub context when the project has no enabled EngageConfig', async () => {
    const { svc, ingest, engageRepo } = build({ orgContext: null as any });
    (ingest as any).ingestManualPost = vi.fn(async () => 'opp-456');

    const id = await svc.ingestManualPost('org1', null, manualPost);

    expect(engageRepo.getEnabledOrgContext).toHaveBeenCalledWith('org1', null);
    expect((ingest as any).ingestManualPost).toHaveBeenCalledWith(
      {
        organizationId: 'org1',
        projectId: null,
        keywords: [],
        trackedAccounts: [],
        monitoredChannels: [],
      },
      manualPost
    );
    expect(id).toBe('opp-456');
  });
});
