import { describe, it, expect, vi } from 'vitest';
import {
  EngageScanConfigService,
  ENGAGE_SCAN_PACING_KEY,
  ENGAGE_SCAN_FRESHNESS_KEY,
  ENGAGE_TOUCH_SWITCH_KEY,
  ENGAGE_TOUCH_X_SWITCH_KEY,
  ENGAGE_TOUCH_REDDIT_SWITCH_KEY,
  ENGAGE_OPPORTUNITY_TTL_DAYS_KEY,
  ENGAGE_OPPORTUNITY_TTL_DAYS_BY_PLATFORM_KEY,
  DEFAULT_OPPORTUNITY_TTL_DAYS_BY_PLATFORM,
  DEFAULT_SCAN_PACING,
  DEFAULT_SCAN_FRESHNESS_HOURS,
  mergePacing,
  toScanPlatforms,
  PLATFORM_HOSTS,
  SCANNABLE_PLATFORMS,
  hostMatchesPlatform,
} from '../engage-scan-config.service';

function settingsMock(values: Record<string, unknown> = {}) {
  return {
    get: vi.fn(async (key: string) => values[key] ?? null),
    set: vi.fn(async () => undefined),
  } as any;
}

describe('Engage score and retention settings', () => {
  it('prefers live database settings and honors zero', async () => {
    const stored = {
      engage_min_score: 0,
      engage_list_default_min_score: 10,
      engage_low_score_retention_days: 0,
    };
    const service = new EngageScanConfigService(settingsMock(stored));

    expect(await service.getIngestMinScore()).toBe(0);
    expect(await service.getListDefaultMinScore()).toBe(10);
    expect(await service.getLowScoreRetentionDays()).toBe(0);

    stored.engage_list_default_min_score = 20;
    expect(await service.getListDefaultMinScore()).toBe(20);
  });

  it('falls back to env for missing or invalid score settings', async () => {
    vi.stubEnv('ENGAGE_MIN_SCORE', '13');
    vi.stubEnv('ENGAGE_LIST_DEFAULT_MIN_SCORE', '0');
    vi.stubEnv('ENGAGE_LOW_SCORE_RETENTION_DAYS', '45');
    try {
      const service = new EngageScanConfigService(settingsMock({
        engage_min_score: false,
        engage_list_default_min_score: ' ',
      }));
      expect(await service.getIngestMinScore()).toBe(13);
      expect(await service.getListDefaultMinScore()).toBe(0);
      expect(await service.getLowScoreRetentionDays()).toBe(45);
      const invalidRetention = new EngageScanConfigService(settingsMock({
        engage_low_score_retention_days: -1,
      }));
      expect(await invalidRetention.getLowScoreRetentionDays()).toBe(0);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('EngageScanConfigService.onModuleInit', () => {
  it('seeds the default pacing when the key is missing', async () => {
    const settings = settingsMock();
    const svc = new EngageScanConfigService(settings);
    await svc.onModuleInit();
    expect(settings.set).toHaveBeenCalledWith(
      ENGAGE_SCAN_PACING_KEY,
      DEFAULT_SCAN_PACING,
      expect.objectContaining({ type: 'object' })
    );
  });

  it('does not overwrite existing values', async () => {
    // All seeded keys present → onModuleInit must not write any of them.
    const settings = settingsMock({
      [ENGAGE_SCAN_PACING_KEY]: { workflow: {} },
      [ENGAGE_SCAN_FRESHNESS_KEY]: { x: 24, reddit: 24 },
      [ENGAGE_TOUCH_SWITCH_KEY]: true,
      [ENGAGE_TOUCH_X_SWITCH_KEY]: true,
      [ENGAGE_TOUCH_REDDIT_SWITCH_KEY]: true,
      [ENGAGE_OPPORTUNITY_TTL_DAYS_KEY]: 7,
      [ENGAGE_OPPORTUNITY_TTL_DAYS_BY_PLATFORM_KEY]: { x: 3, reddit: 7 },
    });
    const svc = new EngageScanConfigService(settings);
    await svc.onModuleInit();
    expect(settings.set).not.toHaveBeenCalled();
  });

  it('seeds the default freshness window when its key is missing', async () => {
    // Pacing exists, freshness missing → only the freshness key is seeded.
    const settings = settingsMock({ [ENGAGE_SCAN_PACING_KEY]: { workflow: {} } });
    const svc = new EngageScanConfigService(settings);
    await svc.onModuleInit();
    expect(settings.set).toHaveBeenCalledWith(
      ENGAGE_SCAN_FRESHNESS_KEY,
      DEFAULT_SCAN_FRESHNESS_HOURS,
      expect.objectContaining({ type: 'object' })
    );
  });
});

describe('EngageScanConfigService.getFreshnessWindowMs', () => {
  it('defaults to 24h per platform (ms)', async () => {
    const svc = new EngageScanConfigService(settingsMock());
    expect(await svc.getFreshnessWindowMs('x')).toBe(24 * 3_600_000);
    expect(await svc.getFreshnessWindowMs('reddit')).toBe(24 * 3_600_000);
    expect(await svc.getFreshnessWindowMs('linkedin')).toBe(24 * 3_600_000);
  });

  it('honours a stored per-platform override; sibling stays default', async () => {
    const svc = new EngageScanConfigService(
      settingsMock({ [ENGAGE_SCAN_FRESHNESS_KEY]: { x: 72 } })
    );
    expect(await svc.getFreshnessWindowMs('x')).toBe(72 * 3_600_000);
    expect(await svc.getFreshnessWindowMs('reddit')).toBe(24 * 3_600_000);
  });

  it('falls back to the env var when nothing is stored', async () => {
    const prev = process.env.ENGAGE_X_SCAN_WINDOW_HOURS;
    process.env.ENGAGE_X_SCAN_WINDOW_HOURS = '6';
    try {
      const svc = new EngageScanConfigService(settingsMock());
      expect(await svc.getFreshnessWindowMs('x')).toBe(6 * 3_600_000);
    } finally {
      if (prev === undefined) delete process.env.ENGAGE_X_SCAN_WINDOW_HOURS;
      else process.env.ENGAGE_X_SCAN_WINDOW_HOURS = prev;
    }
  });
});

describe('toScanPlatforms', () => {
  it('parses a settings string[] down to the scannable set (drops non-scannable)', () => {
    expect(toScanPlatforms(['x', 'reddit', 'linkedin', 'instagram', 'youtube'])).toEqual([
      'x',
      'reddit',
      'linkedin',
      'youtube',
    ]);
  });
  it('parses an env comma-string and dedupes/lowercases', () => {
    expect(toScanPlatforms('Reddit, LINKEDIN ,reddit')).toEqual(['reddit', 'linkedin']);
  });
  it('returns [] for absent / non-list input', () => {
    expect(toScanPlatforms(undefined)).toEqual([]);
    expect(toScanPlatforms(null)).toEqual([]);
    expect(toScanPlatforms({})).toEqual([]);
  });
});

describe('EngageScanConfigService.getSupportedScanPlatforms', () => {
  it('prefers providers.user_allowed_platforms (intersected with scannable)', async () => {
    const svc = new EngageScanConfigService(
      settingsMock({ 'providers.user_allowed_platforms': ['linkedin', 'instagram', 'x'] })
    );
    expect(await svc.getSupportedScanPlatforms()).toEqual(['linkedin', 'x']);
  });

  it('ignores operation_plan.allowed_platforms — plan scoping never gates scanning', async () => {
    const prev = process.env.ENGAGE_SUPPORTED_PLATFORMS;
    delete process.env.ENGAGE_SUPPORTED_PLATFORMS;
    try {
      const svc = new EngageScanConfigService(
        settingsMock({ 'operation_plan.allowed_platforms': ['x'] })
      );
      expect(await svc.getSupportedScanPlatforms()).toEqual(['x', 'reddit']);
    } finally {
      if (prev !== undefined) process.env.ENGAGE_SUPPORTED_PLATFORMS = prev;
    }
  });

  it('treats an explicitly saved [] as authoritative "scan nothing" (no env fallback)', async () => {
    const prev = process.env.ENGAGE_SUPPORTED_PLATFORMS;
    process.env.ENGAGE_SUPPORTED_PLATFORMS = 'reddit';
    try {
      // A saved empty catalog is the admin saying "全部关闭" — it must NOT silently
      // re-enable the env allowlist.
      const svc = new EngageScanConfigService(
        settingsMock({ 'providers.user_allowed_platforms': [] })
      );
      expect(await svc.getSupportedScanPlatforms()).toEqual([]);
    } finally {
      if (prev === undefined) delete process.env.ENGAGE_SUPPORTED_PLATFORMS;
      else process.env.ENGAGE_SUPPORTED_PLATFORMS = prev;
    }
  });

  it('treats a saved catalog with no scannable platform as authoritative "scan nothing"', async () => {
    const prev = process.env.ENGAGE_SUPPORTED_PLATFORMS;
    process.env.ENGAGE_SUPPORTED_PLATFORMS = 'x,reddit';
    try {
      const svc = new EngageScanConfigService(
        settingsMock({ 'providers.user_allowed_platforms': ['instagram', 'facebook'] })
      );
      expect(await svc.getSupportedScanPlatforms()).toEqual([]);
    } finally {
      if (prev === undefined) delete process.env.ENGAGE_SUPPORTED_PLATFORMS;
      else process.env.ENGAGE_SUPPORTED_PLATFORMS = prev;
    }
  });

  it('defaults to x,reddit when neither settings nor env is set', async () => {
    const prev = process.env.ENGAGE_SUPPORTED_PLATFORMS;
    delete process.env.ENGAGE_SUPPORTED_PLATFORMS;
    try {
      const svc = new EngageScanConfigService(settingsMock());
      expect(await svc.getSupportedScanPlatforms()).toEqual(['x', 'reddit']);
    } finally {
      if (prev !== undefined) process.env.ENGAGE_SUPPORTED_PLATFORMS = prev;
    }
  });
});

describe('EngageScanConfigService.getPagePacing', () => {
  it('returns the seeded defaults: extension X initial = 1 page / 8s / 60s jitter', async () => {
    const svc = new EngageScanConfigService(settingsMock());
    expect(await svc.getPagePacing('extension', 'x', 'initial')).toEqual({
      maxPages: 1,
      pageSize: 20,
      pageDelayMs: 8000,
      jitterMs: 60000,
    });
  });

  it('returns workflow X initial = 5 pages / 300ms', async () => {
    const svc = new EngageScanConfigService(settingsMock());
    expect(await svc.getPagePacing('workflow', 'x', 'initial')).toEqual({
      maxPages: 5,
      pageSize: 20,
      pageDelayMs: 300,
      jitterMs: 300,
    });
  });

  it('deep-merges a partial admin override without dropping other leaves', async () => {
    const svc = new EngageScanConfigService(
      settingsMock({
        [ENGAGE_SCAN_PACING_KEY]: {
          extension: { x: { initial: { maxPages: 2 } } },
        },
      })
    );
    const x = await svc.getPagePacing('extension', 'x', 'initial');
    expect(x.maxPages).toBe(2); // overridden
    expect(x.pageDelayMs).toBe(8000); // default preserved
    expect(x.jitterMs).toBe(60000); // default preserved
    // a sibling platform stays at its default
    const reddit = await svc.getPagePacing('extension', 'reddit', 'initial');
    expect(reddit).toEqual({
      maxPages: 1,
      pageSize: 25,
      pageDelayMs: 5000,
      jitterMs: 60000,
    });
  });
});

describe('mergePacing (leaf guards)', () => {
  it('falls back when a delay override is non-numeric, but allows an explicit 0', () => {
    const merged = mergePacing(DEFAULT_SCAN_PACING, {
      workflow: { x: { initial: { pageDelayMs: 0, jitterMs: 'oops' as any } } } as any,
    });
    expect(merged.workflow.x.initial.pageDelayMs).toBe(0); // delays may be 0
    expect(merged.workflow.x.initial.jitterMs).toBe(300); // garbage → default
  });

  it('rejects a zero / negative maxPages (a cap of 0 would disable scanning)', () => {
    const merged = mergePacing(DEFAULT_SCAN_PACING, {
      extension: { reddit: { initial: { maxPages: 0 } } } as any,
    });
    expect(merged.extension.reddit.initial.maxPages).toBe(1); // 0 rejected → default
  });

  it('keeps extension safety knobs and allows overriding them', () => {
    const merged = mergePacing(DEFAULT_SCAN_PACING, {
      extension: { interUnit: { delayMs: 90000 }, session: { hourlyRequestCap: 30 } } as any,
    });
    expect(merged.extension.interUnit.delayMs).toBe(90000);
    expect(merged.extension.interUnit.jitterMs).toBe(60000); // default preserved
    expect(merged.extension.session.hourlyRequestCap).toBe(30);
  });
});

describe('PLATFORM_HOSTS / hostMatchesPlatform', () => {
  // The point of this registry is that it CANNOT drift from SCANNABLE_PLATFORMS.
  // The Record<ScanPlatform, ...> type makes a missing entry a compile error;
  // this pins the runtime half of the same guarantee.
  it('covers every scannable platform, with no extras', () => {
    expect(Object.keys(PLATFORM_HOSTS).sort()).toEqual(
      [...SCANNABLE_PLATFORMS].sort()
    );
  });

  it('gives every platform at least one non-empty host', () => {
    for (const platform of SCANNABLE_PLATFORMS) {
      expect(PLATFORM_HOSTS[platform].length).toBeGreaterThan(0);
      for (const host of PLATFORM_HOSTS[platform]) {
        expect(host).toMatch(/^[a-z0-9.-]+\.[a-z]{2,}$/);
      }
    }
  });

  it('matches a platform own host, and subdomains of it', () => {
    expect(hostMatchesPlatform('reddit', 'https://reddit.com/r/a/comments/1')).toBe(true);
    expect(hostMatchesPlatform('reddit', 'https://www.reddit.com/r/a/comments/1')).toBe(true);
    expect(hostMatchesPlatform('reddit', 'https://old.reddit.com/r/a/comments/1')).toBe(true);
    expect(hostMatchesPlatform('devto', 'https://dev.to/alice/post')).toBe(true);
    expect(hostMatchesPlatform('hackernews', 'https://news.ycombinator.com/item?id=1')).toBe(true);
  });

  it('accepts both x.com and the legacy twitter.com', () => {
    expect(hostMatchesPlatform('x', 'https://x.com/a/status/1')).toBe(true);
    expect(hostMatchesPlatform('x', 'https://twitter.com/a/status/1')).toBe(true);
  });

  it('rejects another platform host, so a cross-platform URL cannot be stored', () => {
    expect(hostMatchesPlatform('linkedin', 'https://x.com/a/status/1')).toBe(false);
    expect(hostMatchesPlatform('x', 'https://reddit.com/r/a/comments/1')).toBe(false);
  });

  it('rejects a lookalike domain rather than matching on a substring', () => {
    // endsWith('.' + domain) — not includes() — so this must NOT pass.
    expect(hostMatchesPlatform('reddit', 'https://reddit.com.evil.test/r/a')).toBe(false);
    expect(hostMatchesPlatform('devto', 'https://notdev.to/alice')).toBe(false);
  });

  it('rejects an unparseable URL and an unknown platform — never throws', () => {
    expect(hostMatchesPlatform('reddit', 'not a url')).toBe(false);
    expect(hostMatchesPlatform('reddit', '')).toBe(false);
    expect(hostMatchesPlatform('made-up', 'https://example.com')).toBe(false);
  });
});
