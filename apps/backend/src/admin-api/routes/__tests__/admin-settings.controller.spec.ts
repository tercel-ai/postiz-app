import 'reflect-metadata';
import { HttpException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import { AdminSettingsController } from '../admin-settings.controller';
import { IntegrationManager } from '@gitroom/nestjs-libraries/integrations/integration.manager';
import { OperationPlanService } from '@gitroom/nestjs-libraries/database/prisma/operation-plan/operation-plan.service';
import { SettingsService } from '@gitroom/nestjs-libraries/database/prisma/settings/settings.service';
import { USER_PROVIDER_ALLOWLIST_KEY } from '@gitroom/nestjs-libraries/integrations/user-provider-policy';
import {
  canonicalOperationPlanPlatform,
  PlatformCadence,
} from '@gitroom/nestjs-libraries/database/prisma/operation-plan/platform-cadence';

import {
  ENGAGE_SCAN_FRESHNESS_KEY,
  ENGAGE_OPPORTUNITY_TTL_DAYS_BY_PLATFORM_KEY,
  ENGAGE_OPPORTUNITY_TTL_DAYS_KEY,
  EngageScanConfigService,
  SCANNABLE_PLATFORMS,
} from '@gitroom/nestjs-libraries/engage/engage-scan-config.service';
import {
  ENGAGE_REPLY_DAILY_CEILING_KEY,
  PLATFORM_REPLY_RISK_CEILING,
} from '@gitroom/nestjs-libraries/engage/engage-reply-schedule';

const CADENCE_KEY = 'operation_plan.platform_cadence';

async function getCadence(controller: AdminSettingsController) {
  const result = await controller.getSetting(CADENCE_KEY);
  return { key: result.key, value: result.value as Record<string, PlatformCadence> };
}

function makeController(value: unknown) {
  const settingsService = {
    get: vi.fn().mockResolvedValue(value),
    set: vi.fn(),
  };
  const integrationManager = new IntegrationManager();
  const controller = new AdminSettingsController(
    settingsService as any,
    {} as any,
    {} as any,
    {} as any,
    integrationManager
  );
  return { controller, settingsService, integrationManager };
}

describe('Engage admin platform settings', () => {
  it('keeps inherited TTLs on the first platform save and leaves existing maps replaceable', async () => {
    const key = ENGAGE_OPPORTUNITY_TTL_DAYS_BY_PLATFORM_KEY;
    const values = new Map<string, unknown>([[ENGAGE_OPPORTUNITY_TTL_DAYS_KEY, 45]]);
    const settingsService = {
      get: vi.fn(async (name: string) => values.get(name) ?? null),
      set: vi.fn(async (name: string, value: unknown) => { values.set(name, value); }),
    };
    const service = new SettingsService({ ...settingsService, getValue: settingsService.get } as any);
    const config = new EngageScanConfigService(service);
    const controller = new AdminSettingsController(
      service, {} as any, config, {} as any, new IntegrationManager()
    );

    vi.stubEnv('ENGAGE_X_OPPORTUNITY_TTL_DAYS', undefined);
    vi.stubEnv('ENGAGE_REDDIT_OPPORTUNITY_TTL_DAYS', '9');
    try {
      await controller.upsertSetting(key, { value: { toutiao: 14 } });
      expect(await config.getOpportunityTtlDays('toutiao')).toBe(14);
      expect(await config.getOpportunityTtlDays('x')).toBe(45);
      expect(await config.getOpportunityTtlDays('reddit')).toBe(9);
      expect(values.get(key)).not.toHaveProperty('reddit');

      await controller.upsertSetting(key, { value: { toutiao: 15 } });
      expect(values.get(key)).toEqual({ toutiao: 15 });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('returns effective values for supported platforms outside the active scan allowlist', async () => {
    const settings = new Map<string, unknown>([
      ['providers.user_allowed_platforms', ['x']],
      [ENGAGE_SCAN_FRESHNESS_KEY, { toutiao: 48 }],
      [ENGAGE_OPPORTUNITY_TTL_DAYS_BY_PLATFORM_KEY, { toutiao: 16 }],
      [ENGAGE_REPLY_DAILY_CEILING_KEY, { toutiao: 8, unknown: 3 }],
    ]);
    const settingsService = {
      get: vi.fn(async (key: string) => settings.get(key) ?? null),
      listByPrefix: vi.fn(async () => []),
    } as unknown as SettingsService;
    const controller = new AdminSettingsController(
      settingsService,
      {} as any,
      new EngageScanConfigService(settingsService),
      {} as any,
      new IntegrationManager()
    );

    const response = await controller.getEngageInitialScanBudget();
    expect(Object.keys(response.platforms)).toEqual(['x']);
    expect(Object.keys(response.platformSettings.scanFreshnessHours)).toEqual(SCANNABLE_PLATFORMS);
    expect(Object.keys(response.platformSettings.opportunityTtlDays)).toEqual(SCANNABLE_PLATFORMS);
    expect(Object.keys(response.platformSettings.replyDailyCeilings))
      .toEqual(Object.keys(PLATFORM_REPLY_RISK_CEILING));
    expect(response.platformSettings).toMatchObject({
      scanFreshnessHours: { toutiao: 48 },
      opportunityTtlDays: { toutiao: 16 },
      replyDailyCeilings: { toutiao: 8 },
    });
    expect(response.pacing.extension.toutiao.initial.pageSize).toBe(10);
  });
});

describe('User provider allowlist', () => {
  it('reads only its own setting: absent means the full catalog, an explicit [] hides it', async () => {
    const { controller, settingsService, integrationManager } = makeController(null);
    const registered = integrationManager.getAllowedSocialsIntegrations();
    settingsService.get.mockResolvedValueOnce(null);
    expect(await controller.getSetting(USER_PROVIDER_ALLOWLIST_KEY))
      .toEqual({ key: USER_PROVIDER_ALLOWLIST_KEY, source: 'default', value: registered });
    // Never falls back to the operation-plan allowlist any more.
    expect(settingsService.get).toHaveBeenCalledExactlyOnceWith(USER_PROVIDER_ALLOWLIST_KEY);

    settingsService.get.mockClear().mockResolvedValueOnce([]);
    expect(await controller.getSetting(USER_PROVIDER_ALLOWLIST_KEY))
      .toEqual({ key: USER_PROVIDER_ALLOWLIST_KEY, source: 'global', value: [] });
    expect(settingsService.get).toHaveBeenCalledExactlyOnceWith(USER_PROVIDER_ALLOWLIST_KEY);
  });

  it('validates and saves the global override without changing operation plans', async () => {
    const { controller, settingsService } = makeController(null);
    await expect(controller.upsertSetting(USER_PROVIDER_ALLOWLIST_KEY, { value: ['unknown'] }))
      .rejects.toThrow('INVALID_USER_PROVIDER_ALLOWLIST');
    expect(settingsService.set).not.toHaveBeenCalled();
    await controller.upsertSetting(USER_PROVIDER_ALLOWLIST_KEY, { value: ['x', 'x', 'toutiao'] });
    expect(settingsService.set).toHaveBeenCalledExactlyOnceWith(USER_PROVIDER_ALLOWLIST_KEY, ['x', 'toutiao'], { type: 'json' });
  });

  it.each([
    ['a non-array', 'x,reddit'],
    ['null', null],
    ['an object', { x: true }],
    ['a numeric entry', ['x', 42]],
    ['an unknown identifier', ['not-registered']],
  ])('rejects %s with HTTP 400 INVALID_USER_PROVIDER_ALLOWLIST', async (_label, value) => {
    const { controller, settingsService } = makeController(null);
    const error = await controller
      .upsertSetting(USER_PROVIDER_ALLOWLIST_KEY, { value })
      .catch((e) => e);
    expect(error).toBeInstanceOf(HttpException);
    expect((error as HttpException).getStatus()).toBe(400);
    expect((error as HttpException).getResponse()).toBe('INVALID_USER_PROVIDER_ALLOWLIST');
    expect(settingsService.set).not.toHaveBeenCalled();
  });

  it('accepts an explicit [] as "close every provider"', async () => {
    const { controller, settingsService } = makeController(null);
    await controller.upsertSetting(USER_PROVIDER_ALLOWLIST_KEY, { value: [] });
    expect(settingsService.set).toHaveBeenCalledExactlyOnceWith(
      USER_PROVIDER_ALLOWLIST_KEY,
      [],
      { type: 'json' }
    );
  });

  it('preserves empty and historical string values on independent operation plan writes', async () => {
    const { controller, settingsService } = makeController(null);
    await controller.upsertSetting('operation_plan.allowed_platforms', { value: [], type: 'json' });
    await controller.upsertSetting('operation_plan.allowed_platforms', { value: 'x,reddit', type: 'string' });
    expect(settingsService.set.mock.calls.map(([key, value]) => [key, value])).toEqual([
      ['operation_plan.allowed_platforms', []], ['operation_plan.allowed_platforms', 'x,reddit'],
    ]);
  });
});

describe('AdminSettingsController platform cadence', () => {
  it('returns every registered provider with its effective default when the setting is absent', async () => {
    const { controller, integrationManager, settingsService } = makeController(null);

    const result = await getCadence(controller);

    expect(result.key).toBe(CADENCE_KEY);
    expect(Object.keys(result.value)).toEqual(
      [...new Set(integrationManager.getSocialProviderList()
        .map((provider) => canonicalOperationPlanPlatform(provider.identifier)))]
    );
    expect(result.value).toMatchObject({
      x: { cadence: '1 post per weekday. When threads are enabled, make 1 of those weekday posts per ISO week a thread, counting it as that day’s post. Post on weekends only when there is worthwhile material.' },
      linkedin: { cadence: '3-4 posts per week' },
      instagram: { cadence: '3-5 posts per week' },
      medium: { cadence: '1-2 articles per week' },
      toutiao: { cadence: '1 micro-post per calendar day, including Saturdays and Sundays' },
      mastodon: { cadence: '2-3 posts per week' },
    });
    expect(settingsService.get).toHaveBeenCalledExactlyOnceWith(CADENCE_KEY);
    expect(settingsService.set).not.toHaveBeenCalled();
  });

  it('keeps database overrides and supplies defaults for platforms missing from an older stored value', async () => {
    const stored = {
      x: { cadence: '2 posts per weekday', citationWeight: 'high', notes: 'Focus on data stories' },
      linkedin: { cadence: '1 post per week' },
      instagram: { cadence: '2 posts per week' },
    };
    const { controller } = makeController(stored);

    const result = await getCadence(controller);

    expect(result.value.x).toEqual(stored.x);
    expect(result.value.linkedin).toEqual(stored.linkedin);
    expect(result.value.instagram).toEqual(stored.instagram);
    expect(result.value.reddit).toMatchObject({ cadence: '2-3 self-posts per week across relevant subreddits' });
    expect(result.value.devto).toMatchObject({ cadence: '1-2 articles per week' });
    expect(Object.keys(stored)).toEqual(['x', 'linkedin', 'instagram']);
  });

  it('uses a database rule even when the platform only has a generic built-in fallback', async () => {
    const { controller } = makeController({ mastodon: { cadence: '1 post per week', notes: 'Keep it brief' } });

    const result = await getCadence(controller);

    expect(result.value.mastodon).toEqual({ cadence: '1 post per week', notes: 'Keep it brief' });
  });

  it('preserves whole-entry override semantics for a partial configured rule', async () => {
    const { controller } = makeController({ linkedin: { citationWeight: 'high' } });

    const result = await getCadence(controller);

    expect(result.value.linkedin).toEqual({ citationWeight: 'high' });
  });

  it.each([undefined, [], 'invalid', 42])('falls back when the stored map is malformed: %j', async (stored) => {
    const { controller } = makeController(stored);

    const result = await getCadence(controller);

    expect(result.value.linkedin).toMatchObject({ cadence: '3-4 posts per week' });
    expect(result.value.mastodon).toEqual({ cadence: '2-3 posts per week' });
  });

  it('falls back for empty or malformed platform entries and keeps valid prose fields', async () => {
    const { controller } = makeController({
      x: { cadence: '  ', citationWeight: null },
      linkedin: { cadence: 4 },
      instagram: [],
      medium: { cadence: 'weekly', citationWeight: 9, notes: 'Use examples' },
      reddit: {},
      devto: null,
    });

    const result = await getCadence(controller);

    expect(result.value.x.cadence).toContain('1 post per weekday');
    expect(result.value.linkedin.cadence).toBe('3-4 posts per week');
    expect(result.value.instagram.cadence).toBe('3-5 posts per week');
    expect(result.value.medium).toEqual({ cadence: 'weekly', notes: 'Use examples' });
    expect(result.value.reddit.cadence).toContain('2-3 self-posts');
    expect(result.value.devto.cadence).toBe('1-2 articles per week');
  });

  it('does not expose stored rules for identifiers outside the provider registry', async () => {
    const { controller } = makeController({ unsupported: { cadence: 'daily' } });

    const result = await getCadence(controller);

    expect(result.value).not.toHaveProperty('unsupported');
  });

  it('returns exactly the guidance the generator resolves for the same platforms', async () => {
    const { controller, settingsService } = makeController({
      x: { cadence: '2 posts per weekday', citationWeight: 'high' },
      linkedin: { citationWeight: 'high' },
      instagram: { cadence: false },
    });
    const service = new OperationPlanService({} as any, undefined, undefined, settingsService as any);
    const result = await getCadence(controller);
    const platforms = Object.keys(result.value);

    expect(await (service as any)._buildPlatformPlaybook(platforms)).toEqual(result.value);
  });

  it('exposes one LinkedIn rule and adopts a legacy page override when no profile rule exists', async () => {
    const { controller, settingsService } = makeController({ 'linkedin-page': { cadence: '2 posts per week' } });
    const service = new OperationPlanService({} as any, undefined, undefined, settingsService as any);
    const result = await getCadence(controller);

    expect(result.value).not.toHaveProperty('linkedin-page');
    expect(result.value.linkedin).toEqual({ cadence: '2 posts per week' });
    expect(await (service as any)._buildPlatformPlaybook(['linkedin'])).toEqual({
      linkedin: result.value.linkedin,
    });
  });

  it('prefers the canonical LinkedIn database rule over a legacy page rule', async () => {
    const { controller } = makeController({
      linkedin: { cadence: 'weekly' },
      'linkedin-page': { cadence: 'daily' },
    });

    expect((await getCadence(controller)).value.linkedin).toEqual({ cadence: 'weekly' });
  });

  it('keeps other settings responses unchanged', async () => {
    const stored = { custom: 'value' };
    const { controller } = makeController(stored);

    expect(await controller.getSetting('other.key')).toEqual({ key: 'other.key', value: stored });
  });

  it('still returns 404 for other missing settings', async () => {
    const { controller } = makeController(null);

    await expect(controller.getSetting('other.key')).rejects.toMatchObject({ status: 404 });
  });
});

function makeSaveAndGenerate(initial: Record<string, PlatformCadence> = {}) {
  let stored = structuredClone(initial);
  // Emulate JSON persistence while exercising the real SettingsService and both
  // controllers/services. No database or LLM endpoint is contacted.
  const settingsRepository = {
    getValue: vi.fn(async (key: string) => key === CADENCE_KEY ? structuredClone(stored) : null),
    set: vi.fn(async (key: string, value: Record<string, PlatformCadence>) => {
      if (key === CADENCE_KEY) stored = structuredClone(value);
    }),
  };
  const settingsService = new SettingsService(settingsRepository as any);
  const controller = new AdminSettingsController(
    settingsService,
    {} as any,
    {} as any,
    {} as any,
    new IntegrationManager()
  );
  const planRepository = {
    findManyByTaskId: vi.fn().mockResolvedValue([]),
    getConnectedPlatforms: vi.fn().mockResolvedValue(['linkedin-page']),
  };
  const aiseeClient = {
    getLatestAnalysisTree: vi.fn(async () => ({
      ok: true,
      task: {
        id: 'latest-task',
        userId: 'owner-1',
        productId: 'proj-1',
        status: 'completed',
        result: { summary: 'Usable analysis' },
        productSnapshot: { name: 'Product', keywords: [] },
      },
    })),
  };
  const creditService = {
    resolveOwnerUserId: vi.fn().mockResolvedValue('owner-1'),
    hasCredits: vi.fn().mockResolvedValue(true),
  };
  const openaiService = {
    generateStructuredText: vi.fn(async (_system: string, userPrompt: string) => {
      const payload = JSON.parse(userPrompt);
      return {
        data: {
          goal: { title: 'Goal', description: 'Plan description', targetScore: 70 },
          contentItems: [{
            contentId: 'content-1',
            utcDate: payload.range.startAt,
            themeKey: 'w1:foundations',
            themeTitle: 'Practical lessons',
            platforms: payload.platforms.map((platform: string, index: number) => ({
              id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
              platform,
              content: `Practical lessons for ${platform}`,
              thread: null,
              media: null,
              subreddit: null,
              flairLabel: null,
              titleTag: null,
              tags: null,
            })),
          }],
          engagePolicies: [],
          warnings: [],
        },
        usage: { usage: { total_tokens: 100 } },
      };
    }),
  };
  const service = new OperationPlanService(
    planRepository as any,
    aiseeClient as any,
    creditService as any,
    settingsService,
    openaiService as any
  );
  const generate = (taskId: string, platforms: string[] = ['x', 'linkedin-page', 'mastodon']) =>
    service.create('org-1', 'proj-1', {
      taskId,
      startAt: '2030-01-01T00:00:00.000Z',
      endAt: '2030-01-07T00:00:00.000Z',
      platforms,
    }, { dryRun: true });
  const payload = (index: number) => JSON.parse(openaiService.generateStructuredText.mock.calls[index][1]);
  return { controller, settingsRepository, generate, payload };
}

describe('Admin settings save to operation-plan generation', () => {
  it('applies the edited GET response after PUT to the actual generation prompt', async () => {
    const { controller, settingsRepository, generate, payload } = makeSaveAndGenerate();
    const response = await getCadence(controller);
    response.value.x = { cadence: '4 posts per week', citationWeight: 'high', notes: 'Threads count toward the total' };
    response.value.linkedin = { cadence: '2 posts per week', notes: 'Publish on Tuesdays and Thursdays' };
    response.value.mastodon = { cadence: '1 post per week', citationWeight: 'low' };

    expect(await controller.upsertSetting(CADENCE_KEY, { type: 'json', value: response.value })).toEqual({
      key: CADENCE_KEY,
      upserted: true,
    });
    expect(settingsRepository.set).toHaveBeenCalledWith(CADENCE_KEY, response.value, {
      type: 'json',
      description: undefined,
    });
    expect((await getCadence(controller)).value).toEqual(response.value);
    expect((await generate('task-1')).status).toBe('PREVIEW');

    expect(payload(0).platforms).toEqual(['x', 'linkedin', 'mastodon']);
    expect(payload(0).platformPlaybook).toEqual({
      x: response.value.x,
      linkedin: response.value.linkedin,
      mastodon: response.value.mastodon,
    });
  });

  it('reads subsequent saves without caching and restores defaults when an override is removed', async () => {
    const { controller, settingsRepository, generate, payload } = makeSaveAndGenerate({ x: { cadence: 'daily' } });
    await generate('task-1');
    expect(payload(0).platformPlaybook.x).toEqual({ cadence: 'daily' });

    await controller.upsertSetting(CADENCE_KEY, {
      type: 'json',
      value: { x: { cadence: '1 post per week', citationWeight: 'low', notes: 'Use a single case study' } },
    });
    await generate('task-2');
    expect(payload(1).platformPlaybook.x).toEqual({
      cadence: '1 post per week', citationWeight: 'low', notes: 'Use a single case study',
    });
    expect(payload(1).platformPlaybook.linkedin.cadence).toBe('3-4 posts per week');
    expect(payload(1).platformPlaybook.mastodon.cadence).toBe('2-3 posts per week');

    await controller.upsertSetting(CADENCE_KEY, { type: 'json', value: {} });
    await generate('task-3');
    expect(payload(2).platformPlaybook.x.cadence).toContain('1 post per weekday');
    expect(settingsRepository.getValue.mock.calls.filter(([key]) => key === CADENCE_KEY)).toHaveLength(3);
  });
});
