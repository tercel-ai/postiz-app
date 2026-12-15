import { describe, it, expect, vi, beforeEach } from 'vitest';

import { zodResponseFormat } from 'openai/helpers/zod';
import { OpenaiService } from '@gitroom/nestjs-libraries/openai/openai.service';
import { OperationPlanService } from '../operation-plan.service';

const X_PARAGRAPH_GUIDANCE = 'separate distinct points with one blank line (\\n\\n).';

function makePlan(overrides: Partial<any> = {}) {
  return {
    id: 'plan-1',
    organizationId: 'org-1',
    projectId: 'proj-1',
    taskId: 'task-1',
    campaignId: 'campaign-1',
    platforms: ['x'],
    status: 'READY',
    startsAt: new Date('2026-07-20T00:00:00.000Z'),
    endsAt: new Date('2026-07-21T00:00:00.000Z'), // 2-day range
    // Prisma @default(now()), so a real row always has one. Two production
    // paths dereference it — _generateAndBill (to record how long generation
    // took) and _estimateGenerationProgress (to report progress) — and both
    // threw when the fixture omitted it.
    createdAt: new Date('2026-07-20T00:00:00.000Z'),
    planPayload: {},
    ...overrides,
  };
}

function createMocks() {
  return {
    getById: vi.fn(),
    getPostsForPlan: vi.fn().mockResolvedValue([]),
    getSentRepliesInRange: vi.fn().mockResolvedValue([]),
    resolveKeywordTexts: vi.fn().mockResolvedValue([]),
  };
}

function createService(mocks: ReturnType<typeof createMocks>) {
  return new OperationPlanService(mocks as any);
}

// What lands in the persisted `errorMessage` (and therefore in front of the
// user): the validation/provider sentence only, never a stack or a raw object.
describe('OperationPlanService.failureReason', () => {
  it('takes the message out of a Nest HttpException', async () => {
    const { BadRequestException } = await import('@nestjs/common');
    expect(
      OperationPlanService.failureReason(
        new BadRequestException('Generated Engage policy for "x" has a dailyTargets date …')
      )
    ).toBe('Generated Engage policy for "x" has a dailyTargets date …');
  });

  it('serializes a structured HttpException body that carries no message', async () => {
    const { BadRequestException } = await import('@nestjs/common');
    expect(
      OperationPlanService.failureReason(
        new BadRequestException({ code: 'DURATION_EXCEEDS_MAX', maxDays: 30 })
      )
    ).toContain('DURATION_EXCEEDS_MAX');
  });

  it('takes a plain Error message and never its stack', () => {
    const error = new Error('provider 500');
    const reason = OperationPlanService.failureReason(error);
    expect(reason).toBe('provider 500');
    expect(reason).not.toContain('at ');
  });

  it('truncates a runaway message', () => {
    const reason = OperationPlanService.failureReason(new Error('x'.repeat(2000)));
    expect(reason.length).toBe(500);
    expect(reason.endsWith('…')).toBe(true);
  });

  it('falls back rather than returning an empty reason', () => {
    expect(OperationPlanService.failureReason(new Error(''))).toBe('Unknown error');
  });
});

describe('OperationPlanService.getOverview', () => {
  let mocks: ReturnType<typeof createMocks>;
  let service: OperationPlanService;

  beforeEach(() => {
    mocks = createMocks();
    service = createService(mocks);
  });

  // A failed plan must say WHY on the endpoint the page polls — status alone
  // leaves the reason stranded in a server log.
  it('surfaces the failure reason on a FAILED plan', async () => {
    mocks.getById.mockResolvedValue(
      makePlan({
        status: 'FAILED',
        errorCode: 'GENERATION_FAILED',
        errorMessage: 'Generated plan produced no content for requested platform(s): reddit',
      })
    );

    const result = await service.getOverview('org-1', 'plan-1');

    expect(result.status).toBe('FAILED');
    expect(result.errorCode).toBe('GENERATION_FAILED');
    expect(result.errorMessage).toContain('reddit');
  });

  it('reports no failure reason on a healthy plan', async () => {
    mocks.getById.mockResolvedValue(makePlan());

    const result = await service.getOverview('org-1', 'plan-1');

    expect(result.errorCode).toBeNull();
    expect(result.errorMessage).toBeNull();
  });

  it('returns empty engageStats when the plan has no engagePolicies', async () => {
    mocks.getById.mockResolvedValue(makePlan());

    const result = await service.getOverview('org-1', 'plan-1');

    expect(result.engageStats).toEqual({});
    expect(mocks.resolveKeywordTexts).not.toHaveBeenCalled();
    expect(mocks.getSentRepliesInRange).not.toHaveBeenCalled();
  });

  it('returns empty engageStats when every policy is disabled', async () => {
    mocks.getById.mockResolvedValue(
      makePlan({
        planPayload: {
          engagePolicies: [
            { platform: 'x', enabled: false, keywordTargets: { kw1: 5 } },
          ],
        },
      })
    );

    const result = await service.getOverview('org-1', 'plan-1');
    expect(result.engageStats).toEqual({});
  });

  it('builds a zero-filled day x keyword grid across [startsAt, endsAt] with explicit reply counts', async () => {
    mocks.getById.mockResolvedValue(
      makePlan({
        planPayload: {
          engagePolicies: [
            {
              platform: 'x',
              themeTitle: 'React positioning replies',
              enabled: true,
              keywordTargets: { 'kw-react': 5 },
            },
          ],
        },
      })
    );
    mocks.resolveKeywordTexts.mockResolvedValue([{ id: 'kw-react', keyword: 'react' }]);
    mocks.getSentRepliesInRange.mockResolvedValue([
      { post: { publishDate: new Date('2026-07-20T10:00:00.000Z') }, matchedKeywords: ['react'], opportunity: { platform: 'x' } },
      { post: { publishDate: new Date('2026-07-20T14:00:00.000Z') }, matchedKeywords: ['react', 'nextjs'], opportunity: { platform: 'x' } },
      { post: { publishDate: new Date('2026-07-21T02:00:00.000Z') }, matchedKeywords: ['react'], opportunity: { platform: 'x' } },
    ]);

    const result = await service.getOverview('org-1', 'plan-1');

    // Each day is an array with one entry per platform policy. The platform-level
    // actualReplies counts distinct replies (same unit as targetRepliesPerDay);
    // the keyword counts are per (reply × matched keyword) and may exceed it.
    expect(result.engageStats).toEqual({
      '2026-07-20': [
        {
          platform: 'x',
          themeTitle: 'React positioning replies',
          actualReplies: 2,
          keywords: [
            { keywordId: 'kw-react', keyword: 'react', actualReplies: 2, targetReplies: 5 },
          ],
        },
      ],
      '2026-07-21': [
        {
          platform: 'x',
          themeTitle: 'React positioning replies',
          actualReplies: 1,
          keywords: [
            { keywordId: 'kw-react', keyword: 'react', actualReplies: 1, targetReplies: 5 },
          ],
        },
      ],
    });
  });

  it('splits the same keyword per platform (x and reddit are separate entries, not summed)', async () => {
    mocks.getById.mockResolvedValue(
      makePlan({
        endsAt: new Date('2026-07-20T00:00:00.000Z'), // single-day range
        planPayload: {
          engagePolicies: [
            {
              platform: 'x',
              themeTitle: 'React replies on X',
              enabled: true,
              keywordTargets: { 'kw-react': 3 },
            },
            {
              platform: 'reddit',
              themeTitle: 'React replies on Reddit',
              enabled: true,
              keywordTargets: { 'kw-react': 2 },
            },
          ],
        },
      })
    );
    mocks.resolveKeywordTexts.mockResolvedValue([{ id: 'kw-react', keyword: 'react' }]);
    mocks.getSentRepliesInRange.mockResolvedValue([
      { post: { publishDate: new Date('2026-07-20T10:00:00.000Z') }, matchedKeywords: ['react'], opportunity: { platform: 'reddit' } },
    ]);

    const result = await service.getOverview('org-1', 'plan-1');

    // Two platform entries, each with its own target; the reddit reply counts
    // only toward the reddit entry.
    expect(result.engageStats['2026-07-20']).toEqual([
      {
        platform: 'x',
        themeTitle: 'React replies on X',
        actualReplies: 0,
        keywords: [{ keywordId: 'kw-react', keyword: 'react', actualReplies: 0, targetReplies: 3 }],
      },
      {
        platform: 'reddit',
        themeTitle: 'React replies on Reddit',
        actualReplies: 1,
        keywords: [{ keywordId: 'kw-react', keyword: 'react', actualReplies: 1, targetReplies: 2 }],
      },
    ]);
  });

  it('drops a keywordId that no longer resolves to an existing EngageKeyword', async () => {
    mocks.getById.mockResolvedValue(
      makePlan({
        endsAt: new Date('2026-07-20T00:00:00.000Z'),
        planPayload: {
          engagePolicies: [
            { platform: 'x', enabled: true, keywordTargets: { 'kw-deleted': 5 } },
          ],
        },
      })
    );
    mocks.resolveKeywordTexts.mockResolvedValue([]); // keyword no longer exists

    const result = await service.getOverview('org-1', 'plan-1');
    // Nothing left to report once every configured keywordId fails to
    // resolve — same "nothing to show" shape as no engagePolicies at all.
    expect(result.engageStats).toEqual({});
  });

  it('ignores a matched keyword in EngageSentReply that has no configured target', async () => {
    mocks.getById.mockResolvedValue(
      makePlan({
        endsAt: new Date('2026-07-20T00:00:00.000Z'),
        planPayload: {
          engagePolicies: [
            { platform: 'x', enabled: true, keywordTargets: { 'kw-react': 5 } },
          ],
        },
      })
    );
    mocks.resolveKeywordTexts.mockResolvedValue([{ id: 'kw-react', keyword: 'react' }]);
    mocks.getSentRepliesInRange.mockResolvedValue([
      { post: { publishDate: new Date('2026-07-20T10:00:00.000Z') }, matchedKeywords: ['untracked-keyword'], opportunity: { platform: 'x' } },
    ]);

    const result = await service.getOverview('org-1', 'plan-1');
    // The untracked keyword contributes nothing to the keyword grid, but the
    // reply itself still counts toward the platform-level total — that total is
    // keyword-independent, mirroring the send-time daily-target gate.
    expect(result.engageStats['2026-07-20']).toEqual([
      {
        platform: 'x',
        themeTitle: undefined,
        actualReplies: 1,
        keywords: [
          { keywordId: 'kw-react', keyword: 'react', actualReplies: 0, targetReplies: 5 },
        ],
      },
    ]);
  });

  it('passes the plan\'s own organizationId/projectId/date range to the reply query, not caller input', async () => {
    mocks.getById.mockResolvedValue(
      makePlan({
        endsAt: new Date('2026-07-20T00:00:00.000Z'),
        planPayload: {
          engagePolicies: [{ platform: 'x', enabled: true, keywordTargets: { 'kw-react': 5 } }],
        },
      })
    );
    mocks.resolveKeywordTexts.mockResolvedValue([{ id: 'kw-react', keyword: 'react' }]);

    await service.getOverview('org-1', 'plan-1');

    expect(mocks.getSentRepliesInRange).toHaveBeenCalledWith(
      'org-1',
      'proj-1',
      new Date('2026-07-20T00:00:00.000Z'),
      new Date('2026-07-20T00:00:00.000Z')
    );
  });

  it('composes plan + posts + engageStats into the overview shape', async () => {
    mocks.getById.mockResolvedValue(makePlan());
    mocks.getPostsForPlan.mockResolvedValue([{ id: 'post-1', parentPostId: null }]);

    const result = await service.getOverview('org-1', 'plan-1');

    expect(result.plan.id).toBe('plan-1');
    expect('contentItems' in result.plan).toBe(false);
    expect(result.posts).toEqual([{ id: 'post-1', parentPostId: null, thread: [] }]);
    expect(mocks.getPostsForPlan).toHaveBeenCalledWith('plan-1', 'org-1');
  });

  it('exposes a generating plan status at the overview top level for polling compatibility', async () => {
    mocks.getById.mockResolvedValue(makePlan({ status: 'GENERATING' }));

    const result = await service.getOverview('org-1', 'plan-1');

    expect(result.status).toBe('GENERATING');
    expect(result.plan.status).toBe('GENERATING');
  });

  it('nests thread follow-ups under their anchor post in publish order', async () => {
    mocks.getById.mockResolvedValue(makePlan());
    // Flat rows as returned by getPostsForPlan: an anchor + a 2-part thread
    // chained anchor <- part-1 <- part-2, plus a standalone post. Deliberately
    // unordered to prove nesting relies on the parentPostId chain, not row order.
    mocks.getPostsForPlan.mockResolvedValue([
      { id: 'anchor', parentPostId: null, content: 'main' },
      { id: 'part-2', parentPostId: 'part-1', content: 'reply 2' },
      { id: 'standalone', parentPostId: null, content: 'other' },
      { id: 'part-1', parentPostId: 'anchor', content: 'reply 1' },
    ]);

    const result = await service.getOverview('org-1', 'plan-1');

    expect(result.posts).toEqual([
      {
        id: 'anchor',
        parentPostId: null,
        content: 'main',
        thread: [
          { id: 'part-1', parentPostId: 'anchor', content: 'reply 1' },
          { id: 'part-2', parentPostId: 'part-1', content: 'reply 2' },
        ],
      },
      { id: 'standalone', parentPostId: null, content: 'other', thread: [] },
    ]);
  });

  it('keeps an orphan thread part as its own anchor when its parent is absent', async () => {
    mocks.getById.mockResolvedValue(makePlan());
    // The anchor was soft-deleted, so only the follow-up survives the query;
    // it must still surface rather than vanish.
    mocks.getPostsForPlan.mockResolvedValue([
      { id: 'orphan', parentPostId: 'deleted-anchor', content: 'reply' },
    ]);

    const result = await service.getOverview('org-1', 'plan-1');

    expect(result.posts).toEqual([
      { id: 'orphan', parentPostId: 'deleted-anchor', content: 'reply', thread: [] },
    ]);
  });

  it('returns empty engagePolicies/engageKeywords when the plan has no engagePolicies', async () => {
    mocks.getById.mockResolvedValue(makePlan());

    const result = await service.getOverview('org-1', 'plan-1');

    expect(result.engagePolicies).toEqual([]);
    expect(result.engageKeywords).toEqual([]);
  });

  it('re-keys engagePolicies.keywordTargets from keyword id to text and returns a flat engageKeywords list', async () => {
    mocks.getById.mockResolvedValue(
      makePlan({
        planPayload: {
          engagePolicies: [
            {
              platform: 'x',
              themeTitle: 'Helpful answers for GEO questions',
              enabled: true,
              targetRepliesPerDay: 5,
              dailyTargets: [
                { date: '2026-07-25', target: 3 },
                { date: '2026-07-26', target: 3 },
              ],
              keywordTargets: { 'kw-geo': 3, 'kw-ai-search': 2 },
            },
          ],
        },
      })
    );
    mocks.resolveKeywordTexts.mockResolvedValue([
      { id: 'kw-geo', keyword: 'geo' },
      { id: 'kw-ai-search', keyword: 'ai search' },
    ]);

    const result = await service.getOverview('org-1', 'plan-1');

    expect(result.engagePolicies).toEqual([
      {
        platform: 'x',
        themeTitle: 'Helpful answers for GEO questions',
        enabled: true,
        targetRepliesPerDay: 5,
        dailyTargets: [
          { date: '2026-07-25', target: 3 },
          { date: '2026-07-26', target: 3 },
        ],
        // keyword ids swapped for their text — no raw uuids leak to the API.
        keywordTargets: { geo: 3, 'ai search': 2 },
      },
    ]);
    expect(result.engageKeywords).toEqual(['geo', 'ai search']);
  });

  it('keeps a disabled policy in engagePolicies but drops keyword ids that no longer resolve', async () => {
    mocks.getById.mockResolvedValue(
      makePlan({
        planPayload: {
          engagePolicies: [
            {
              platform: 'x',
              enabled: false,
              keywordTargets: { 'kw-geo': 3, 'kw-deleted': 9 },
            },
          ],
        },
      })
    );
    mocks.resolveKeywordTexts.mockResolvedValue([{ id: 'kw-geo', keyword: 'geo' }]);

    const result = await service.getOverview('org-1', 'plan-1');

    expect(result.engagePolicies).toEqual([
      {
        platform: 'x',
        themeTitle: undefined,
        enabled: false,
        targetRepliesPerDay: undefined,
        dailyTargets: undefined,
        keywordTargets: { geo: 3 }, // kw-deleted dropped
      },
    ]);
    expect(result.engageKeywords).toEqual(['geo']);
  });
});

describe('OperationPlanService.create', () => {
  function createGenerationDependencies(generatedPlan: any) {
    // Real generation always returns a `goal` (schema-enforced); tests mock
    // past the schema, so default one in unless the fixture provides its own.
    generatedPlan = {
      goal: { title: 'Goal', description: 'Desc', targetScore: 70 },
      ...generatedPlan,
    };
    const basePlan = {
      ...makePlan(),
      updatedAt: new Date(),
      startsAt: new Date('2030-01-01T00:00:00.000Z'),
      endsAt: new Date('2030-01-02T00:00:00.000Z'),
      generatorVersion: 'operation-plan-v1',
      sourceTaskVersion: 'v1',
      billingTransactionId: null,
      creditAmount: null,
      errorCode: null,
      planPayload: {
        ...generatedPlan,
        campaignId: 'campaign-1',
        generatorVersion: 'operation-plan-v1',
        durationDays: 2,
      },
    };
    // Simulate the row returned by the transactional admission.
    let persistedPayload = basePlan.planPayload;
    const generatingStub = {
      ...basePlan,
      updatedAt: new Date(),
      status: 'GENERATING',
      planPayload: {},
      data: {},
    };
    const repo = {
      getConnectedPlatforms: vi.fn().mockResolvedValue(['x']),
      findManyByTaskId: vi.fn().mockResolvedValue([]),
      findStuckGenerating: vi.fn().mockResolvedValue([]),
      findStaleReadyPlans: vi.fn().mockResolvedValue([]),
      findPendingRedditPlanSchedule: vi.fn().mockResolvedValue([]),
      settleRedditPlanSchedule: vi.fn(),
      countPostsForPlan: vi.fn().mockResolvedValue(0),
      countDraftPostsForPlan: vi.fn().mockResolvedValue(0),
      create: vi.fn().mockResolvedValue({ plan: generatingStub, created: true }),
      claimStage: vi.fn().mockResolvedValue(new Date()),
      getById: vi.fn().mockResolvedValue(generatingStub),
      completeGeneration: vi.fn(async (_id: string, fields: any, _version: Date) => {
        persistedPayload = fields.planPayload;
        return { ...basePlan, ...fields };
      }),
      updateStatus: vi.fn(async (_id: string, fields: any, _version?: Date) => ({
        ...basePlan, ...fields, planPayload: persistedPayload,
      })),
      materializePlanPosts: vi.fn().mockResolvedValue(undefined),
    };
    const analysis = {
      ok: true,
      task: {
        id: 'task-1',
        userId: 'owner-1',
        productId: 'proj-1',
        status: 'completed',
        result: { summary: 'usable' },
        productSnapshot: { name: 'Product', keywords: ['snapshot-kw-1', 'snapshot-kw-2'] },
        version: 'v1',
      },
    };
    const aiseeClient = {
      getTaskDetail: vi.fn().mockResolvedValue(analysis),
      getLatestAnalysisTree: vi.fn().mockResolvedValue(analysis),
      notifyOperationPlanStatus: vi.fn(),
    };
    const creditService = {
      resolveOwnerUserId: vi.fn().mockResolvedValue('owner-1'),
      hasCredits: vi.fn().mockResolvedValue(true),
      deductUsageAndConfirm: vi.fn().mockResolvedValue({
        deduction: { success: true, transactionId: 'txn-1' },
        costItems: [{ amount: '1.250000' }],
      }),
    };
    const openaiService = {
      // The coverage validation requires at least one post per REQUESTED
      // platform, and most flow tests don't care about content. When a fixture
      // passes no contentItems, synthesize one minimal in-range post per
      // requested platform (read back from the generation prompt payload) so
      // those tests keep exercising their own concern. A fixture that DOES
      // provide contentItems is returned verbatim — coverage tests included.
      generateStructuredText: vi.fn(async (_system: string, userPrompt: string) => {
        let data = generatedPlan;
        if (!generatedPlan.contentItems?.length) {
          const payload = JSON.parse(userPrompt);
          const requested: string[] = Array.isArray(payload.platforms) ? payload.platforms : [];
          data = {
            ...generatedPlan,
            contentItems: requested.map((platform, index) => ({
              contentId: `coverage-${platform}`,
              utcDate: payload.range.startAt,
              themeKey: 'w1:coverage',
              themeTitle: `Coverage ${platform}`,
              platforms: [
                {
                  id: `00000000-0000-4000-8000-c0be${String(index).padStart(8, '0')}`,
                  platform,
                  content: `Coverage post for ${platform}`,
                  subreddit: null,
                  flairLabel: null,
                  titleTag: null,
                  tags: null,
                  media: null,
                  thread: null,
                },
              ],
            })),
          };
        }
        return { data, usage: { usage: { total_tokens: 100 } } };
      }),
      // Default identity: only exercised when OPERATION_SHRINK_MODEL is set.
      // Returns the { post, usage } shape so shrink tokens can be accumulated.
      shrinkToLimit: vi.fn(async (content: string) => ({
        post: content,
        usage: { usage: { total_tokens: 5 } },
      })),
    };
    const engageRepository = {
      // Default: echo each keyword text to a synthetic id ("GEO" -> "id-GEO").
      resolveOrCreateKeywordIds: vi.fn(async (_org: string, _proj: string, texts: string[]) =>
        Object.fromEntries(texts.map((t) => [t, `id-${t}`]))
      ),
      // Reddit target resolution reads the project's monitored channels.
      // Returning one puts the resolver on its Tier-1 path, which KEEPS a
      // curated channel whose probe is unreachable ("trust the curation") —
      // so these tests resolve a Reddit target without depending on the real
      // reddit.com probe that resolveRedditTargets otherwise performs. An empty
      // list would take Tier 2, where an unreachable probe drops the post and
      // silently removes it from the plan.
      listMonitoredChannels: vi.fn().mockResolvedValue([
        {
          channelId: 'webdev',
          channelName: 'r/webdev',
          audienceSize: 100,
          enabled: true,
        },
      ]),
      // Capability lookups are optional enrichment and the resolver already
      // degrades on a throw, but stub it so these tests do not depend on that
      // rescue path.
      getRedditChannelCapability: vi.fn().mockResolvedValue({}),
      addMonitoredChannel: vi.fn().mockResolvedValue({}),
      getOrCreateConfig: vi.fn().mockResolvedValue({ id: 'config-1' }),
    };
    // Per-key settings mock. Default: every operation_plan.* key unset, so the
    // service falls back to its built-in defaults (max 30 days, no allowlist).
    const settingsService = {
      get: vi.fn(async (_key: string) => undefined as unknown),
      set: vi.fn(async () => undefined),
    };
    const service = new OperationPlanService(
      repo as any,
      aiseeClient as any,
      creditService as any,
      settingsService as any,
      openaiService as any,
      engageRepository as any
    );
    // Reddit target resolution runs for real inside generation, and its probe
    // reaches reddit.com. Override only the TRANSPORT — tiering, validation and
    // flair resolution still execute — so these tests neither depend on the
    // network nor pay its latency. Without this the file passed alone and timed
    // out under full-suite load on a host that cannot reach reddit.com.
    const redditFetchPublic = vi.fn(async () => ({
      ok: false,
      status: 503,
      text: async () => '',
    }));
    (service as any).redditResolverDeps = (organizationId: string) => ({
      log: () => undefined,
      getCapability: (subreddit: string) =>
        engageRepository.getRedditChannelCapability(organizationId, subreddit),
      fetchPublic: redditFetchPublic,
    });

    return { repo, creditService, openaiService, engageRepository, aiseeClient, settingsService, service, redditFetchPublic };
  }

  // create() (real path) spawns _generateAndBill fire-and-forget and returns the
  // GENERATING stub immediately. Spying on it (spyOn calls the original through)
  // lets a test await the SAME background promise so assertions observe the final
  // persisted state. `background` is undefined on the dry-run/idempotency paths,
  // where no background job is spawned.
  async function createAndSettle(
    service: OperationPlanService,
    input: any,
    options?: { dryRun?: boolean; renewedFrom?: string }
  ) {
    const spy = vi.spyOn(service as any, '_generateAndBill');
    const result = await service.create('org-1', 'proj-1', input, options);
    const background = spy.mock.results[0]?.value as Promise<void> | undefined;
    return { result, background };
  }

  it('rejects experimental account selection before task lookup, generation, billing or persistence', async () => {
    const { service, repo, aiseeClient, creditService, openaiService } = createGenerationDependencies({});
    const input = { taskId: 'task-1', startAt: '2030-01-01T00:00:00.000Z', endAt: '2030-01-02T00:00:00.000Z', platforms: ['x'], executionRoutes: { x: { POST: { integrationId: 'account' } } } };
    for (const options of [{}, { dryRun: true }]) {
      await expect(service.create('org-1', 'proj-1', input, options)).rejects.toMatchObject({
        status: 400, response: { code: 'PLAN_ACCOUNT_SELECTION_MOVED' },
      });
    }
    expect(aiseeClient.getLatestAnalysisTree).not.toHaveBeenCalled();
    expect(aiseeClient.getTaskDetail).not.toHaveBeenCalled();
    expect(repo.create).not.toHaveBeenCalled();
    expect(creditService.hasCredits).not.toHaveBeenCalled();
    expect(openaiService.generateStructuredText).not.toHaveBeenCalled();
  });
  it('retains historical account snapshots when returning an existing plan without new selection input', async () => {
    const { service, repo, creditService, openaiService } = createGenerationDependencies({});
    const existing = makePlan({ startsAt: new Date('2030-01-01T00:00:00.000Z'), endsAt: new Date('2030-01-02T00:00:00.000Z'), executionRevision: 2, executionRoutes: { version: 1, platforms: {} } });
    repo.findManyByTaskId.mockResolvedValue([existing]);
    const result = await service.create('org-1', 'proj-1', { taskId: 'task-1', startAt: '2030-01-01T00:00:00.000Z', endAt: '2030-01-02T00:00:00.000Z', platforms: ['x'] });
    expect(result).toMatchObject({ id: 'plan-1', executionRevision: 2, executionRoutes: existing.executionRoutes });
    expect(repo.create).not.toHaveBeenCalled();
    expect(creditService.hasCredits).not.toHaveBeenCalled();
    expect(openaiService.generateStructuredText).not.toHaveBeenCalled();
  });
  it('persists a GENERATING stub and returns immediately, then generates + bills in the background (BILLING_PENDING -> READY + materialize)', async () => {
    const { repo, creditService, service } = createGenerationDependencies({
      contentItems: [],
      engagePolicies: [],
      warnings: [],
    });

    const { result, background } = await createAndSettle(service, {
      taskId: 'task-1',
      startAt: '2030-01-01T00:00:00.000Z',
      endAt: '2030-01-02T00:00:00.000Z',
      platforms: ['x'],
    });

    // The row is persisted as GENERATING with stub payloads, and returned right
    // away — billing has NOT happened by the time create() resolves.
    expect(repo.create).toHaveBeenCalledWith(expect.objectContaining({
      organizationId: 'org-1',
      projectId: 'proj-1',
      status: 'GENERATING',
      planPayload: { inputKeywords: expect.any(Array) },
      data: {},
    }), undefined);
    expect(result.status).toBe('GENERATING');
    expect(result.id).toBe('plan-1');
    expect(creditService.deductUsageAndConfirm).not.toHaveBeenCalled();

    // Drive the background job to completion.
    await background;

    // It fills the stub in (-> BILLING_PENDING), bills, then marks READY and
    // materializes — the create() row is UPDATED, never a second create().
    expect(repo.create).toHaveBeenCalledTimes(1);
    expect(repo.completeGeneration).toHaveBeenCalledWith(
      'plan-1',
      expect.objectContaining({ status: 'BILLING_PENDING' }), expect.any(Date)
    );
    expect(repo.completeGeneration.mock.invocationCallOrder[0]).toBeLessThan(
      creditService.deductUsageAndConfirm.mock.invocationCallOrder[0]
    );
    expect(repo.updateStatus).toHaveBeenCalledWith(
      'plan-1',
      expect.objectContaining({ status: 'READY', billingTransactionId: 'txn-1' }), expect.any(Date)
    );
    expect(repo.materializePlanPosts).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'plan-1', status: 'READY' }),
      // The helper synthesizes one coverage post per requested platform when
      // the fixture provides none (coverage validation requires it).
      expect.objectContaining({
        contentItems: [expect.objectContaining({ contentId: 'coverage-x' })],
      }),
      expect.any(Number)
    );
  });

  // A rejected deduction is the most likely terminal failure, and its `error`
  // comes straight off the billing client. For a non-2xx that string is
  // `HTTP <status>: <entire upstream body>` — an HTML error page or a remote
  // traceback — which must not be persisted to, or polled back out of, a
  // user-visible field.
  it('collapses an HTTP-shaped billing error instead of storing the upstream body', async () => {
    const { repo, creditService, service } = createGenerationDependencies({
      contentItems: [],
      engagePolicies: [],
      warnings: [],
    });
    creditService.deductUsageAndConfirm.mockResolvedValue({
      deduction: {
        success: false,
        error: `HTTP 502: <!DOCTYPE html><html><head><title>502 Bad Gateway</title></head>${'x'.repeat(4000)}`,
      },
      costItems: [{ amount: '1.250000' }],
    });

    const { background } = await createAndSettle(service, {
      taskId: 'task-1',
      startAt: '2030-01-01T00:00:00.000Z',
      endAt: '2030-01-02T00:00:00.000Z',
      platforms: ['x'],
    });
    await background;

    const billingFailed = repo.updateStatus.mock.calls.find(
      ([, data]: any) => data.status === 'BILLING_FAILED'
    );
    expect(billingFailed).toBeDefined();
    expect(billingFailed[1].errorMessage).toBe(
      'Credit deduction failed (billing service returned HTTP 502)'
    );
    expect(billingFailed[1].errorMessage).not.toContain('DOCTYPE');
    expect(repo.materializePlanPosts).not.toHaveBeenCalled();
  });

  // A business message from the orchestrator is what the user actually needs;
  // it is kept, only capped.
  it('keeps a non-HTTP billing error, capped at the shared ceiling', async () => {
    const { repo, creditService, service } = createGenerationDependencies({
      contentItems: [],
      engagePolicies: [],
      warnings: [],
    });
    creditService.deductUsageAndConfirm.mockResolvedValue({
      deduction: { success: false, error: 'Insufficient credits' },
      costItems: [{ amount: '1.250000' }],
    });

    const { background } = await createAndSettle(service, {
      taskId: 'task-1',
      startAt: '2030-01-01T00:00:00.000Z',
      endAt: '2030-01-02T00:00:00.000Z',
      platforms: ['x'],
    });
    await background;

    const billingFailed = repo.updateStatus.mock.calls.find(
      ([, data]: any) => data.status === 'BILLING_FAILED'
    );
    expect(billingFailed[1]).toMatchObject({
      errorCode: 'CREDIT_DEDUCTION_FAILED',
      errorMessage: 'Insufficient credits',
    });
  });

  it('marks the plan FAILED (GENERATION_FAILED) and does not bill when generation fails', async () => {
    const { repo, creditService, openaiService, aiseeClient, service } = createGenerationDependencies({
      contentItems: [],
      engagePolicies: [],
      warnings: [],
    });
    openaiService.generateStructuredText.mockRejectedValue(new Error('provider 500'));

    const { result, background } = await createAndSettle(service, {
      taskId: 'task-1',
      startAt: '2030-01-01T00:00:00.000Z',
      endAt: '2030-01-02T00:00:00.000Z',
      platforms: ['x'],
    });

    // The request is still accepted — the failure surfaces on the row, not the
    // response — and the background job never throws out.
    expect(result.status).toBe('GENERATING');
    await expect(background).resolves.toBeUndefined();

    expect(repo.updateStatus).toHaveBeenCalledWith('plan-1', {
      status: 'FAILED',
      errorCode: 'GENERATION_FAILED',
      // The reason is persisted, not just the status — the plan page polls
      // getOverview and would otherwise only be able to say "failed".
      errorMessage: 'provider 500',
    }, expect.any(Date));
    expect(repo.completeGeneration).not.toHaveBeenCalled();
    expect(creditService.deductUsageAndConfirm).not.toHaveBeenCalled();
    expect(repo.materializePlanPosts).not.toHaveBeenCalled();
    // Generation failure never bills, so Aisee is notified directly (no billing
    // confirm callback fires on this path).
    expect(aiseeClient.notifyOperationPlanStatus).toHaveBeenCalledWith(
      'proj-1',
      'plan-1',
      'failed'
    );
  });

  it('caps an over-long generated thread to MAX_THREAD_PARTS before persisting', async () => {
    const part = (n: number) => ({
      id: `2222222${n}-2222-4222-8222-222222222222`,
      content: `Reply ${n}`,
      media: null,
    });
    const { repo, service } = createGenerationDependencies({
      goal: { title: 'g', description: 'd', targetScore: 60 },
      contentItems: [
        {
          contentId: 'D01',
          utcDate: '2030-01-01T00:00:00.000Z',
          themeKey: 'k',
          themeTitle: 'T',
          platforms: [
            {
              id: '11111111-1111-4111-8111-111111111111',
              platform: 'x',
              content: 'Anchor',
              media: null,
              // Five follow-up parts — over the default max of 3.
              thread: [part(1), part(2), part(3), part(4), part(5)],
            },
          ],
        },
      ],
      engagePolicies: [],
      warnings: [],
    });

    const { background } = await createAndSettle(service, {
      taskId: 'task-1',
      startAt: '2030-01-01T00:00:00.000Z',
      endAt: '2030-01-02T00:00:00.000Z',
      platforms: ['x'],
    });
    await background;

    const persisted = repo.completeGeneration.mock.calls[0][1].planPayload;
    const thread = persisted.contentItems[0].platforms[0].thread;
    // Truncated to the first 3 parts, order preserved; the anchor is untouched.
    expect(thread).toHaveLength(3);
    expect(thread.map((t: any) => t.content)).toEqual(['Reply 1', 'Reply 2', 'Reply 3']);
    expect(persisted.contentItems[0].platforms[0].content).toBe('Anchor');
  });

  it('honours a Settings-configured thread cap (operation_plan.max_thread_parts)', async () => {
    const part = (n: number) => ({
      id: `2222222${n}-2222-4222-8222-222222222222`,
      content: `Reply ${n}`,
      media: null,
    });
    const { repo, settingsService, service } = createGenerationDependencies({
      goal: { title: 'g', description: 'd', targetScore: 60 },
      contentItems: [
        {
          contentId: 'D01',
          utcDate: '2030-01-01T00:00:00.000Z',
          themeKey: 'k',
          themeTitle: 'T',
          platforms: [
            {
              id: '11111111-1111-4111-8111-111111111111',
              platform: 'x',
              content: 'Anchor',
              media: null,
              thread: [part(1), part(2), part(3)],
            },
          ],
        },
      ],
      engagePolicies: [],
      warnings: [],
    });
    // Admin lowered the cap to 1 follow-up part.
    settingsService.get.mockImplementation(async (key: string) =>
      key === 'operation_plan.max_thread_parts' ? 1 : undefined
    );

    const { background } = await createAndSettle(service, {
      taskId: 'task-1',
      startAt: '2030-01-01T00:00:00.000Z',
      endAt: '2030-01-02T00:00:00.000Z',
      platforms: ['x'],
    });
    await background;

    const persisted = repo.completeGeneration.mock.calls[0][1].planPayload;
    const thread = persisted.contentItems[0].platforms[0].thread;
    expect(thread).toHaveLength(1);
    expect(thread[0].content).toBe('Reply 1');
  });

  it('requires post ids, display theme titles, and executable keyword targets in the generation contract', async () => {
    const generatedPlan = {
      goal: { title: 'GEO push', description: 'Close the weakest gaps', targetScore: 72 },
      contentItems: [
        {
          contentId: 'D01',
          utcDate: '2030-01-01T00:00:00.000Z',
          themeKey: 'positioning',
          themeTitle: 'AI search positioning',
          platforms: [
            {
              id: '11111111-1111-4111-8111-111111111111',
              platform: 'x',
              content: 'Publish-ready content',
              // Required-but-nullable: OpenAI structured outputs forbids bare
              // `.optional()`, so "no media" / "no thread" are explicit nulls.
              media: null,
              thread: null,
              // Reddit-only target; null on every non-reddit platform entry.
              subreddit: null,
              // Reddit-only community filing rules (post flair label + the
              // bracketed title tag some subreddits require); null elsewhere.
              flairLabel: null,
              titleTag: null,
              // Dev.to-only topic tags; null on every non-devto platform entry.
              tags: null,
            },
          ],
        },
      ],
      engagePolicies: [
        {
          platform: 'x',
          themeTitle: 'Helpful GEO answers',
          // Within x's 4/day ceiling (OPERATION_PLAN_REPLY_VOLUME), so this fixture
          // exercises the schema rather than the clamp.
          targetRepliesPerDay: 4,
          // A LIST (not a Record) — OpenAI structured outputs forbids dynamic keys.
          keywordTargets: [
            { keyword: 'kw-geo', target: 2 },
            { keyword: 'kw-ai-search', target: 2 },
          ],
          // Required (may be empty): per-day overrides keyed by concrete date.
          dailyTargets: [{ date: '2030-01-02', target: 2 }],
          enabled: true,
        },
      ],
      warnings: [],
    };
    const { openaiService, service } = createGenerationDependencies(generatedPlan);

    await service.create('org-1', 'proj-1', {
      taskId: 'task-1',
      startAt: '2030-01-01T00:00:00.000Z',
      endAt: '2030-01-02T00:00:00.000Z',
      platforms: ['x'],
    });

    const schema = openaiService.generateStructuredText.mock.calls[0][2];
    expect(schema.safeParse(generatedPlan).success).toBe(true);
    // A platform entry may carry an optional native thread: an ordered list of
    // follow-up posts, each with its own UUID id and required-but-nullable media.
    expect(schema.safeParse({
      ...generatedPlan,
      contentItems: [
        {
          ...generatedPlan.contentItems[0],
          platforms: [
            {
              ...generatedPlan.contentItems[0].platforms[0],
              thread: [
                { id: '33333333-3333-4333-8333-333333333333', content: 'Reply 2', media: null },
              ],
            },
          ],
        },
      ],
    }).success).toBe(true);
    expect(schema.safeParse({
      ...generatedPlan,
      engagePolicies: [
        {
          ...generatedPlan.engagePolicies[0],
          dailyHardCap: 8,
          keywords: ['GEO', 'AI search'],
        },
      ],
    }).success).toBe(false);
    expect(schema.safeParse({
      contentItems: [
        {
          contentId: 'D01-x',
          utcDate: '2030-01-01T00:00:00.000Z',
          themeKey: 'positioning',
          platforms: generatedPlan.contentItems[0].platforms,
        },
      ],
      engagePolicies: [
        {
          platform: 'x',
          minimumRepliesPerDay: 2,
          targetRepliesPerDay: 5,
          dailyHardCap: 8,
          keywords: ['GEO', 'AI search'],
          enabled: true,
        },
      ],
      warnings: [],
    }).success).toBe(false);
    expect(schema.safeParse({
      ...generatedPlan,
      contentItems: [
        {
          ...generatedPlan.contentItems[0],
          platforms: [
            {
              platform: 'x',
              content: 'Publish-ready content',
            },
          ],
        },
      ],
    }).success).toBe(false);
  });

  it('does not swallow post materialization failures inside the background job (rejects out of _generateAndBill after billing succeeds)', async () => {
    const { repo, service } = createGenerationDependencies({
      contentItems: [],
      engagePolicies: [],
      warnings: [],
    });
    repo.materializePlanPosts.mockRejectedValue(new Error('post id conflict'));

    const { result, background } = await createAndSettle(service, {
      taskId: 'task-1',
      startAt: '2030-01-01T00:00:00.000Z',
      endAt: '2030-01-02T00:00:00.000Z',
      platforms: ['x'],
    });

    // create() itself still resolves (the failure is off the request path), but
    // the background job must surface it rather than swallow it — billing already
    // succeeded and the plan is READY, so a materialization failure is a real bug.
    expect(result.status).toBe('GENERATING');
    await expect(background).rejects.toThrow('post id conflict');
  });

  it('dryRun returns the generated preview and does NOT persist, bill, or materialize anything', async () => {
    const { repo, creditService, service } = createGenerationDependencies({
      contentItems: [],
      engagePolicies: [],
      warnings: ['heads up'],
    });

    const result = await service.create('org-1', 'proj-1', {
      taskId: 'task-1',
      startAt: '2030-01-01T00:00:00.000Z',
      endAt: '2030-01-02T00:00:00.000Z',
      platforms: ['x'],
    }, { dryRun: true });

    // Zero side effects — the whole point of the preview.
    expect(repo.create).not.toHaveBeenCalled();
    expect(repo.updateStatus).not.toHaveBeenCalled();
    expect(repo.materializePlanPosts).not.toHaveBeenCalled();
    expect(creditService.deductUsageAndConfirm).not.toHaveBeenCalled();
    // Returns the generated plan, marked as a non-persisted preview.
    expect(result.dryRun).toBe(true);
    expect(result.id).toBeNull();
    expect(result.status).toBe('PREVIEW');
    expect(result.durationDays).toBe(2);
    expect(result.warnings).toEqual(['heads up']);
    // _sumUsages normalizes to the full token shape (only the main generation
    // usage here — no shrink fired in this dry-run).
    expect(result.estimatedUsage).toEqual({
      usage: {
        prompt_tokens: 0,
        completion_tokens: 0,
        total_tokens: 100,
        cached_prompt_tokens: 0,
      },
    });
  });

  // Generation keeps the canonical platform; enqueue selects the authorized actor.
  describe('dryRun linkedin preview resolution', () => {
    const linkedinFixture = {
      contentItems: [
        {
          contentId: 'D01',
          utcDate: '2030-01-01T00:00:00.000Z',
          themeKey: 'x',
          themeTitle: 'x',
          platforms: [
            { id: '11111111-1111-4111-8111-111111111111', platform: 'linkedin', content: 'c' },
          ],
        },
      ],
      engagePolicies: [],
      warnings: [],
    };

    it('keeps canonical linkedin regardless of which integrations are connected', async () => {
      // Generation/enqueue selects the actor later; connectivity is irrelevant
      // here, so the service must not consult it at all.
      const { repo, service } = createGenerationDependencies(linkedinFixture);

      const result = await service.create('org-1', 'proj-1', {
        taskId: 'task-1',
        startAt: '2030-01-01T00:00:00.000Z',
        endAt: '2030-01-02T00:00:00.000Z',
        platforms: ['linkedin'],
      }, { dryRun: true });

      expect(result.contentItems[0].platforms[0].platform).toBe('linkedin');
      expect(repo.getConnectedPlatforms).not.toHaveBeenCalled();
    });
  });

  it('dryRun still enforces the generation contract (invalid plan rejected, still writes nothing)', async () => {
    // utcDate outside [start,end] must be rejected by _validateGeneratedPlan
    // even on the preview path.
    const { repo, service } = createGenerationDependencies({
      contentItems: [
        {
          contentId: 'D01',
          utcDate: '2999-01-01T00:00:00.000Z',
          themeKey: 'x',
          themeTitle: 'x',
          platforms: [
            { id: '11111111-1111-4111-8111-111111111111', platform: 'x', content: 'c' },
          ],
        },
      ],
      engagePolicies: [],
      warnings: [],
    });

    await expect(service.create('org-1', 'proj-1', {
      taskId: 'task-1',
      startAt: '2030-01-01T00:00:00.000Z',
      endAt: '2030-01-02T00:00:00.000Z',
      platforms: ['x'],
    }, { dryRun: true })).rejects.toThrow();
    expect(repo.create).not.toHaveBeenCalled();
  });

  // Regression guard for OpenAI Structured Outputs compatibility. Every other
  // test mocks generateStructuredText, so none of them convert the schema the
  // way the real call does — both bugs below only surfaced as a provider 400:
  //   1. a bare `.optional()` → zodResponseFormat throws locally;
  //   2. an unsupported string `format` (e.g. `.url()` → "uri") → the provider
  //      rejects with `invalid_json_schema`, which NOTHING local catches.
  it('generation schema is OpenAI structured-outputs compatible (converts, and uses only supported string formats)', async () => {
    const { openaiService, service } = createGenerationDependencies({
      contentItems: [],
      engagePolicies: [],
      warnings: [],
    });

    await service.create('org-1', 'proj-1', {
      taskId: 'task-1',
      startAt: '2030-01-01T00:00:00.000Z',
      endAt: '2030-01-02T00:00:00.000Z',
      platforms: ['x'],
    });

    const schema = openaiService.generateStructuredText.mock.calls[0][2];

    // (1) must convert without throwing.
    let responseFormat: any;
    expect(() => {
      responseFormat = zodResponseFormat(schema, 'operation_plan');
    }).not.toThrow();

    // (2) every `format` must be one OpenAI accepts, and every object must be
    //     closed (additionalProperties:false) with `required` listing ALL keys
    //     — i.e. no dynamic-key maps (z.record) anywhere.
    const SUPPORTED_FORMATS = new Set([
      'date-time', 'time', 'date', 'duration',
      'email', 'hostname', 'ipv4', 'ipv6', 'uuid',
    ]);
    const offenders: string[] = [];
    const walk = (node: any, path: string) => {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) {
        node.forEach((child, i) => walk(child, `${path}[${i}]`));
        return;
      }
      if (typeof node.format === 'string' && !SUPPORTED_FORMATS.has(node.format)) {
        offenders.push(`${path}.format="${node.format}"`);
      }
      if (node.type === 'object') {
        if (node.additionalProperties !== false) {
          offenders.push(`${path}: additionalProperties must be false (dynamic-key map?)`);
        }
        const props = Object.keys(node.properties ?? {});
        const required = new Set(node.required ?? []);
        const missing = props.filter((p) => !required.has(p));
        if (missing.length) {
          offenders.push(`${path}: not in required: ${missing.join(',')}`);
        }
      }
      for (const [key, child] of Object.entries(node)) walk(child, `${path}.${key}`);
    };
    walk(responseFormat.json_schema.schema, 'schema');

    expect(offenders).toEqual([]);
  });

  // Live generation produced 20/20 "tweets" of 315-439 weighted chars — every
  // one unpublishable on X. Without this gate the plan would persist DRAFT
  // Posts doomed to fail at release time. _validateGeneratedPlan runs in the
  // shared generation step, so the preview (dryRun) path enforces it
  // synchronously — the deterministic way to assert the exact rejection message.
  it('trims generated content over the platform ceiling instead of failing the plan (X weighted)', async () => {
    const longTweet = 'a'.repeat(281);
    const { service } = createGenerationDependencies({
      contentItems: [
        {
          contentId: 'D01',
          utcDate: '2030-01-01T00:00:00.000Z',
          themeKey: 'k',
          themeTitle: 't',
          platforms: [
            {
              id: '11111111-1111-4111-8111-111111111111',
              platform: 'x',
              content: longTweet,
              media: null,
            },
          ],
        },
      ],
      engagePolicies: [],
      warnings: [],
    });

    // Not rejected: the over-budget post is trimmed to fit rather than throwing
    // away the whole generation.
    const result = await service.create('org-1', 'proj-1', {
      taskId: 'task-1',
      startAt: '2030-01-01T00:00:00.000Z',
      endAt: '2030-01-02T00:00:00.000Z',
      platforms: ['x'],
    }, { dryRun: true });

    const trimmed = result.contentItems[0].platforms[0].content;
    // 281 plain-ASCII chars weigh 281 (> 280); trimmed to within the 280 ceiling
    // (twitter-text's valid cut point, ~279-280) and shorter than the original.
    expect(trimmed.length).toBeLessThanOrEqual(280);
    expect(trimmed.length).toBeGreaterThan(270);
    expect(trimmed.length).toBeLessThan(longTweet.length);
  });

  it('trims to a word boundary and never mid-word when over the ceiling', async () => {
    // 47 words of "lorem " = 282 chars incl. trailing space; over 280.
    const longTweet = ('lorem '.repeat(47)).trim();
    const { service } = createGenerationDependencies({
      contentItems: [
        {
          contentId: 'D01',
          utcDate: '2030-01-01T00:00:00.000Z',
          themeKey: 'k',
          themeTitle: 't',
          platforms: [
            {
              id: '11111111-1111-4111-8111-111111111111',
              platform: 'x',
              content: longTweet,
              media: null,
            },
          ],
        },
      ],
      engagePolicies: [],
      warnings: [],
    });

    const result = await service.create('org-1', 'proj-1', {
      taskId: 'task-1',
      startAt: '2030-01-01T00:00:00.000Z',
      endAt: '2030-01-02T00:00:00.000Z',
      platforms: ['x'],
    }, { dryRun: true });

    const trimmed = result.contentItems[0].platforms[0].content;
    expect(trimmed.length).toBeLessThanOrEqual(280);
    // Ends on a complete word (no trailing partial token / whitespace).
    expect(trimmed).toBe(trimmed.trimEnd());
    expect(trimmed.endsWith('lorem')).toBe(true);
  });

  it('uses the X paragraph rule and soft budget when shortening an anchor and follow-up', async () => {
    vi.stubEnv('OPERATION_SHRINK_MODEL', 'anthropic/claude-haiku-4.5');
    try {
      const { openaiService, service } = createGenerationDependencies({
        contentItems: [
          {
            contentId: 'D01',
            utcDate: '2030-01-01T00:00:00.000Z',
            themeKey: 'k',
            themeTitle: 't',
            platforms: [
              {
                id: '11111111-1111-4111-8111-111111111111',
                platform: 'x',
                content: 'a'.repeat(300),
                media: null,
                thread: [
                  { id: '22222222-2222-4222-8222-222222222222', content: 'b'.repeat(300), media: null },
                ],
              },
            ],
          },
        ],
        engagePolicies: [],
        warnings: [],
      });
      // Exercise the real shrink prompt builder with an in-budget model response.
      const rewrite = 'The rollout starts today.\n\nExisting links will keep working.';
      const parse = vi.fn(async (_request: { model: string; messages: { content: string }[] }) => ({
        choices: [{ message: { parsed: { post: rewrite } } }],
        usage: { total_tokens: 8 },
      }));
      const shrinker = new OpenaiService();
      vi.spyOn(shrinker as any, 'getTextClient').mockReturnValue({
        client: { chat: { completions: { parse } } },
        model: 'default-model',
        servicer: 'test',
        provider: 'test',
      });
      openaiService.shrinkToLimit.mockImplementation(shrinker.shrinkToLimit.bind(shrinker));

      const result = await service.create('org-1', 'proj-1', {
        taskId: 'task-1',
        startAt: '2030-01-01T00:00:00.000Z',
        endAt: '2030-01-02T00:00:00.000Z',
        platforms: ['x'],
      }, { dryRun: true });

      expect(parse).toHaveBeenCalledTimes(2);
      expect(parse.mock.calls.map(([request]) => request.messages[1].content)).toEqual([
        'a'.repeat(300),
        'b'.repeat(300),
      ]);
      for (const [request] of parse.mock.calls) {
        expect(request.model).toBe('anthropic/claude-haiku-4.5');
        expect(request.messages[0].content).toContain('AT MOST 240 characters');
        expect(request.messages[0].content).toContain(X_PARAGRAPH_GUIDANCE);
        expect(request.messages[0].content).toContain('Keep a single-point post in one paragraph.');
      }
      expect(openaiService.shrinkToLimit).not.toHaveBeenCalledWith(
        expect.any(String),
        expect.any(Number),
        expect.objectContaining({ language: expect.any(String) })
      );
      expect(result.contentItems[0].platforms[0].content).toBe(rewrite);
      expect(result.contentItems[0].platforms[0].thread[0].content).toBe(rewrite);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('reuses OPENROUTER_INTENT_MODEL for the shrink when no dedicated model is set', async () => {
    vi.stubEnv('OPERATION_SHRINK_MODEL', '');
    vi.stubEnv('OPENROUTER_INTENT_MODEL', 'anthropic/claude-haiku-4.5');
    try {
      const { openaiService, service } = createGenerationDependencies({
        contentItems: [
          {
            contentId: 'D01',
            utcDate: '2030-01-01T00:00:00.000Z',
            themeKey: 'k',
            themeTitle: 't',
            platforms: [
              { id: '11111111-1111-4111-8111-111111111111', platform: 'x', content: 'a'.repeat(300), media: null },
            ],
          },
        ],
        engagePolicies: [],
        warnings: [],
      });
      openaiService.shrinkToLimit.mockResolvedValue({
        post: 'Concise rewrite.',
        usage: { usage: { total_tokens: 8 } },
      });

      await service.create('org-1', 'proj-1', {
        taskId: 'task-1',
        startAt: '2030-01-01T00:00:00.000Z',
        endAt: '2030-01-02T00:00:00.000Z',
        platforms: ['x'],
      }, { dryRun: true });

      expect(openaiService.shrinkToLimit).toHaveBeenCalledWith(
        'a'.repeat(300),
        240,
        expect.objectContaining({ model: 'anthropic/claude-haiku-4.5' })
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('falls back to the mechanical trim when the LLM shrink still exceeds the ceiling', async () => {
    vi.stubEnv('OPERATION_SHRINK_MODEL', 'anthropic/claude-haiku-4.5');
    try {
      const { openaiService, service } = createGenerationDependencies({
        contentItems: [
          {
            contentId: 'D01',
            utcDate: '2030-01-01T00:00:00.000Z',
            themeKey: 'k',
            themeTitle: 't',
            platforms: [
              { id: '11111111-1111-4111-8111-111111111111', platform: 'x', content: 'a'.repeat(300), media: null },
            ],
          },
        ],
        engagePolicies: [],
        warnings: [],
      });
      // Haiku overshoots (still 290 > 280) → mechanical trim guarantees the limit.
      openaiService.shrinkToLimit.mockResolvedValue({
        post: 'a'.repeat(290),
        usage: { usage: { total_tokens: 8 } },
      });

      const result = await service.create('org-1', 'proj-1', {
        taskId: 'task-1',
        startAt: '2030-01-01T00:00:00.000Z',
        endAt: '2030-01-02T00:00:00.000Z',
        platforms: ['x'],
      }, { dryRun: true });

      const content = result.contentItems[0].platforms[0].content;
      expect(openaiService.shrinkToLimit).toHaveBeenCalled();
      expect(content.length).toBeLessThanOrEqual(280);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('bills the shrink LLM tokens alongside the main generation (multi-usage transaction)', async () => {
    vi.stubEnv('OPERATION_SHRINK_MODEL', 'anthropic/claude-haiku-4.5');
    try {
      const { repo, creditService, openaiService, service } = createGenerationDependencies({
        goal: { title: 'g', description: 'd', targetScore: 60 },
        contentItems: [
          {
            contentId: 'D01',
            utcDate: '2030-01-01T00:00:00.000Z',
            themeKey: 'k',
            themeTitle: 't',
            platforms: [
              // Over the X ceiling → triggers exactly one shrink call.
              { id: '11111111-1111-4111-8111-111111111111', platform: 'x', content: 'a'.repeat(300), media: null },
            ],
          },
        ],
        engagePolicies: [],
        warnings: [],
      });
      openaiService.shrinkToLimit.mockResolvedValue({
        post: 'Concise rewrite that fits.',
        usage: { usage: { total_tokens: 42 } },
      });

      const { background } = await createAndSettle(service, {
        taskId: 'task-1',
        startAt: '2030-01-01T00:00:00.000Z',
        endAt: '2030-01-02T00:00:00.000Z',
        platforms: ['x'],
      });
      await background;

      // Billing receives an ARRAY: the main generation usage AND the shrink usage,
      // so shrink tokens are never dropped and each is priced by its own model.
      expect(repo.materializePlanPosts).toHaveBeenCalled();
      const billedUsages = creditService.deductUsageAndConfirm.mock.calls[0][1];
      expect(Array.isArray(billedUsages)).toBe(true);
      expect(billedUsages).toHaveLength(2);
      expect(billedUsages[0].usage.total_tokens).toBe(100); // main generation
      expect(billedUsages[1].usage.total_tokens).toBe(42);  // shrink call
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('counts X content by twitter-text weighting, so a URL costs 23 not its real length', async () => {
    // 200 plain chars + a 120-char URL = 321 raw (would wrongly reject), but
    // weighted = 200 + 1 + 23 = 224, comfortably under X's 280.
    const url = `https://example.com/${'p'.repeat(100)}`;
    const content = `${'a'.repeat(200)} ${url}`;
    expect(content.length).toBeGreaterThan(280); // raw length would wrongly reject
    const { repo, service } = createGenerationDependencies({
      contentItems: [
        {
          contentId: 'D01',
          utcDate: '2030-01-01T00:00:00.000Z',
          themeKey: 'k',
          themeTitle: 't',
          platforms: [
            {
              id: '11111111-1111-4111-8111-111111111111',
              platform: 'x',
              content,
              media: null,
            },
          ],
        },
      ],
      engagePolicies: [],
      warnings: [],
    });

    const { background } = await createAndSettle(service, {
      taskId: 'task-1',
      startAt: '2030-01-01T00:00:00.000Z',
      endAt: '2030-01-02T00:00:00.000Z',
      platforms: ['x'],
    });
    await background;

    // Accepted: weighted length is under 280, so generation completed and the
    // row advanced to BILLING_PENDING rather than FAILED.
    expect(repo.completeGeneration).toHaveBeenCalled();
    expect(repo.updateStatus).not.toHaveBeenCalledWith(
      'plan-1',
      expect.objectContaining({ status: 'FAILED' })
    );
  });

  it('declares the X advisory target and hard limit TWICE — at the top and the bottom of the prompt', async () => {
    const { openaiService, service } = createGenerationDependencies({
      contentItems: [],
      engagePolicies: [],
      warnings: [],
    });

    await service.create('org-1', 'proj-1', {
      taskId: 'task-1',
      startAt: '2030-01-01T00:00:00.000Z',
      endAt: '2030-01-02T00:00:00.000Z',
      platforms: ['x'],
    });

    const systemPrompt: string = openaiService.generateStructuredText.mock.calls[0][0];

    // The budget we instruct with is 240 — deliberately under X's real 280
    // ceiling (which validation still allows, to tolerate small overshoot).
    const budgetMentions = systemPrompt.match(/x: aim for up to 240 characters; platform hard limit: 280 characters/g) ?? [];
    expect(budgetMentions).toHaveLength(2);

    // ...and they bracket the prompt: one near the top, one at the very end.
    const first = systemPrompt.indexOf('x: aim for up to 240 characters; platform hard limit: 280 characters');
    const last = systemPrompt.lastIndexOf('x: aim for up to 240 characters; platform hard limit: 280 characters');
    expect(first).toBeLessThan(systemPrompt.length / 2);
    expect(last).toBeGreaterThan(systemPrompt.length / 2);
    expect(systemPrompt).toContain('LENGTH TARGETS + PLATFORM HARD LIMITS — THE #1 CONSTRAINT');
    expect(systemPrompt).toContain('FINAL REMINDER — LENGTH TARGETS + PLATFORM HARD LIMITS');

    expect(systemPrompt).toContain('WEIGHTED counting');
    // Formatting is stated per platform, grouped by what each does with
    // markup — the single hand-written "PLAIN TEXT for X" line this replaced
    // named one platform and left the model to guess about the rest, which on
    // dev.to and Medium meant guessing away the structure their format needs.
    expect(systemPrompt).toContain('render NO markup');
    expect(systemPrompt).not.toContain('PLAIN TEXT for X: no Markdown');
    expect(systemPrompt).toContain('including the main post and every thread follow-up');
    expect(systemPrompt).toContain(X_PARAGRAPH_GUIDANCE);
  });

  it('sources per-platform character limits from each provider maxLength() (capped soft target)', async () => {
    const { openaiService, service } = createGenerationDependencies({
      contentItems: [],
      engagePolicies: [],
      warnings: [],
    });

    await service.create('org-1', 'proj-1', {
      taskId: 'task-1',
      startAt: '2030-01-01T00:00:00.000Z',
      endAt: '2030-01-02T00:00:00.000Z',
      // pinterest maxLength=500 (< cap) → target 500; reddit maxLength=10000 and
      // facebook 63206 (> MAX_CONTENT_TARGET 3000) → both capped to 3000. None of
      // these were in the old hardcoded 6-platform table.
      platforms: ['pinterest', 'reddit', 'facebook'],
    });

    const systemPrompt: string = openaiService.generateStructuredText.mock.calls[0][0];
    expect(systemPrompt).toContain('pinterest: aim for up to 500 characters; platform hard limit: 500 characters');
    expect(systemPrompt).toContain('reddit: aim for up to 3000 characters; platform hard limit: 10000 characters');
    expect(systemPrompt).toContain('facebook: aim for up to 3000 characters; platform hard limit: 63206 characters');
    expect(systemPrompt).not.toContain(X_PARAGRAPH_GUIDANCE);
  });

  it('keeps Medium content that exceeds its prompt target but fits the platform hard limit', async () => {
    const { openaiService, service } = createGenerationDependencies({
      contentItems: [],
      engagePolicies: [],
      warnings: [],
    });
    const plan = {
      contentItems: [
        {
          contentId: 'D01',
          platforms: [
            {
              platform: 'medium',
              content: 'a'.repeat(5000),
              thread: null,
            },
          ],
        },
      ],
    };

    await (service as any)._enforceContentLimits(plan);

    expect(plan.contentItems[0].platforms[0].content).toHaveLength(5000);
    expect(openaiService.shrinkToLimit).not.toHaveBeenCalled();
  });

  // P2(9): a single scalar target could not express the reference plan's
  // "weekday 5 / weekend 3" rhythm. dailyTargets carries it, keyed by concrete
  // UTC date (no week abstraction — the week is derivable from the date).
  it('persists dailyTargets alongside the default targetRepliesPerDay', async () => {
    const { repo, service } = createGenerationDependencies({
      contentItems: [],
      engagePolicies: [
        {
          platform: 'x',
          themeTitle: 'GEO answers',
          targetRepliesPerDay: 4,
          dailyTargets: [{ date: '2030-01-02', target: 3 }],
          keywordTargets: [],
          enabled: true,
        },
      ],
      warnings: [],
    });

    const { background } = await createAndSettle(service, {
      taskId: 'task-1',
      startAt: '2030-01-01T00:00:00.000Z',
      endAt: '2030-01-02T00:00:00.000Z',
      platforms: ['x'],
    });
    await background;

    // The generated payload is written on completeGeneration (the stub create()
    // persisted first carried empty payloads).
    const policy = repo.completeGeneration.mock.calls[0][1].planPayload.engagePolicies[0];
    expect(policy.targetRepliesPerDay).toBe(4); // default for un-overridden days
    expect(policy.dailyTargets).toEqual([{ date: '2030-01-02', target: 3 }]);
  });

  // Regression (prod 2026-08-14): the model emitted 2026-08-23 for a range
  // ending 2026-08-21 and the whole paid generation was rejected. A per-day
  // override with no day in the plan is dropped instead — the day just keeps
  // `targetRepliesPerDay`.
  it('drops a dailyTargets date outside the plan range instead of failing the plan', async () => {
    const { repo, service } = createGenerationDependencies({
      contentItems: [],
      engagePolicies: [
        {
          platform: 'x',
          themeTitle: 't',
          targetRepliesPerDay: 4,
          dailyTargets: [
            { date: '2030-01-02', target: 3 },
            { date: '2030-02-15', target: 3 }, // outside [01-01, 01-02]
          ],
          keywordTargets: [],
          enabled: true,
        },
      ],
      warnings: [],
    });

    const { background } = await createAndSettle(service, {
      taskId: 'task-1',
      startAt: '2030-01-01T00:00:00.000Z',
      endAt: '2030-01-02T00:00:00.000Z',
      platforms: ['x'],
    });
    await background;

    const policy = repo.completeGeneration.mock.calls[0][1].planPayload.engagePolicies[0];
    expect(policy.dailyTargets).toEqual([{ date: '2030-01-02', target: 3 }]);
  });

  it('drops a repeated dailyTargets date, keeping the first', async () => {
    const { repo, service } = createGenerationDependencies({
      contentItems: [],
      engagePolicies: [
        {
          platform: 'x',
          themeTitle: 't',
          targetRepliesPerDay: 4,
          dailyTargets: [
            { date: '2030-01-02', target: 3 },
            { date: '2030-01-02', target: 4 },
          ],
          keywordTargets: [],
          enabled: true,
        },
      ],
      warnings: [],
    });

    const { background } = await createAndSettle(service, {
      taskId: 'task-1',
      startAt: '2030-01-01T00:00:00.000Z',
      endAt: '2030-01-02T00:00:00.000Z',
      platforms: ['x'],
    });
    await background;

    const policy = repo.completeGeneration.mock.calls[0][1].planPayload.engagePolicies[0];
    expect(policy.dailyTargets).toEqual([{ date: '2030-01-02', target: 3 }]);
  });

  // The model was computing dates from startAt/endAt and drifting past the end
  // of the range; it now gets the closed list of valid days in the payload.
  it('supplies the enumerated valid dates in the generation payload', async () => {
    const { openaiService, service } = createGenerationDependencies({
      contentItems: [],
      engagePolicies: [],
      warnings: [],
    });

    await service.create('org-1', 'proj-1', {
      taskId: 'task-1',
      startAt: '2030-01-01T00:00:00.000Z',
      endAt: '2030-01-03T00:00:00.000Z',
      platforms: ['x'],
    });

    const systemPrompt: string = openaiService.generateStructuredText.mock.calls[0][0];
    expect(systemPrompt).toContain('`range.dates`');
    const payload = JSON.parse(openaiService.generateStructuredText.mock.calls[0][1]);
    expect(payload.range.dates).toEqual(['2030-01-01', '2030-01-02', '2030-01-03']);
  });

  it('tells the generator to express the weekday/weekend rhythm via dated dailyTargets', async () => {
    const { openaiService, service } = createGenerationDependencies({
      contentItems: [],
      engagePolicies: [],
      warnings: [],
    });

    await service.create('org-1', 'proj-1', {
      taskId: 'task-1',
      startAt: '2030-01-01T00:00:00.000Z',
      endAt: '2030-01-02T00:00:00.000Z',
      platforms: ['x'],
    });

    const systemPrompt: string = openaiService.generateStructuredText.mock.calls[0][0];
    expect(systemPrompt).toContain('dailyTargets');
    expect(systemPrompt).toMatch(/UTC "YYYY-MM-DD"/);
  });

  // P0-2: the admin allowlist narrows the requested platform set; it is the
  // only platform gate (a connected integration is not required).
  it('rejects a platform that is connected but not on the Settings allowlist', async () => {
    const { repo, settingsService, service } = createGenerationDependencies({
      contentItems: [],
      engagePolicies: [],
      warnings: [],
    });
    settingsService.get.mockImplementation(async (key: string) =>
      key === 'operation_plan.allowed_platforms' ? ['linkedin'] : undefined
    );

    await expect(service.create('org-1', 'proj-1', {
      taskId: 'task-1',
      startAt: '2030-01-01T00:00:00.000Z',
      endAt: '2030-01-02T00:00:00.000Z',
      platforms: ['x'], // connected (repo mock), but not allowlisted
    })).rejects.toMatchObject({
      response: { code: 'PLATFORM_NOT_ALLOWED', platforms: ['x'], allowed: ['linkedin'] },
    });
    expect(repo.create).not.toHaveBeenCalled();
  });

  it('treats an empty/absent allowlist as "no extra restriction"', async () => {
    const { repo, settingsService, service } = createGenerationDependencies({
      contentItems: [],
      engagePolicies: [],
      warnings: [],
    });
    settingsService.get.mockImplementation(async (key: string) =>
      key === 'operation_plan.allowed_platforms' ? [] : undefined
    );

    await service.create('org-1', 'proj-1', {
      taskId: 'task-1',
      startAt: '2030-01-01T00:00:00.000Z',
      endAt: '2030-01-02T00:00:00.000Z',
      platforms: ['x'],
    });
    expect(repo.create).toHaveBeenCalled();
  });

  // linkedin has two backing integration types (personal profile vs company
  // page), but content generation only ever targets one canonical 'linkedin'
  // slot — materializePlanPosts resolves which integration to publish
  // through. Normalizing here means a caller can never make a single plan
  // request both as independent platforms and get duplicate LinkedIn content.
  it('normalizes "linkedin-page" to "linkedin" in the requested platforms', async () => {
    const { service } = createGenerationDependencies({
      contentItems: [],
      engagePolicies: [],
      warnings: [],
    });

    const result = await service.create('org-1', 'proj-1', {
      taskId: 'task-1',
      startAt: '2030-01-01T00:00:00.000Z',
      endAt: '2030-01-02T00:00:00.000Z',
      platforms: ['linkedin-page'],
    }, { dryRun: true });

    expect(result.platforms).toEqual(['linkedin']);
  });

  it('dedupes when both "linkedin" and "linkedin-page" are requested on the same plan', async () => {
    const { service } = createGenerationDependencies({
      contentItems: [],
      engagePolicies: [],
      warnings: [],
    });

    const result = await service.create('org-1', 'proj-1', {
      taskId: 'task-1',
      startAt: '2030-01-01T00:00:00.000Z',
      endAt: '2030-01-02T00:00:00.000Z',
      platforms: ['linkedin', 'linkedin-page'],
    }, { dryRun: true });

    expect(result.platforms).toEqual(['linkedin']);
  });

  it('treats the admin allowlist "linkedin-page" entry as equivalent to "linkedin"', async () => {
    const { settingsService, service } = createGenerationDependencies({
      contentItems: [],
      engagePolicies: [],
      warnings: [],
    });
    // Admin only ticked the "LinkedIn Page" checkbox — a plan requesting the
    // canonical "linkedin" slot must still be allowed.
    settingsService.get.mockImplementation(async (key: string) =>
      key === 'operation_plan.allowed_platforms' ? ['linkedin-page'] : undefined
    );

    const result = await service.create('org-1', 'proj-1', {
      taskId: 'task-1',
      startAt: '2030-01-01T00:00:00.000Z',
      endAt: '2030-01-02T00:00:00.000Z',
      platforms: ['linkedin'],
    }, { dryRun: true });

    expect(result.platforms).toEqual(['linkedin']);
  });

  it('accepts a platform with no connected account (publishing is by platform, not OAuth)', async () => {
    const { repo, service } = createGenerationDependencies({
      contentItems: [],
      engagePolicies: [],
      warnings: [],
    });
    // Connectivity is irrelevant: the plugin publishes by platform, and
    // materialize creates the post with a null integrationId.
    const result = await service.create('org-1', 'proj-1', {
      taskId: 'task-1',
      startAt: '2030-01-01T00:00:00.000Z',
      endAt: '2030-01-02T00:00:00.000Z',
      platforms: ['reddit'],
    });
    expect(result.status).toBe('GENERATING');
    expect(repo.create).toHaveBeenCalled();
  });

  // P2-10: the configured playbook is an INPUT to generation.
  it('feeds the Settings platform cadence for the requested platforms into the prompt', async () => {
    const { openaiService, settingsService, service } = createGenerationDependencies({
      contentItems: [],
      engagePolicies: [],
      warnings: [],
    });
    settingsService.get.mockImplementation(async (key: string) =>
      key === 'operation_plan.platform_cadence'
        ? {
            x: { cadence: '2 posts per weekday', citationWeight: 'high' },
            linkedin: { cadence: 'weekly' }, // not requested → must not be sent
          }
        : undefined
    );

    await service.create('org-1', 'proj-1', {
      taskId: 'task-1',
      startAt: '2030-01-01T00:00:00.000Z',
      endAt: '2030-01-02T00:00:00.000Z',
      platforms: ['x'],
    });

    const [systemPrompt, userPrompt] = openaiService.generateStructuredText.mock.calls[0];
    const payload = JSON.parse(userPrompt);
    expect(payload.platformPlaybook).toEqual({
      x: { cadence: '2 posts per weekday', citationWeight: 'high' },
    });
    expect(systemPrompt).toContain('platformPlaybook');
  });

  it('falls back to the built-in cadence when a requested platform has none configured (playbook covers every platform)', async () => {
    const { openaiService, settingsService, service } = createGenerationDependencies({
      contentItems: [],
      engagePolicies: [],
      warnings: [],
    });
    settingsService.get.mockImplementation(async (key: string) =>
      key === 'operation_plan.platform_cadence' ? {} : undefined
    );

    await service.create('org-1', 'proj-1', {
      taskId: 'task-1',
      startAt: '2030-01-04T00:00:00.000Z',
      endAt: '2030-01-07T00:00:00.000Z',
      platforms: ['x', 'toutiao'],
    });

    const [systemPrompt, userPrompt] = openaiService.generateStructuredText.mock.calls[0];
    const { platformPlaybook: playbook, range } = JSON.parse(userPrompt);
    expect(Object.keys(playbook)).toEqual(['x', 'toutiao']);
    expect(playbook.x.cadence).toContain('1 post per weekday');
    expect(playbook.x.cadence).toContain('make 1 of those weekday posts per ISO week a thread, counting it as that day’s post');
    expect(playbook.x.cadence).toContain('Post on weekends only when there is worthwhile material');
    expect(playbook.toutiao).toEqual({
      cadence: '1 micro-post per calendar day, including Saturdays and Sundays',
    });
    expect(range.dates).toEqual(expect.arrayContaining(['2030-01-05', '2030-01-06']));
    expect(systemPrompt).toContain('Apply the weekday preference only if the platform playbook does not specify a weekday or weekend rhythm');
  });

  it('feeds a generic fallback cadence for a requested platform with neither configured nor built-in cadence', async () => {
    const { openaiService, settingsService, service } = createGenerationDependencies({
      contentItems: [],
      engagePolicies: [],
      warnings: [],
    });
    settingsService.get.mockImplementation(async (key: string) =>
      key === 'operation_plan.platform_cadence'
        ? { x: { cadence: '2 posts per weekday' } }
        : undefined
    );

    await service.create('org-1', 'proj-1', {
      taskId: 'task-1',
      startAt: '2030-01-01T00:00:00.000Z',
      endAt: '2030-01-02T00:00:00.000Z',
      // mastodon has no entry in DEFAULT_PLATFORM_CADENCE and none configured.
      platforms: ['x', 'mastodon'],
    });

    const [, userPrompt] = openaiService.generateStructuredText.mock.calls[0];
    const playbook = JSON.parse(userPrompt).platformPlaybook;
    expect(playbook.x).toEqual({ cadence: '2 posts per weekday' });
    expect(playbook.mastodon.cadence).toBeTruthy();
  });

  it('declares the platform-coverage requirement (with the requested platforms) in the prompt', async () => {
    const { openaiService, service } = createGenerationDependencies({
      contentItems: [],
      engagePolicies: [],
      warnings: [],
    });

    await service.create('org-1', 'proj-1', {
      taskId: 'task-1',
      startAt: '2030-01-01T00:00:00.000Z',
      endAt: '2030-01-02T00:00:00.000Z',
      platforms: ['x', 'reddit'],
    });

    const [systemPrompt] = openaiService.generateStructuredText.mock.calls[0];
    expect(systemPrompt).toContain('PLATFORM COVERAGE');
    expect(systemPrompt).toContain('(x, reddit)');
    expect(systemPrompt).toContain('NEVER leave a requested platform with zero posts');
  });

  // `targetRepliesPerDay` used to be the one plan input with NO number behind
  // it: the prompt asked for "a sustainable weekday-level reply count" and
  // pointed at platformPlaybook, which only ever described POSTING. Whatever
  // the model picked became the send-time cap verbatim.
  it('states the per-platform engage reply ceilings for the requested platforms only', async () => {
    const { openaiService, service } = createGenerationDependencies({
      contentItems: [],
      engagePolicies: [],
      warnings: [],
    });

    await service.create('org-1', 'proj-1', {
      taskId: 'task-1',
      startAt: '2030-01-01T00:00:00.000Z',
      endAt: '2030-01-02T00:00:00.000Z',
      platforms: ['x', 'medium'],
    });

    const [systemPrompt] = openaiService.generateStructuredText.mock.calls[0];
    expect(systemPrompt).toContain('ENGAGE REPLY VOLUME');
    expect(systemPrompt).toContain('x: 3-4 replies/day, HARD MAX 4');
    // Long-form platforms are the one-a-day tier, and the line says "reply",
    // not "replies" — a rule that reads as a typo is one the model rounds up.
    expect(systemPrompt).toContain('medium: 1 reply/day, HARD MAX 1');
    // Only the requested platforms are stated — five more ceilings would turn
    // the block into background the model skims past.
    expect(systemPrompt).not.toContain('quora: ');
    expect(systemPrompt).not.toContain('reddit: ');
  });

  it('restates the reply hard max next to the policy objects (same both-ends rule as the length limits)', async () => {
    const { openaiService, service } = createGenerationDependencies({
      contentItems: [],
      engagePolicies: [],
      warnings: [],
    });

    await service.create('org-1', 'proj-1', {
      taskId: 'task-1',
      startAt: '2030-01-01T00:00:00.000Z',
      endAt: '2030-01-02T00:00:00.000Z',
      platforms: ['x', 'reddit'],
    });

    const [systemPrompt] = openaiService.generateStructuredText.mock.calls[0];
    const cadenceStatement = systemPrompt.indexOf('ENGAGE REPLY VOLUME');
    const policyStatement = systemPrompt.indexOf('re-check its `targetRepliesPerDay`');
    expect(cadenceStatement).toBeGreaterThan(-1);
    // The recap sits LATER, in the ENGAGE POLICIES section the model writes last.
    expect(policyStatement).toBeGreaterThan(cadenceStatement);
    expect(systemPrompt).toContain('(x 4, reddit 3)');
  });

  it('tells the model to emit no policy for a requested platform with no engage reply path', async () => {
    const { openaiService, service } = createGenerationDependencies({
      contentItems: [],
      engagePolicies: [],
      warnings: [],
    });

    await service.create('org-1', 'proj-1', {
      taskId: 'task-1',
      startAt: '2030-01-01T00:00:00.000Z',
      endAt: '2030-01-02T00:00:00.000Z',
      // instagram is outside the engage capability list: nothing scans it, so
      // it never produces an opportunity to reply to.
      platforms: ['x', 'instagram'],
    });

    const [systemPrompt] = openaiService.generateStructuredText.mock.calls[0];
    expect(systemPrompt).toContain('x: 3-4 replies/day, HARD MAX 4');
    expect(systemPrompt).toContain('NOT listed above has NO engage reply path');
    expect(systemPrompt).toContain('emit NO policy for it at all');
  });

  // ── The ceiling in code, not only in the prompt ────────────────────────────
  // `targetRepliesPerDay` IS the cap EngageService enforces at send time, so a
  // model that writes a bigger number is not being ambitious — it is deleting
  // the guardrail, with nothing downstream to catch it.

  it('clamps a reply target above the platform ceiling instead of persisting it', async () => {
    const { repo, service } = createGenerationDependencies({
      contentItems: [],
      engagePolicies: [
        {
          platform: 'x',
          themeTitle: 'GEO answers',
          targetRepliesPerDay: 8, // over x's 4/day ceiling
          dailyTargets: [],
          keywordTargets: [],
          enabled: true,
        },
      ],
      warnings: [],
    });

    const { background } = await createAndSettle(service, {
      taskId: 'task-1',
      startAt: '2030-01-01T00:00:00.000Z',
      endAt: '2030-01-02T00:00:00.000Z',
      platforms: ['x'],
    });
    await background;

    const policy = repo.completeGeneration.mock.calls[0][1].planPayload.engagePolicies[0];
    expect(policy.targetRepliesPerDay).toBe(4);
  });

  it('clamps a per-day override above the ceiling — an override WINS over the default at send time', async () => {
    const { repo, service } = createGenerationDependencies({
      contentItems: [],
      engagePolicies: [
        {
          platform: 'hackernews',
          themeTitle: 'HN comments',
          targetRepliesPerDay: 1,
          // The default is already legal; without clamping the overrides too,
          // this single date would reopen the exact hole, one day at a time.
          dailyTargets: [{ date: '2030-01-02', target: 9 }],
          keywordTargets: [],
          enabled: true,
        },
      ],
      warnings: [],
    });

    const { background } = await createAndSettle(service, {
      taskId: 'task-1',
      startAt: '2030-01-01T00:00:00.000Z',
      endAt: '2030-01-02T00:00:00.000Z',
      platforms: ['hackernews'],
    });
    await background;

    const policy = repo.completeGeneration.mock.calls[0][1].planPayload.engagePolicies[0];
    expect(policy.dailyTargets).toEqual([{ date: '2030-01-02', target: 1 }]);
  });

  // Lowering the default strands keywordTargets above it, and the validator
  // REJECTS that sum — so an unrefitted clamp would cause the very failed
  // generation the repair pass exists to prevent.
  it('refits keywordTargets under a clamped default rather than failing the generation', async () => {
    const { repo, engageRepository, service } = createGenerationDependencies({
      contentItems: [],
      engagePolicies: [
        {
          platform: 'x',
          themeTitle: 'GEO answers',
          targetRepliesPerDay: 8,
          keywordTargets: [
            { keyword: 'GEO', target: 5 },
            { keyword: 'AI search', target: 3 },
          ],
          dailyTargets: [],
          enabled: true,
        },
      ],
      warnings: [],
    });
    engageRepository.resolveOrCreateKeywordIds.mockResolvedValue({
      GEO: 'kw-1',
      'AI search': 'kw-2',
    });

    const { background } = await createAndSettle(service, {
      taskId: 'task-1',
      startAt: '2030-01-01T00:00:00.000Z',
      endAt: '2030-01-02T00:00:00.000Z',
      platforms: ['x'],
    });
    await background;

    const plan = repo.completeGeneration.mock.calls[0][1];
    expect(plan.status).not.toBe('FAILED');
    const policy = plan.planPayload.engagePolicies[0];
    expect(policy.targetRepliesPerDay).toBe(4);
    // 5:3 apportioned into 4 — the plan's own weighting survives the squeeze
    // (both floor to .5; the larger original target takes the leftover unit).
    expect(policy.keywordTargets).toEqual({ 'kw-1': 3, 'kw-2': 1 });
  });

  it('never raises a target the model set BELOW the ceiling', async () => {
    const { repo, service } = createGenerationDependencies({
      contentItems: [],
      engagePolicies: [
        {
          platform: 'x',
          themeTitle: 'GEO answers',
          // A deliberately quiet plan stays quiet: the ceiling is a maximum,
          // not a quota to fill.
          targetRepliesPerDay: 1,
          dailyTargets: [{ date: '2030-01-02', target: 0 }],
          keywordTargets: [],
          enabled: true,
        },
      ],
      warnings: [],
    });

    const { background } = await createAndSettle(service, {
      taskId: 'task-1',
      startAt: '2030-01-01T00:00:00.000Z',
      endAt: '2030-01-02T00:00:00.000Z',
      platforms: ['x'],
    });
    await background;

    const policy = repo.completeGeneration.mock.calls[0][1].planPayload.engagePolicies[0];
    expect(policy.targetRepliesPerDay).toBe(1);
    expect(policy.dailyTargets).toEqual([{ date: '2030-01-02', target: 0 }]);
  });

  it('leaves a policy for a platform outside the engage capability list untouched', async () => {
    const { repo, service } = createGenerationDependencies({
      contentItems: [],
      engagePolicies: [
        {
          platform: 'instagram',
          themeTitle: 'IG comments',
          targetRepliesPerDay: 9,
          dailyTargets: [],
          keywordTargets: [],
          enabled: true,
        },
      ],
      warnings: [],
    });

    const { background } = await createAndSettle(service, {
      taskId: 'task-1',
      startAt: '2030-01-01T00:00:00.000Z',
      endAt: '2030-01-02T00:00:00.000Z',
      platforms: ['instagram'],
    });
    await background;

    // Nothing scans instagram, so the policy can never fire — there is no
    // ceiling to apply and nothing to repair. (The prompt asks for no such
    // policy at all; this only pins down that the clamp does not invent one.)
    const policy = repo.completeGeneration.mock.calls[0][1].planPayload.engagePolicies[0];
    expect(policy.targetRepliesPerDay).toBe(9);
  });

  it('omits the unsupported-platform rule when every requested platform can receive replies', async () => {
    const { openaiService, service } = createGenerationDependencies({
      contentItems: [],
      engagePolicies: [],
      warnings: [],
    });

    await service.create('org-1', 'proj-1', {
      taskId: 'task-1',
      startAt: '2030-01-01T00:00:00.000Z',
      endAt: '2030-01-02T00:00:00.000Z',
      platforms: ['x', 'reddit'],
    });

    const [systemPrompt] = openaiService.generateStructuredText.mock.calls[0];
    expect(systemPrompt).not.toContain('NOT listed above has NO engage reply path');
  });

  it('rejects a generated plan that produced no content for a requested platform', async () => {
    const { repo, creditService, aiseeClient, openaiService, service } = createGenerationDependencies({
      // Explicit contentItems: only x is covered although reddit was requested.
      contentItems: [
        {
          contentId: 'c-1',
          utcDate: '2030-01-01T10:00:00.000Z',
          themeKey: 'w1:foundations',
          themeTitle: 'Only X',
          platforms: [
            {
              id: '11111111-1111-4111-8111-111111111111',
              platform: 'x',
              content: 'An X-only plan',
              subreddit: null,
              flairLabel: null,
              titleTag: null,
              tags: null,
              media: null,
              thread: null,
            },
          ],
        },
      ],
      engagePolicies: [],
      warnings: [],
    });
    // The coverage gap triggers a backfill call before validation. Let it come
    // back empty (the model still produced no reddit content) so this test
    // exercises the coverage rejection — the harness default would replay the
    // same fixture, and its duplicate Post id would fail the plan first for an
    // unrelated reason.
    openaiService.generateStructuredText.mockImplementationOnce(
      openaiService.generateStructuredText.getMockImplementation()!
    ).mockImplementationOnce(async () => ({
      data: {
        goal: { title: 'Goal', description: 'Desc', targetScore: 70 },
        contentItems: [],
        engagePolicies: [],
        warnings: [],
      },
      usage: { usage: { total_tokens: 100 } },
    }));

    const { background } = await createAndSettle(service, {
      taskId: 'task-1',
      startAt: '2030-01-01T00:00:00.000Z',
      endAt: '2030-01-02T00:00:00.000Z',
      platforms: ['x', 'reddit'],
    });
    await background;

    // Coverage violation fails the plan before billing or materialization.
    expect(repo.updateStatus).toHaveBeenCalledWith('plan-1', {
      status: 'FAILED',
      errorCode: 'GENERATION_FAILED',
      errorMessage: expect.stringContaining('no content for requested platform(s): reddit'),
    }, expect.any(Date));
    expect(creditService.deductUsageAndConfirm).not.toHaveBeenCalled();
    expect(repo.materializePlanPosts).not.toHaveBeenCalled();
    expect(aiseeClient.notifyOperationPlanStatus).toHaveBeenCalledWith(
      'proj-1',
      'plan-1',
      'failed'
    );
  });

  it('backfills a platform the main generation call left uncovered, so the plan still reaches READY', async () => {
    const { repo, creditService, openaiService, service } = createGenerationDependencies({
      // Placeholder — overridden below by a call-count-aware mock so the main
      // call and the coverage-backfill call can return different content.
      contentItems: [],
      engagePolicies: [],
      warnings: [],
    });
    const xOnlyItem = {
      contentId: 'c-1',
      utcDate: '2030-01-01T10:00:00.000Z',
      themeKey: 'w1:foundations',
      themeTitle: 'Only X',
      platforms: [
        {
          id: '11111111-1111-4111-8111-111111111111',
          platform: 'x',
          content: 'An X-only plan',
          subreddit: null,
          flairLabel: null,
          titleTag: null,
          tags: null,
          media: null,
          thread: null,
        },
      ],
    };
    const redditBackfillItem = {
      contentId: 'backfill-reddit',
      utcDate: '2030-01-01T12:00:00.000Z',
      themeKey: 'w1:backfill',
      themeTitle: 'Reddit backfill',
      platforms: [
        {
          id: '22222222-2222-4222-8222-222222222222',
          platform: 'reddit',
          content: 'A reddit-only backfill post',
          subreddit: 'webdev',
          flairLabel: null,
          titleTag: null,
          tags: null,
          media: null,
          thread: null,
        },
      ],
    };
    openaiService.generateStructuredText.mockImplementation(
      async (_system: string, userPrompt: string) => {
        const requested: string[] = JSON.parse(userPrompt).platforms;
        // The main call is asked for every requested platform; the backfill
        // call that follows a coverage gap is asked for only the missing
        // ones — distinguish them by that shape rather than call order.
        const isBackfillCall =
          requested.length === 1 && requested[0] === 'reddit';
        return {
          data: {
            goal: { title: 'Goal', description: 'Desc', targetScore: 70 },
            contentItems: [isBackfillCall ? redditBackfillItem : xOnlyItem],
            engagePolicies: [],
            warnings: [],
          },
          usage: { usage: { total_tokens: isBackfillCall ? 40 : 100 } },
        };
      }
    );

    const { background } = await createAndSettle(service, {
      taskId: 'task-1',
      startAt: '2030-01-01T00:00:00.000Z',
      endAt: '2030-01-02T00:00:00.000Z',
      platforms: ['x', 'reddit'],
    });
    await background;

    // Two calls: the main generation, then the targeted backfill for reddit.
    expect(openaiService.generateStructuredText).toHaveBeenCalledTimes(2);
    const [mainPrompt] = openaiService.generateStructuredText.mock.calls[0];
    const [backfillPrompt, backfillUserPrompt] = openaiService.generateStructuredText.mock.calls[1];
    expect(mainPrompt).not.toContain('Simplified Chinese');
    expect(backfillPrompt).not.toContain('Simplified Chinese');
    expect(backfillPrompt).not.toContain(X_PARAGRAPH_GUIDANCE);
    expect(backfillPrompt).toContain('Generate EXACTLY ONE contentItem per listed missing platform');
    expect(JSON.parse(backfillUserPrompt).platforms).toEqual(['reddit']);

    // Coverage completed — the plan bills and materializes normally, with
    // BOTH the original x post and the backfilled reddit post.
    expect(creditService.deductUsageAndConfirm).toHaveBeenCalled();
    expect(repo.updateStatus).toHaveBeenCalledWith(
      'plan-1',
      expect.objectContaining({ status: 'READY' }), expect.any(Date)
    );
    expect(repo.materializePlanPosts).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'plan-1' }),
      expect.objectContaining({
        contentItems: [
          expect.objectContaining({ contentId: 'c-1' }),
          expect.objectContaining({ contentId: 'backfill-reddit' }),
        ],
      }),
      expect.any(Number)
    );
  });

  it('uses the same X paragraph rule when backfilling missing X content', async () => {
    const item = {
      contentId: 'linkedin-item',
      utcDate: '2030-01-01T10:00:00.000Z',
      themeKey: 'rollout',
      themeTitle: 'Rollout',
      platforms: [
        {
          id: '11111111-1111-4111-8111-111111111111',
          platform: 'linkedin',
          content: 'The rollout starts today.',
        },
      ],
    };
    const content = 'The rollout starts today.\n\nExisting links will keep working.';
    const { service, openaiService } = createGenerationDependencies({
      contentItems: [item],
      engagePolicies: [],
      warnings: [],
    });
    openaiService.generateStructuredText
      .mockImplementationOnce(openaiService.generateStructuredText.getMockImplementation()!)
      .mockResolvedValueOnce({
        data: {
          contentItems: [
            {
              ...item,
              contentId: 'x-item',
              themeKey: 'rollout-x',
              platforms: [{ id: '22222222-2222-4222-8222-222222222222', platform: 'x', content }],
            },
          ],
        },
        usage: { usage: { total_tokens: 40 } },
      });

    const result = await service.create('org-1', 'proj-1', {
      taskId: 'task-1',
      startAt: '2030-01-01T00:00:00.000Z',
      endAt: '2030-01-02T00:00:00.000Z',
      platforms: ['linkedin', 'x'],
    }, { dryRun: true });

    expect(openaiService.generateStructuredText).toHaveBeenCalledTimes(2);
    const [backfillPrompt] = openaiService.generateStructuredText.mock.calls[1];
    expect(backfillPrompt).toContain(X_PARAGRAPH_GUIDANCE);
    expect(result.contentItems[1].platforms[0].content).toBe(content);
  });

  it('asks for Simplified Chinese only for Toutiao bodies in generation, backfill, and shortening', async () => {
    vi.stubEnv('OPERATION_SHRINK_MODEL', 'test-shrink-model');
    try {
      const xContent = 'An English post about the project.';
      const toutiaoContent = '用简体中文介绍项目。'.repeat(201);
      const shortened = '用简体中文简要介绍项目。';
      const item = {
        contentId: 'x-item',
        utcDate: '2030-01-01T10:00:00.000Z',
        themeKey: 'w1:foundations',
        themeTitle: 'Introducing the project',
        platforms: [
          { id: '11111111-1111-4111-8111-111111111111', platform: 'x', content: xContent },
        ],
      };
      const { service, openaiService } = createGenerationDependencies({
        contentItems: [item],
        engagePolicies: [],
        warnings: [],
      });
      openaiService.generateStructuredText
        .mockImplementationOnce(openaiService.generateStructuredText.getMockImplementation()!)
        .mockResolvedValueOnce({
          data: {
            contentItems: [{
              ...item,
              contentId: 'toutiao-item',
              platforms: [
                { id: '22222222-2222-4222-8222-222222222222', platform: 'toutiao', content: toutiaoContent },
              ],
            }],
          },
          usage: { usage: { total_tokens: 40 } },
        });
      openaiService.shrinkToLimit.mockResolvedValue({
        post: shortened,
        usage: { usage: { total_tokens: 8 } },
      });

      const result = await service.create('org-1', 'proj-1', {
        taskId: 'task-1',
        startAt: '2030-01-01T00:00:00.000Z',
        endAt: '2030-01-02T00:00:00.000Z',
        platforms: ['x', 'toutiao'],
      }, { dryRun: true });

      expect(openaiService.generateStructuredText).toHaveBeenCalledTimes(2);
      for (const [prompt] of openaiService.generateStructuredText.mock.calls) {
        expect(prompt).toContain('with `platform: "toutiao"` only, write `content` in natural Simplified Chinese');
      }
      expect(openaiService.shrinkToLimit).toHaveBeenCalledTimes(1);
      expect(openaiService.shrinkToLimit).toHaveBeenCalledWith(
        toutiaoContent,
        2000,
        expect.objectContaining({ language: 'Simplified Chinese (简体中文)' })
      );
      expect(openaiService.shrinkToLimit).not.toHaveBeenCalledWith(
        toutiaoContent,
        2000,
        expect.objectContaining({ formattingInstruction: expect.any(String) })
      );
      expect(result.contentItems[0].themeTitle).toBe(item.themeTitle);
      expect(result.contentItems[0].platforms[0].content).toBe(xContent);
      expect(result.contentItems[1].platforms[0].content).toBe(shortened);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([
    {
      scenario: 'the built-in daily cadence',
      configured: {},
      cadence: '1 micro-post per calendar day, including Saturdays and Sundays',
      expectedDates: ['2030-01-04', '2030-01-05', '2030-01-06', '2030-01-07'],
    },
    {
      scenario: 'an admin weekday-only cadence',
      configured: { toutiao: { cadence: '1 micro-post per weekday, skip weekends' } },
      cadence: '1 micro-post per weekday, skip weekends',
      expectedDates: ['2030-01-04', '2030-01-07'],
    },
  ])('backfills Toutiao across a weekend using $scenario', async ({ configured, cadence, expectedDates }) => {
    const xItem = {
      contentId: 'x-item',
      utcDate: '2030-01-04T12:00:00.000Z',
      themeKey: 'w1:foundations',
      themeTitle: 'Introducing the project',
      platforms: [{
        id: '11111111-1111-4111-8111-111111111111',
        platform: 'x',
        content: 'An English post about the project.',
      }],
    };
    const { service, openaiService, settingsService } = createGenerationDependencies({
      contentItems: [xItem],
      engagePolicies: [],
      warnings: [],
    });
    settingsService.get.mockImplementation(async (key: string) =>
      key === 'operation_plan.platform_cadence' ? configured : undefined
    );
    openaiService.generateStructuredText
      .mockImplementationOnce(openaiService.generateStructuredText.getMockImplementation()!)
      .mockResolvedValueOnce({
        data: {
          contentItems: expectedDates.map((date, index) => ({
            ...xItem,
            contentId: `toutiao-${date}`,
            utcDate: `${date}T12:00:00.000Z`,
            platforms: [{
              id: `22222222-2222-4222-8222-${String(index).padStart(12, '0')}`,
              platform: 'toutiao',
              content: `项目进展第 ${index + 1} 条。`,
            }],
          })),
        },
        usage: { usage: { total_tokens: 40 } },
      });

    const result = await service.create('org-1', 'proj-1', {
      taskId: 'task-1',
      startAt: '2030-01-04T00:00:00.000Z',
      endAt: '2030-01-07T23:59:59.000Z',
      platforms: ['x', 'toutiao'],
    }, { dryRun: true });

    expect(openaiService.generateStructuredText).toHaveBeenCalledTimes(2);
    const [, mainInput] = openaiService.generateStructuredText.mock.calls[0];
    const [backfillPrompt, backfillInput] = openaiService.generateStructuredText.mock.calls[1];
    const primaryPayload = JSON.parse(mainInput);
    const backfillPayload = JSON.parse(backfillInput);
    expect(backfillPayload.platforms).toEqual(['toutiao']);
    expect(backfillPayload.platformPlaybook).toEqual({ toutiao: { cadence } });
    expect(backfillPayload.platformPlaybook.toutiao).toEqual(primaryPayload.platformPlaybook.toutiao);
    expect(backfillPayload.range.dates).toEqual(['2030-01-04', '2030-01-05', '2030-01-06', '2030-01-07']);
    expect(backfillPayload.range.dates).toEqual(primaryPayload.range.dates);
    expect(backfillPrompt).toContain('let the effective guidance determine whether to include weekends');
    expect(backfillPrompt).not.toContain('EXACTLY ONE contentItem per listed missing platform');
    expect(result.contentItems
      .filter((item) => item.platforms.some(({ platform }) => platform === 'toutiao'))
      .map(({ utcDate }) => utcDate.slice(0, 10))).toEqual(expectedDates);
  });

  it('still fails the plan when the coverage backfill call itself errors', async () => {
    const { repo, creditService, aiseeClient, openaiService, service } = createGenerationDependencies({
      contentItems: [],
      engagePolicies: [],
      warnings: [],
    });
    const xOnlyItem = {
      contentId: 'c-1',
      utcDate: '2030-01-01T10:00:00.000Z',
      themeKey: 'w1:foundations',
      themeTitle: 'Only X',
      platforms: [
        {
          id: '11111111-1111-4111-8111-111111111111',
          platform: 'x',
          content: 'An X-only plan',
          subreddit: null,
          flairLabel: null,
          titleTag: null,
          tags: null,
          media: null,
          thread: null,
        },
      ],
    };
    openaiService.generateStructuredText
      .mockImplementationOnce(async () => ({
        data: {
          goal: { title: 'Goal', description: 'Desc', targetScore: 70 },
          contentItems: [xOnlyItem],
          engagePolicies: [],
          warnings: [],
        },
        usage: { usage: { total_tokens: 100 } },
      }))
      .mockImplementationOnce(async () => {
        throw new Error('backfill provider 500');
      });

    const { background } = await createAndSettle(service, {
      taskId: 'task-1',
      startAt: '2030-01-01T00:00:00.000Z',
      endAt: '2030-01-02T00:00:00.000Z',
      platforms: ['x', 'reddit'],
    });
    await background;

    // The backfill attempt is logged/absorbed, not thrown out of
    // _generatePlanArtifacts — the ORIGINAL coverage rejection still fires as
    // the final safety net.
    expect(openaiService.generateStructuredText).toHaveBeenCalledTimes(2);
    expect(repo.updateStatus).toHaveBeenCalledWith('plan-1', {
      status: 'FAILED',
      errorCode: 'GENERATION_FAILED',
      errorMessage: expect.stringContaining('no content for requested platform(s): reddit'),
    }, expect.any(Date));
    expect(creditService.deductUsageAndConfirm).not.toHaveBeenCalled();
    expect(repo.materializePlanPosts).not.toHaveBeenCalled();
    expect(aiseeClient.notifyOperationPlanStatus).toHaveBeenCalledWith(
      'proj-1',
      'plan-1',
      'failed'
    );
  });

  it('warns the generator that multi-word hashtags break on X', async () => {
    const { openaiService, service } = createGenerationDependencies({
      contentItems: [],
      engagePolicies: [],
      warnings: [],
    });

    await service.create('org-1', 'proj-1', {
      taskId: 'task-1',
      startAt: '2030-01-01T00:00:00.000Z',
      endAt: '2030-01-02T00:00:00.000Z',
      platforms: ['x'],
    });

    const systemPrompt: string = openaiService.generateStructuredText.mock.calls[0][0];
    expect(systemPrompt).toMatch(/hashtag ENDS at the first space/);
  });

  it('feeds request keywords to the generator verbatim when provided', async () => {
    const { openaiService, service } = createGenerationDependencies({
      contentItems: [],
      engagePolicies: [],
      warnings: [],
    });

    await service.create('org-1', 'proj-1', {
      taskId: 'task-1',
      startAt: '2030-01-01T00:00:00.000Z',
      endAt: '2030-01-02T00:00:00.000Z',
      platforms: ['x'],
      keywords: ['GEO', 'AI search'],
    });

    const userPrompt = JSON.parse(openaiService.generateStructuredText.mock.calls[0][1]);
    expect(userPrompt.keywords).toEqual(['GEO', 'AI search']);
  });

  it('prefers result.code_web_analyzer.keywords over product_snapshot.keywords when the request omits keywords', async () => {
    const { openaiService, aiseeClient, service } = createGenerationDependencies({
      contentItems: [],
      engagePolicies: [],
      warnings: [],
    });
    aiseeClient.getLatestAnalysisTree.mockResolvedValue({
      ok: true,
      task: {
        id: 'task-1',
        userId: 'owner-1',
        productId: 'proj-1',
        status: 'completed',
        result: {
          summary: 'usable',
          code_web_analyzer: { keywords: ['AI agent framework', 'cognitive interface'] },
        },
        productSnapshot: { name: 'Product', keywords: ['snapshot-kw-1', 'snapshot-kw-2'] },
        version: 'v1',
      },
    });

    await service.create('org-1', 'proj-1', {
      taskId: 'task-1',
      startAt: '2030-01-01T00:00:00.000Z',
      endAt: '2030-01-02T00:00:00.000Z',
      platforms: ['x'],
      // no keywords
    });

    const userPrompt = JSON.parse(openaiService.generateStructuredText.mock.calls[0][1]);
    expect(userPrompt.keywords).toEqual(['AI agent framework', 'cognitive interface']);
  });

  it('falls back to product_snapshot.keywords when neither request keywords nor code_web_analyzer keywords exist', async () => {
    const { openaiService, service } = createGenerationDependencies({
      contentItems: [],
      engagePolicies: [],
      warnings: [],
    });

    await service.create('org-1', 'proj-1', {
      taskId: 'task-1',
      startAt: '2030-01-01T00:00:00.000Z',
      endAt: '2030-01-02T00:00:00.000Z',
      platforms: ['x'],
      // no keywords; default task.result has no code_web_analyzer
    });

    const userPrompt = JSON.parse(openaiService.generateStructuredText.mock.calls[0][1]);
    expect(userPrompt.keywords).toEqual(['snapshot-kw-1', 'snapshot-kw-2']);
  });

  it('falls back to product_snapshot.keywords when the request keywords array is empty', async () => {
    const { openaiService, service } = createGenerationDependencies({
      contentItems: [],
      engagePolicies: [],
      warnings: [],
    });

    await service.create('org-1', 'proj-1', {
      taskId: 'task-1',
      startAt: '2030-01-01T00:00:00.000Z',
      endAt: '2030-01-02T00:00:00.000Z',
      platforms: ['x'],
      keywords: [],
    });

    const userPrompt = JSON.parse(openaiService.generateStructuredText.mock.calls[0][1]);
    expect(userPrompt.keywords).toEqual(['snapshot-kw-1', 'snapshot-kw-2']);
  });

  it('maps engagePolicies keywordTargets from keyword TEXT to EngageKeyword.id on the persist path', async () => {
    const generatedPlan = {
      contentItems: [],
      engagePolicies: [
        {
          platform: 'x',
          themeTitle: 'GEO answers',
          targetRepliesPerDay: 4,
          keywordTargets: [
            { keyword: 'GEO', target: 3 },
            { keyword: 'AI search', target: 1 },
          ],
          enabled: true,
        },
      ],
      warnings: [],
    };
    const { repo, engageRepository, service } = createGenerationDependencies(generatedPlan);
    engageRepository.resolveOrCreateKeywordIds.mockResolvedValue({
      GEO: 'kw-1',
      'AI search': 'kw-2',
    });

    const { background } = await createAndSettle(service, {
      taskId: 'task-1',
      startAt: '2030-01-01T00:00:00.000Z',
      endAt: '2030-01-02T00:00:00.000Z',
      platforms: ['x'],
    });
    await background;

    expect(engageRepository.resolveOrCreateKeywordIds).toHaveBeenCalledWith(
      'org-1',
      'proj-1',
      ['GEO', 'AI search']
    );
    // planPayload persisted to the DB (via completeGeneration) carries
    // EngageKeyword.id keys, not text.
    const persisted = repo.completeGeneration.mock.calls[0][1].planPayload;
    expect(persisted.engagePolicies[0].keywordTargets).toEqual({ 'kw-1': 3, 'kw-2': 1 });
  });

  it('persists a data goal from the LLM goal + source total_score (baseline rounded, targetScore clamped up to baseline)', async () => {
    const { repo, aiseeClient, service } = createGenerationDependencies({
      // targetScore below the baseline must be clamped UP to the baseline.
      goal: { title: 'GEO push', description: 'Attack the weakest gaps', targetScore: 30 },
      contentItems: [],
      engagePolicies: [],
      warnings: [],
    });
    aiseeClient.getLatestAnalysisTree.mockResolvedValue({
      ok: true,
      task: {
        id: 'task-1',
        userId: 'owner-1',
        productId: 'proj-1',
        status: 'completed',
        result: { result: { total_score: 48.031363636363636 } },
        productSnapshot: {},
        version: 'v1',
      },
    });

    const { background } = await createAndSettle(service, {
      taskId: 'task-1',
      startAt: '2030-01-01T00:00:00.000Z',
      endAt: '2030-01-02T00:00:00.000Z',
      platforms: ['x'],
    });
    await background;

    expect(repo.completeGeneration.mock.calls[0][1].data).toEqual({
      title: 'GEO push',
      description: 'Attack the weakest gaps',
      baselineScore: 48.03, // rounded to 2dp
      targetScore: 48.03, // clamped up from 30
    });
  });

  it('stamps the source task URL onto the persisted planPayload as sourceUrl (materializePlanPosts reads it to fill hackernews link posts)', async () => {
    const { repo, aiseeClient, service } = createGenerationDependencies({
      contentItems: [],
      engagePolicies: [],
      warnings: [],
    });
    aiseeClient.getLatestAnalysisTree.mockResolvedValue({
      ok: true,
      task: {
        id: 'task-1',
        userId: 'owner-1',
        productId: 'proj-1',
        status: 'completed',
        result: { summary: 'usable' },
        productSnapshot: {},
        url: 'https://example.com/product',
        version: 'v1',
      },
    });

    const { background } = await createAndSettle(service, {
      taskId: 'task-1',
      startAt: '2030-01-01T00:00:00.000Z',
      endAt: '2030-01-02T00:00:00.000Z',
      platforms: ['x'],
    });
    await background;

    const persisted = repo.completeGeneration.mock.calls[0][1].planPayload;
    expect(persisted.sourceUrl).toBe('https://example.com/product');
  });

  it('persists a null sourceUrl when the source task carries no URL', async () => {
    const { repo, service } = createGenerationDependencies({
      contentItems: [],
      engagePolicies: [],
      warnings: [],
    });

    const { background } = await createAndSettle(service, {
      taskId: 'task-1',
      startAt: '2030-01-01T00:00:00.000Z',
      endAt: '2030-01-02T00:00:00.000Z',
      platforms: ['x'],
    });
    await background;

    const persisted = repo.completeGeneration.mock.calls[0][1].planPayload;
    expect(persisted.sourceUrl).toBeNull();
  });

  it('clamps a targetScore above 100 down to 100', async () => {
    const { repo, service } = createGenerationDependencies({
      goal: { title: 'T', description: 'D', targetScore: 150 },
      contentItems: [],
      engagePolicies: [],
      warnings: [],
    });

    const { background } = await createAndSettle(service, {
      taskId: 'task-1',
      startAt: '2030-01-01T00:00:00.000Z',
      endAt: '2030-01-02T00:00:00.000Z',
      platforms: ['x'],
    });
    await background;

    expect(repo.completeGeneration.mock.calls[0][1].data.targetScore).toBe(100);
  });

  it('dryRun returns the goal data (baselineScore null when the task has no total_score)', async () => {
    const { service } = createGenerationDependencies({
      goal: { title: 'T', description: 'D', targetScore: 65 },
      contentItems: [],
      engagePolicies: [],
      warnings: [],
    });

    const result = await service.create('org-1', 'proj-1', {
      taskId: 'task-1',
      startAt: '2030-01-01T00:00:00.000Z',
      endAt: '2030-01-02T00:00:00.000Z',
      platforms: ['x'],
    }, { dryRun: true });

    expect(result.data).toEqual({
      title: 'T',
      description: 'D',
      baselineScore: null,
      targetScore: 65,
    });
  });

  it('dryRun keeps keyword TEXT keys and never creates keywords', async () => {
    const generatedPlan = {
      contentItems: [],
      engagePolicies: [
        {
          platform: 'x',
          themeTitle: 'GEO answers',
          targetRepliesPerDay: 4,
          keywordTargets: [{ keyword: 'GEO', target: 3 }],
          enabled: true,
        },
      ],
      warnings: [],
    };
    const { engageRepository, service } = createGenerationDependencies(generatedPlan);

    const result = await service.create('org-1', 'proj-1', {
      taskId: 'task-1',
      startAt: '2030-01-01T00:00:00.000Z',
      endAt: '2030-01-02T00:00:00.000Z',
      platforms: ['x'],
    }, { dryRun: true });

    // Preview must not create/resolve keyword rows; targets stay text-keyed.
    expect(engageRepository.resolveOrCreateKeywordIds).not.toHaveBeenCalled();
    expect(result.engagePolicies[0].keywordTargets).toEqual({ GEO: 3 });
  });

  // The preview is what a caller eyeballs before spending credits, so it has to
  // show the plan that would actually run — the same reason the dry run mirrors
  // linkedin personal/page resolution. Both paths share _generatePlanArtifacts;
  // this pins that down so the clamp cannot be moved to the persist side only.
  it('dryRun previews clamped reply targets, not the raw generated ones', async () => {
    const { service } = createGenerationDependencies({
      contentItems: [],
      engagePolicies: [
        {
          platform: 'quora',
          themeTitle: 'Quora answers',
          targetRepliesPerDay: 7, // over quora's 2/day ceiling
          dailyTargets: [],
          keywordTargets: [],
          enabled: true,
        },
      ],
      warnings: [],
    });

    const result = await service.create('org-1', 'proj-1', {
      taskId: 'task-1',
      startAt: '2030-01-01T00:00:00.000Z',
      endAt: '2030-01-02T00:00:00.000Z',
      platforms: ['quora'],
    }, { dryRun: true });

    expect(result.engagePolicies[0].targetRepliesPerDay).toBe(2);
  });

  it('dryRun on an already-planned task returns the existing plan read-only (no generation/billing/materialization)', async () => {
    const { repo, creditService, openaiService, service } = createGenerationDependencies({
      contentItems: [],
      engagePolicies: [],
      warnings: [],
    });
    repo.findManyByTaskId.mockResolvedValue([{
      id: 'plan-1',
      organizationId: 'org-1',
      projectId: 'proj-1',
      taskId: 'task-1',
      campaignId: 'campaign-1',
      platforms: ['x'],
      generatorVersion: 'operation-plan-v1',
      status: 'READY',
      startsAt: new Date('2030-01-01T00:00:00.000Z'),
      endsAt: new Date('2030-01-02T00:00:00.000Z'),
      planPayload: { contentItems: [], engagePolicies: [], warnings: [] },
      sourceTaskVersion: null,
      billingTransactionId: 'txn-1',
      creditAmount: '1.250000',
      errorCode: null,
    }]);

    const result = await service.create('org-1', 'proj-1', {
      taskId: 'task-1',
      startAt: '2030-01-01T00:00:00.000Z',
      endAt: '2030-01-02T00:00:00.000Z',
      platforms: ['x'],
    }, { dryRun: true });

    expect(result.dryRun).toBe(true);
    expect(result.id).toBe('plan-1');
    // A preview must never regenerate, reconcile billing, or (re)materialize.
    expect(openaiService.generateStructuredText).not.toHaveBeenCalled();
    expect(repo.materializePlanPosts).not.toHaveBeenCalled();
    expect(creditService.deductUsageAndConfirm).not.toHaveBeenCalled();
  });

  it('short-circuits an already-planned task (same params): returns the existing plan, no second create/generation/billing', async () => {
    const { repo, creditService, openaiService, service } = createGenerationDependencies({
      contentItems: [],
      engagePolicies: [],
      warnings: [],
    });
    repo.findManyByTaskId.mockResolvedValue([{
      id: 'plan-1',
      organizationId: 'org-1',
      projectId: 'proj-1',
      taskId: 'task-1',
      campaignId: 'campaign-1',
      platforms: ['x'],
      generatorVersion: 'operation-plan-v1',
      status: 'READY',
      startsAt: new Date('2030-01-01T00:00:00.000Z'),
      endsAt: new Date('2030-01-02T00:00:00.000Z'),
      planPayload: { contentItems: [], engagePolicies: [], warnings: [] },
      sourceTaskVersion: null,
      billingTransactionId: 'txn-1',
      creditAmount: '1.250000',
      errorCode: null,
    }]);

    const { result, background } = await createAndSettle(service, {
      taskId: 'task-1',
      startAt: '2030-01-01T00:00:00.000Z',
      endAt: '2030-01-02T00:00:00.000Z',
      platforms: ['x'],
    });

    expect(result.id).toBe('plan-1');
    expect(background).toBeUndefined(); // no background job spawned
    expect(repo.create).not.toHaveBeenCalled();
    expect(openaiService.generateStructuredText).not.toHaveBeenCalled();
    expect(creditService.deductUsageAndConfirm).not.toHaveBeenCalled();
  });

  it('creates a BRAND-NEW plan when the task already has a plan but with different params (no short-circuit)', async () => {
    const { repo, service } = createGenerationDependencies({
      contentItems: [],
      engagePolicies: [],
      warnings: [],
    });
    // An existing plan for the SAME task, but with a DIFFERENT window/platforms.
    // It must NOT be reused — the request has different parameters, so a new plan
    // is generated and coexists with this one.
    repo.findManyByTaskId.mockResolvedValue([{
      id: 'plan-old',
      organizationId: 'org-1',
      projectId: 'proj-1',
      taskId: 'task-1',
      campaignId: 'campaign-old',
      platforms: ['reddit'],
      generatorVersion: 'operation-plan-v1',
      status: 'READY',
      startsAt: new Date('2029-01-01T00:00:00.000Z'),
      endsAt: new Date('2029-01-02T00:00:00.000Z'),
      planPayload: { contentItems: [], engagePolicies: [], warnings: [] },
      sourceTaskVersion: null,
      billingTransactionId: 'txn-old',
      creditAmount: '1.250000',
      errorCode: null,
    }]);

    const { result, background } = await createAndSettle(service, {
      taskId: 'task-1',
      startAt: '2030-01-01T00:00:00.000Z',
      endAt: '2030-01-02T00:00:00.000Z',
      platforms: ['x'],
    });
    await background;

    // A fresh GENERATING stub is created (not the old plan-old returned).
    expect(repo.create).toHaveBeenCalledTimes(1);
    expect(result.id).toBe('plan-1');
    expect(result.id).not.toBe('plan-old');
  });

  it.each(['manual', 'renewal', 'preview'])('uses the latest project tree for %s despite a stale task id', async mode => {
    const { service, repo, aiseeClient, openaiService, creditService } = createGenerationDependencies({
      engagePolicies: [], warnings: [],
    });
    const latest = {
      id: 'analysis-2', version: '2.0', userId: 'owner-1', productId: 'proj-1', status: 'completed',
      result: { code_web_analyzer: { keywords: ['current'] }, nested: { score: 88 } },
      productSnapshot: { name: 'Current product' },
    };
    aiseeClient.getLatestAnalysisTree.mockResolvedValue({ ok: true, task: latest });
    // Preserve the task returned by admission through the simulated billing transition.
    let persisted: Record<string, unknown>;
    repo.create.mockImplementation(async data => {
      persisted = { ...data, id: 'new-plan', createdAt: new Date(), updatedAt: new Date() };
      return { plan: persisted, created: true };
    });
    repo.completeGeneration.mockImplementation(async (_id, fields) => ({ ...persisted, ...fields }));
    const options: { renewedFrom?: string; dryRun?: boolean } = mode === 'renewal' ? { renewedFrom: 'old-plan' } : { dryRun: mode === 'preview' };
    const { result, background } = await createAndSettle(service, {
      taskId: 'analysis-1', startAt: '2030-01-01T00:00:00Z', endAt: '2030-01-08T00:00:00Z', platforms: ['x'],
    }, options);
    await background;
    expect(aiseeClient.getLatestAnalysisTree).toHaveBeenCalledWith('proj-1');
    expect(aiseeClient.getTaskDetail).not.toHaveBeenCalled();
    expect(repo.findManyByTaskId).toHaveBeenCalledWith('org-1', latest.id);
    expect(JSON.parse(openaiService.generateStructuredText.mock.calls[0][1])).toMatchObject({
      analysisResult: latest.result, productSnapshot: latest.productSnapshot,
      keywords: mode === 'renewal' ? [] : ['current'],
    });
    if (mode === 'preview') {
      expect(result).toMatchObject({ taskId: latest.id, sourceTaskVersion: latest.version });
      expect(creditService.deductUsageAndConfirm).not.toHaveBeenCalled();
    } else {
      expect(repo.create).toHaveBeenCalledWith(expect.objectContaining({
        taskId: latest.id, sourceTaskVersion: latest.version,
      }), options.renewedFrom);
      expect(creditService.deductUsageAndConfirm).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ taskId: 'operation_plan:new-plan', data: expect.objectContaining({
          sourceTaskId: latest.id,
        }) }), expect.any(Array)
      );
    }
  });

  it.each(['pending', 'failed', 'missing', 'unavailable', 'foreign', 'empty'])(
    'does not fall back to an old report if the latest analysis is %s', async state => {
      const { service, repo, aiseeClient, openaiService, creditService } = createGenerationDependencies({});
      aiseeClient.getLatestAnalysisTree.mockResolvedValue(
        state === 'missing' || state === 'unavailable'
          ? { ok: false, reason: state === 'missing' ? 'not_found' : state }
          : { ok: true, task: {
              id: 'current', productId: 'proj-1', userId: state === 'foreign' ? 'other' : 'owner-1',
              status: ['pending', 'failed'].includes(state) ? state : 'completed',
              result: state === 'empty' ? {} : { summary: 'current' },
            } }
      );
      await expect(service.create('org-1', 'proj-1', {
        taskId: 'old', startAt: '2030-01-01T00:00:00Z', endAt: '2030-01-08T00:00:00Z', platforms: ['x'],
      })).rejects.toMatchObject({ status: state === 'unavailable' ? 503 : ['missing', 'foreign'].includes(state) ? 404 : 409 });
      expect(aiseeClient.getTaskDetail).not.toHaveBeenCalled();
      expect(repo.create).not.toHaveBeenCalled();
      expect(openaiService.generateStructuredText).not.toHaveBeenCalled();
      expect(creditService.deductUsageAndConfirm).not.toHaveBeenCalled();
    }
  );

  it('keeps the seven-day picker range and returns a concurrent winner without generating or charging', async () => {
    const { service, repo, creditService, openaiService } = createGenerationDependencies({});
    repo.create.mockResolvedValue({ plan: makePlan(), created: false });
    await service.create('org-1', 'proj-1', {
      taskId: 'task-1', startAt: '2030-01-01T00:00:00Z', endAt: '2030-01-08T00:00:00Z', platforms: ['x'],
    });
    expect(repo.create.mock.calls[0][0].endsAt.toISOString()).toBe('2030-01-07T23:59:59.999Z');
    expect(openaiService.generateStructuredText).not.toHaveBeenCalled();
    expect(creditService.deductUsageAndConfirm).not.toHaveBeenCalled();
  });

  it('only the billing claimant can reconcile a lost response and no second initial charge runs', async () => {
    const { service, repo, creditService } = createGenerationDependencies({});
    const reconcile = vi.fn().mockResolvedValue({
      deduction: { success: true, transactionId: 'confirmed' }, costItems: [{ amount: '1' }],
    });
    Object.assign(creditService, { reconcileAwaitedDeduction: reconcile });
    const plan = makePlan({ status: 'BILLING_PENDING', updatedAt: new Date(0), planPayload: { billingUsages: [{}] } });
    Object.assign(repo, { findBillingPending: vi.fn().mockResolvedValue([plan]) });
    repo.claimStage.mockResolvedValueOnce(new Date()).mockResolvedValueOnce(null);
    await Promise.all([service.reconcileBillingPending(), service.reconcileBillingPending()]);
    expect(reconcile).toHaveBeenCalledOnce();
    expect(creditService.deductUsageAndConfirm).not.toHaveBeenCalled();
    expect(repo.materializePlanPosts).toHaveBeenCalledOnce();
  });

  it('recovers saved model usage if the process crashed before opening a bill', async () => {
    const { service, repo, creditService, openaiService } = createGenerationDependencies({});
    const billingUsages = [{ model: 'model', usage: { total_tokens: 100 } }];
    Object.assign(creditService, { reconcileAwaitedDeduction: vi.fn().mockResolvedValue(null) });
    await (service as any)._reconcilePending(makePlan({ status: 'BILLING_PENDING', updatedAt: new Date(0), planPayload: { billingUsages } }));
    expect(creditService.deductUsageAndConfirm).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: 'operation_plan:plan-1' }), billingUsages
    );
    expect(openaiService.generateStructuredText).not.toHaveBeenCalled();
    expect(repo.materializePlanPosts).toHaveBeenCalledOnce();
  });

  it('never bills or publishes stale output when another worker has reclaimed generation', async () => {
    const { service, repo, creditService } = createGenerationDependencies({ engagePolicies: [], warnings: [] });
    repo.completeGeneration.mockRejectedValue({ code: 'P2025' });
    const { background } = await createAndSettle(service, {
      taskId: 'task-1', startAt: '2030-01-01T00:00:00Z', endAt: '2030-01-08T00:00:00Z', platforms: ['x'],
    });
    await expect(background).rejects.toMatchObject({ code: 'P2025' });
    expect(creditService.deductUsageAndConfirm).not.toHaveBeenCalled();
    expect(repo.materializePlanPosts).not.toHaveBeenCalled();
  });

  it('resumeStuckGenerations re-drives a stuck GENERATING row through generation + billing in place (no second create, same billing key)', async () => {
    const { repo, creditService, service, aiseeClient } = createGenerationDependencies({
      contentItems: [],
      engagePolicies: [],
      warnings: [],
    });
    const stuck = {
      createdAt: new Date(), updatedAt: new Date(),
      id: 'plan-1',
      organizationId: 'org-1',
      projectId: 'proj-1',
      taskId: 'task-1',
      campaignId: 'campaign-1',
      generatorVersion: 'operation-plan-v1',
      platforms: ['x'],
      status: 'GENERATING',
      startsAt: new Date('2030-01-01T00:00:00.000Z'),
      endsAt: new Date('2030-01-02T00:00:00.000Z'),
      planPayload: {},
      data: {},
    };
    repo.findStuckGenerating.mockResolvedValue([stuck]);

    // resumeStuckGenerations awaits every row's generation+billing internally.
    repo.claimStage.mockResolvedValueOnce(new Date()).mockResolvedValueOnce(null);
    await Promise.all([service.resumeStuckGenerations(), service.resumeStuckGenerations()]);
    expect(repo.completeGeneration).toHaveBeenCalledOnce();
    expect(creditService.deductUsageAndConfirm).toHaveBeenCalledOnce();

    expect(repo.findStuckGenerating).toHaveBeenCalled();
    expect(aiseeClient.getTaskDetail).toHaveBeenCalledWith('task-1');
    expect(aiseeClient.getLatestAnalysisTree).not.toHaveBeenCalled();
    // The stuck row is advanced in place — never a second create().
    expect(repo.create).not.toHaveBeenCalled();
    expect(repo.completeGeneration).toHaveBeenCalledWith(
      'plan-1',
      expect.objectContaining({ status: 'BILLING_PENDING' }), expect.any(Date)
    );
    // Same billing key (the plan id) as the original attempt, so remote billing
    // dedupes rather than double-charging.
    expect(creditService.deductUsageAndConfirm).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: 'operation_plan:plan-1',
        relatedId: 'plan-1',
        // Carried through to Aisee on BOTH deduct and the confirm callback so
        // aisee-core can write this plan's id/status into the product result.
        data: expect.objectContaining({
          bizType: 'operation_plan',
          projectId: 'proj-1',
          planId: 'plan-1',
        }),
      }),
      expect.anything()
    );
    expect(repo.updateStatus).toHaveBeenCalledWith(
      'plan-1',
      expect.objectContaining({ status: 'READY' }), expect.any(Date)
    );
    expect(repo.materializePlanPosts).toHaveBeenCalled();
  });

  it('resumeIncompleteMaterializations re-materializes a READY plan stuck with no posts', async () => {
    const { repo, service } = createGenerationDependencies({
      contentItems: [],
      engagePolicies: [],
      warnings: [],
    });
    const stuck = {
      id: 'plan-1',
      organizationId: 'org-1',
      projectId: 'proj-1',
      status: 'READY',
      planPayload: { contentItems: [{ contentId: 'c-1' }] },
    };
    repo.findStaleReadyPlans.mockResolvedValue([stuck]);
    repo.countPostsForPlan.mockResolvedValue(0);

    await service.resumeIncompleteMaterializations();

    expect(repo.findStaleReadyPlans).toHaveBeenCalled();
    expect(repo.countPostsForPlan).toHaveBeenCalledWith('plan-1');
    expect(repo.materializePlanPosts).toHaveBeenCalledWith(
      stuck,
      stuck.planPayload,
      expect.anything()
    );
  });

  it('does not realign or auto-commit when a slow plan loses to a newer materialized plan', async () => {
    const { repo, service } = createGenerationDependencies({
      contentItems: [], engagePolicies: [], warnings: [],
    });
    const plan = {
      id: 'plan-1', organizationId: 'org-1', projectId: 'proj-1', status: 'READY',
      planPayload: { contentItems: [{ contentId: 'c-1' }] },
    };
    const alignPlanDraftPublishDates = vi.fn();
    const schedulePlanPosts = vi.fn();
    Object.assign(service, { _postsService: { alignPlanDraftPublishDates, schedulePlanPosts } });
    repo.findStaleReadyPlans.mockResolvedValue([plan]);
    repo.materializePlanPosts.mockResolvedValue({ count: 0, superseded: true });

    await service.resumeIncompleteMaterializations();

    expect(repo.materializePlanPosts).toHaveBeenCalledWith(plan, plan.planPayload, expect.anything());
    expect(alignPlanDraftPublishDates).not.toHaveBeenCalled();
    expect(schedulePlanPosts).not.toHaveBeenCalled();
  });

  it('recovers only the eligible Reddit root after an older plan leaves the 48-hour window', async () => {
    const { repo, service } = createGenerationDependencies({
      contentItems: [], engagePolicies: [], warnings: [],
    });
    // The older plan cannot be returned by the regular 48-hour sweep.
    repo.findStaleReadyPlans.mockResolvedValue([]);
    const row = { id: 'reddit-root', organizationId: 'org-1', operationPlanId: 'older-plan',
      projectId: 'proj-1', settings: JSON.stringify({ redditPlanSchedulePending: true }) };
    repo.findPendingRedditPlanSchedule.mockResolvedValue([row]);
    const schedulePlanPosts = vi.fn().mockResolvedValue({ total: 1, scheduled: [], failed: [{ id: row.id }] });
    Object.assign(service, { _postsService: { isControlled: vi.fn().mockResolvedValue(false), schedulePlanPosts } });

    await service.resumeIncompleteMaterializations();

    expect(repo.findStaleReadyPlans).toHaveBeenCalledWith(600_000, 172_800_000, 20);
    expect(repo.materializePlanPosts).not.toHaveBeenCalled();
    expect(schedulePlanPosts).toHaveBeenCalledExactlyOnceWith(
      row.organizationId, row.operationPlanId, row.projectId, undefined, undefined, undefined, [row.id], true
    );
    expect(repo.settleRedditPlanSchedule).toHaveBeenCalledExactlyOnceWith(row, true);
  });

  it('resumeIncompleteMaterializations skips a plan whose content was legitimately pruned to empty', async () => {
    const { repo, service } = createGenerationDependencies({
      contentItems: [],
      engagePolicies: [],
      warnings: [],
    });
    const empty = {
      id: 'plan-empty',
      organizationId: 'org-1',
      projectId: 'proj-1',
      status: 'READY',
      planPayload: { contentItems: [] },
    };
    repo.findStaleReadyPlans.mockResolvedValue([empty]);

    await service.resumeIncompleteMaterializations();

    // Never even checked the post count — a plan with no content items has
    // nothing to materialize and this is not a stuck state.
    expect(repo.countPostsForPlan).not.toHaveBeenCalled();
    expect(repo.materializePlanPosts).not.toHaveBeenCalled();
  });

  it('resumeIncompleteMaterializations leaves a fully-committed plan alone', async () => {
    const { repo, service } = createGenerationDependencies({
      contentItems: [],
      engagePolicies: [],
      warnings: [],
    });
    const done = {
      id: 'plan-done',
      organizationId: 'org-1',
      projectId: 'proj-1',
      status: 'READY',
      planPayload: { contentItems: [{ contentId: 'c-1' }] },
    };
    repo.findStaleReadyPlans.mockResolvedValue([done]);
    repo.countPostsForPlan.mockResolvedValue(5);
    repo.countDraftPostsForPlan.mockResolvedValue(0); // every row moved past DRAFT

    await service.resumeIncompleteMaterializations();

    expect(repo.countPostsForPlan).toHaveBeenCalledWith('plan-done');
    expect(repo.countDraftPostsForPlan).toHaveBeenCalledWith('plan-done');
    expect(repo.materializePlanPosts).not.toHaveBeenCalled();
  });

  it('resumeIncompleteMaterializations re-runs a plan that materialized but never got past DRAFT', async () => {
    const { repo, service } = createGenerationDependencies({
      contentItems: [],
      engagePolicies: [],
      warnings: [],
    });
    const halfDone = {
      id: 'plan-half',
      organizationId: 'org-1',
      projectId: 'proj-1',
      status: 'READY',
      planPayload: { contentItems: [{ contentId: 'c-1' }] },
    };
    repo.findStaleReadyPlans.mockResolvedValue([halfDone]);
    repo.countPostsForPlan.mockResolvedValue(3); // Posts exist...
    repo.countDraftPostsForPlan.mockResolvedValue(3); // ...but auto-commit never ran

    await service.resumeIncompleteMaterializations();

    expect(repo.countDraftPostsForPlan).toHaveBeenCalledWith('plan-half');
    expect(repo.materializePlanPosts).toHaveBeenCalledWith(
      halfDone,
      halfDone.planPayload,
      expect.anything()
    );
  });

  // Guards the test seam itself. The override above is applied with `as any`, so
  // renaming or inlining OperationPlanService.redditResolverDeps would turn it
  // into dead code and silently send every generation test back to reddit.com —
  // green in isolation, timing out under load. This fails immediately instead.
    it('routes the resolver probe through redditResolverDeps().fetchPublic', async () => {
      const { service, redditFetchPublic } = createGenerationDependencies({
        contentItems: [
          {
            contentId: 'c-1',
            utcDate: '2030-01-01T10:00:00.000Z',
            themeKey: 'w1:foundations',
            themeTitle: 'A reddit post',
            platforms: [
              {
                id: '11111111-1111-4111-8111-111111111111',
                platform: 'reddit',
                content: 'Body',
                subreddit: 'webdev',
                flairLabel: null,
                titleTag: null,
                tags: null,
                media: null,
                thread: null,
              },
            ],
          },
        ],
        engagePolicies: [],
        warnings: [],
      });

      const { background } = await createAndSettle(service, {
        taskId: 'task-1',
        startAt: '2030-01-01T00:00:00.000Z',
        endAt: '2030-01-02T00:00:00.000Z',
        platforms: ['reddit'],
      });
      await background;

      expect(redditFetchPublic).toHaveBeenCalled();
      // …and every call went to reddit.com through the override, never the real
      // transport, so the suite neither depends on that host nor pays its latency.
      for (const [url] of redditFetchPublic.mock.calls as unknown as [string][]) {
        expect(url).toMatch(/^https:\/\/www\.reddit\.com\//);
      }
    });

});

// ── Platform coverage & cross-platform sharing ──────────────────────────

describe('OperationPlanService._missingPlatformCoverage', () => {
  function createService() {
    return new OperationPlanService({} as any);
  }

  it('returns empty array when every requested platform has at least one post', () => {
    const service = createService();
    const plan = {
      contentItems: [
        {
          contentId: 'D01',
          utcDate: '2030-01-01T00:00:00.000Z',
          themeKey: 'w1:foundations',
          themeTitle: 'Foundations',
          platforms: [
            { id: '00000000-0000-4000-8000-000000000001', platform: 'x', content: 'x post', subreddit: null, flairLabel: null, titleTag: null, tags: null, media: null, thread: null },
            { id: '00000000-0000-4000-8000-000000000002', platform: 'linkedin', content: 'linkedin post', subreddit: null, flairLabel: null, titleTag: null, tags: null, media: null, thread: null },
          ],
        },
        {
          contentId: 'D02',
          utcDate: '2030-01-02T00:00:00.000Z',
          themeKey: 'w1:reddit',
          themeTitle: 'Reddit discussion',
          platforms: [
            { id: '00000000-0000-4000-8000-000000000003', platform: 'reddit', content: 'reddit post', subreddit: 'webdev', flairLabel: null, titleTag: null, tags: null, media: null, thread: null },
          ],
        },
      ],
      engagePolicies: [],
      warnings: [],
    } as any;

    const result = (service as any)._missingPlatformCoverage(plan, ['x', 'linkedin', 'reddit']);
    expect(result).toEqual([]);
  });

  it('returns missing platforms that have zero posts', () => {
    const service = createService();
    const plan = {
      contentItems: [
        {
          contentId: 'D01',
          utcDate: '2030-01-01T00:00:00.000Z',
          themeKey: 'w1:foundations',
          themeTitle: 'Foundations',
          platforms: [
            { id: '00000000-0000-4000-8000-000000000001', platform: 'x', content: 'only X', subreddit: null, flairLabel: null, titleTag: null, tags: null, media: null, thread: null },
          ],
        },
      ],
      engagePolicies: [],
      warnings: [],
    } as any;

    const result = (service as any)._missingPlatformCoverage(plan, ['x', 'linkedin', 'reddit', 'medium']);
    expect(result).toEqual(['linkedin', 'reddit', 'medium']);
  });

  it('returns all requested platforms when contentItems is empty', () => {
    const service = createService();
    const plan = {
      contentItems: [],
      engagePolicies: [],
      warnings: [],
    } as any;

    const result = (service as any)._missingPlatformCoverage(plan, ['x', 'linkedin', 'reddit']);
    expect(result).toEqual(['x', 'linkedin', 'reddit']);
  });

  it('detects a platform only covered in one contentItem across many items', () => {
    const service = createService();
    const plan = {
      contentItems: [
        {
          contentId: 'D01',
          utcDate: '2030-01-01T00:00:00.000Z',
          themeKey: 'w1:day1',
          themeTitle: 'Day 1',
          platforms: [
            { id: '00000000-0000-4000-8000-000000000001', platform: 'x', content: 'day 1 x', subreddit: null, flairLabel: null, titleTag: null, tags: null, media: null, thread: null },
          ],
        },
        {
          contentId: 'D02',
          utcDate: '2030-01-02T00:00:00.000Z',
          themeKey: 'w1:day2',
          themeTitle: 'Day 2',
          platforms: [
            { id: '00000000-0000-4000-8000-000000000002', platform: 'x', content: 'day 2 x', subreddit: null, flairLabel: null, titleTag: null, tags: null, media: null, thread: null },
            { id: '00000000-0000-4000-8000-000000000003', platform: 'reddit', content: 'day 2 reddit', subreddit: 'test', flairLabel: null, titleTag: null, tags: null, media: null, thread: null },
          ],
        },
      ],
      engagePolicies: [],
      warnings: [],
    } as any;

    // linkedin never appears; x appears twice; reddit appears once
    const result = (service as any)._missingPlatformCoverage(plan, ['x', 'reddit', 'linkedin', 'medium']);
    expect(result).toEqual(['linkedin', 'medium']);
  });

  it('a single contentItem with multiple platforms covers all of them', () => {
    const service = createService();
    const plan = {
      contentItems: [
        {
          contentId: 'D01',
          utcDate: '2030-01-01T00:00:00.000Z',
          themeKey: 'w1:cross-platform',
          themeTitle: 'Cross-platform post',
          platforms: [
            { id: '00000000-0000-4000-8000-000000000001', platform: 'x', content: 'x version', subreddit: null, flairLabel: null, titleTag: null, tags: null, media: null, thread: null },
            { id: '00000000-0000-4000-8000-000000000002', platform: 'linkedin', content: 'linkedin version', subreddit: null, flairLabel: null, titleTag: null, tags: null, media: null, thread: null },
            { id: '00000000-0000-4000-8000-000000000003', platform: 'reddit', content: 'reddit version', subreddit: 'webdev', flairLabel: null, titleTag: null, tags: null, media: null, thread: null },
            { id: '00000000-0000-4000-8000-000000000004', platform: 'medium', content: 'medium version', subreddit: null, flairLabel: null, titleTag: null, tags: null, media: null, thread: null },
          ],
        },
      ],
      engagePolicies: [],
      warnings: [],
    } as any;

    const result = (service as any)._missingPlatformCoverage(plan, ['x', 'linkedin', 'reddit', 'medium']);
    expect(result).toEqual([]);
  });
});

describe('OperationPlanService — cross-platform content sharing in create', () => {
  /**
   * Verifies that _validateGeneratedPlan accepts a cross-platform plan
   * where 4 platforms are covered across 2 contentItems (one item carries
   * three platforms, the other carries two). This is the pattern the main
   * prompt now recommends: fewer contentItems, more platforms per item.
   */
  it('_validateGeneratedPlan accepts cross-platform contentItems (multiple platforms per item)', () => {
    const svc = new OperationPlanService({} as any);
    const plan = {
      goal: { title: 'Test', description: 'Test desc', targetScore: 72 },
      contentItems: [
        {
          contentId: 'D01',
          utcDate: '2030-01-01T00:00:00.000Z',
          themeKey: 'w1:data-story',
          themeTitle: 'Our GEO score improved 12 points',
          platforms: [
            { id: '00000000-0000-4000-8000-c0be00000001', platform: 'x', content: 'Short x post', subreddit: null, flairLabel: null, titleTag: null, tags: null, media: null, thread: null },
            { id: '00000000-0000-4000-8000-c0be00000002', platform: 'linkedin', content: 'LinkedIn version of the same story', subreddit: null, flairLabel: null, titleTag: null, tags: null, media: null, thread: null },
            { id: '00000000-0000-4000-8000-c0be00000003', platform: 'medium', content: 'Long-form medium article about GEO journey', subreddit: null, flairLabel: null, titleTag: null, tags: null, media: null, thread: null },
          ],
        },
        {
          contentId: 'D02',
          utcDate: '2030-01-02T00:00:00.000Z',
          themeKey: 'w1:reddit-ama',
          themeTitle: 'We built an AI-citable knowledge base — AMA',
          platforms: [
            { id: '00000000-0000-4000-8000-c0be00000004', platform: 'reddit', content: 'Reddit self-post about knowledge base', subreddit: 'webdev', flairLabel: null, titleTag: null, tags: null, media: null, thread: null },
            { id: '00000000-0000-4000-8000-c0be00000005', platform: 'x', content: 'X promo for the Reddit AMA', subreddit: null, flairLabel: null, titleTag: null, tags: null, media: null, thread: null },
          ],
        },
      ],
      engagePolicies: [],
      warnings: [],
    };

    const start = new Date('2030-01-01T00:00:00.000Z');
    const end = new Date('2030-01-02T00:00:00.000Z');
    // This must NOT throw — all 4 requested platforms are present
    (svc as any)._validateGeneratedPlan(plan, ['x', 'linkedin', 'reddit', 'medium'], start, end);
    expect(true).toBe(true); // reached without rejection
  });

  /**
   * Verifies that _validateGeneratedPlan REJECTS a plan missing platforms.
   * This is the gate that prevents billing a plan with zero content for
   * some requested platforms.
   */
  it('_validateGeneratedPlan rejects a plan with missing platform coverage', () => {
    const svc = new OperationPlanService({} as any);
    const plan = {
      goal: { title: 'Test', description: 'Test desc', targetScore: 72 },
      contentItems: [
        {
          contentId: 'D01',
          utcDate: '2030-01-01T00:00:00.000Z',
          themeKey: 'w1:intro',
          themeTitle: 'Intro',
          platforms: [
            { id: '00000000-0000-4000-8000-c0be00000001', platform: 'x', content: 'Only X', subreddit: null, flairLabel: null, titleTag: null, tags: null, media: null, thread: null },
            { id: '00000000-0000-4000-8000-c0be00000002', platform: 'reddit', content: 'Only Reddit', subreddit: 'test', flairLabel: null, titleTag: null, tags: null, media: null, thread: null },
          ],
        },
      ],
      engagePolicies: [],
      warnings: [],
    };

    const start = new Date('2030-01-01T00:00:00.000Z');
    const end = new Date('2030-01-02T00:00:00.000Z');
    expect(() => {
      (svc as any)._validateGeneratedPlan(plan, ['x', 'reddit', 'linkedin', 'medium'], start, end);
    }).toThrow('Generated plan produced no content for requested platform(s): linkedin, medium');
  });

  /**
   * The classic bug scenario: x and reddit are covered; linkedin and
   * medium are not. The validation MUST catch this.
   */
  it('detects missing linkedin and medium when only x and reddit are covered', () => {
    const svc = new OperationPlanService({} as any);
    const plan = {
      contentItems: [
        {
          contentId: 'D01',
          utcDate: '2030-01-01T00:00:00.000Z',
          themeKey: 'w1:intro',
          themeTitle: 'Introduction',
          platforms: [
            { id: '00000000-0000-4000-8000-c0be00000001', platform: 'x', content: 'intro on X', subreddit: null, flairLabel: null, titleTag: null, tags: null, media: null, thread: null },
            { id: '00000000-0000-4000-8000-c0be00000002', platform: 'reddit', content: 'intro on Reddit', subreddit: 'test', flairLabel: null, titleTag: null, tags: null, media: null, thread: null },
          ],
        },
      ],
      engagePolicies: [],
      warnings: [],
    } as any;

    const missing = (svc as any)._missingPlatformCoverage(plan, ['x', 'reddit', 'linkedin', 'medium']);
    expect(missing).toEqual(['linkedin', 'medium']);
  });
});

describe('Brand plan renewal', () => {
  it('reopens only billing on the original plan even after its start', async () => {
    const failed = makePlan({ startsAt: new Date('2020-01-01'), status: 'BILLING_FAILED' });
    const repo = {
      getById: vi.fn().mockResolvedValue(failed),
      retryFailedBilling: vi.fn().mockResolvedValue({ ...failed, status: 'BILLING_PENDING' }),
    };
    const service = new OperationPlanService(repo as any);
    await expect(service.retryPlanBilling('org-1', 'different-project', failed.id)).rejects.toThrow('Operation plan not found');
    expect(await service.retryPlanBilling('org-1', failed.projectId, failed.id)).toMatchObject({
      id: failed.id, status: 'BILLING_PENDING',
    });
    expect(repo.retryFailedBilling).toHaveBeenCalledExactlyOnceWith(failed);
  });

  function setup(plan: ReturnType<typeof makePlan> | null) {
    const repo = { latestPlanWindow: vi.fn().mockResolvedValue(plan), getById: vi.fn().mockResolvedValue(plan) };
    const projects = { isProjectActive: vi.fn().mockResolvedValue(true) };
    const engage = {
      listPlanRenewalProjects: vi.fn().mockResolvedValue([{ organizationId: 'org-1', projectId: 'proj-1' }]),
      listEnabledPlanKeywords: vi.fn().mockResolvedValue([{ keyword: 'brand' }]),
      claimPlanRenewalCheck: vi.fn().mockResolvedValue({}),
      finishPlanRenewalCheck: vi.fn().mockResolvedValue(undefined),
    };
    const credit = {
      hasCredits: vi.fn().mockResolvedValue(true),
      resolveOwnerUserId: vi.fn().mockResolvedValue('owner'),
    };
    const client = {
      getUserCreditPackage: vi.fn().mockResolvedValue({
        status: 'active', periodStart: '2020-01-01', periodEnd: '2040-01-01',
      }),
    };
    const service = new OperationPlanService(repo as any, client as any, credit as any, undefined, undefined,
      engage as any, undefined, undefined, undefined, projects as any);
    const create = vi.spyOn(service, 'create').mockResolvedValue({} as any);
    return { service, create, projects, repo, credit, engage, client };
  }

  it.each([1, 2, 3, 4])('continues a %i-week selection without overlapping UTC dates', async (weeks) => {
    const endsAt = new Date('2030-02-01T00:00:00Z');
    const { service, create } = setup(makePlan({
      startsAt: new Date(+endsAt - weeks * 7 * 86400000), endsAt,
      planPayload: { inputKeywords: ['brand'] },
    }));
    await service.renewDuePlans(new Date(+endsAt - 86400001));
    expect(create).not.toHaveBeenCalled();
    await service.renewDuePlans(new Date(+endsAt - 86400000));
    expect(create).toHaveBeenCalledWith('org-1', 'proj-1', {
      taskId: 'task-1', platforms: ['x'], keywords: ['brand'],
      startAt: '2030-02-01T00:00:00.000Z',
      endAt: new Date(+endsAt + weeks * 7 * 86400000).toISOString(),
    }, { renewedFrom: 'plan-1' });
  });

  it('does not renew the seven-day analysis bootstrap without a picker schedule', async () => {
    const { service, create, projects } = setup(makePlan({
      startsAt: new Date('2030-01-01T07:02:03Z'), endsAt: new Date('2030-01-08T07:02:03Z'),
    }));
    await service.renewDuePlans(new Date('2030-01-09'));
    expect(projects.isProjectActive).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  it('starts exactly one millisecond after a stored inclusive end', async () => {
    const { service, create } = setup(makePlan({ endsAt: new Date('2026-07-26T23:59:59.999Z') }));
    await service.renewDuePlans(new Date('2026-07-26'));
    expect(create.mock.calls[0][2].startAt).toBe('2026-07-27T00:00:00.000Z');
  });

  it('skips missed periods and keeps the inclusive renewal period on resume', async () => {
    const { service, create } = setup(makePlan({ endsAt: new Date('2026-07-26T23:59:59.999Z') }));
    await service.renewDuePlans(new Date('2030-04-01T12:00:00Z'));
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0][2]).toMatchObject({
      startAt: '2030-04-02T00:00:00.000Z', endAt: '2030-04-09T00:00:00.000Z',
    });
  });

  it('waits for the backoff before retrying a failed renewal using its original source', async () => {
    const updatedAt = new Date('2030-01-07T12:00:00Z');
    const { service, create, repo } = setup(makePlan({
      id: 'renewal', status: 'FAILED', updatedAt, planPayload: { renewedFrom: 'plan-1' },
    }));
    repo.getById.mockResolvedValue(makePlan({
      startsAt: new Date('2030-01-01'), endsAt: new Date('2030-01-08'),
    }));
    await service.renewDuePlans(new Date('2030-01-07T12:14:59Z'));
    expect(create).not.toHaveBeenCalled();
    await service.renewDuePlans(new Date('2030-01-07T12:15:00Z'));
    expect(create).toHaveBeenCalledWith('org-1', 'proj-1', expect.objectContaining({
      startAt: '2030-01-08T00:00:00.000Z',
    }), { renewedFrom: 'plan-1', retryVersion: updatedAt });
    repo.latestPlanWindow.mockResolvedValue(makePlan({
      status: 'FAILED', updatedAt, planPayload: { renewedFrom: 'plan-1', renewalAttempts: 3 },
    }));
    await service.renewDuePlans(new Date('2030-01-07T15:00:00Z'));
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('pauses an expired subscription before checking the balance or generating', async () => {
    const { service, create, client, credit, engage } = setup(makePlan({
      startsAt: new Date('2030-01-01'), endsAt: new Date('2030-01-08'),
    }));
    client.getUserCreditPackage.mockResolvedValue({
      status: 'active', periodStart: '2029-12-01', periodEnd: '2030-01-07T12:00:00Z',
    });
    await service.renewDuePlans(new Date('2030-01-07T12:00:00Z'));
    expect(credit.hasCredits).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expect(engage.finishPlanRenewalCheck).toHaveBeenCalledWith('org-1', 'proj-1', {}, 'RENEWAL_SUBSCRIPTION_REQUIRED');
  });

  it('checks the balance before looking up keywords or starting a renewal', async () => {
    const { service, create, credit, engage } = setup(makePlan({
      startsAt: new Date('2030-01-01'), endsAt: new Date('2030-01-08'),
    }));
    credit.hasCredits.mockResolvedValue(false);
    await service.renewDuePlans(new Date('2030-01-07T12:00:00Z'));
    expect(credit.hasCredits).toHaveBeenCalledWith('org-1');
    expect(engage.listEnabledPlanKeywords).not.toHaveBeenCalled();
    expect(engage.finishPlanRenewalCheck).toHaveBeenCalledWith('org-1', 'proj-1', {}, 'INSUFFICIENT_CREDIT');
    expect(create).not.toHaveBeenCalled();
  });

  it('ignores absent, in-flight, failed and not yet due plans', async () => {
    for (const plan of [null, ...['GENERATING', 'BILLING_PENDING', 'FAILED', 'READY'].map(status =>
      makePlan({ status, endsAt: new Date('2026-07-27T00:00:00Z') }))]) {
      const { service, create } = setup(plan);
      await service.renewDuePlans(new Date(plan?.status === 'READY' ? '2026-07-25' : '2026-07-28'));
      expect(create).not.toHaveBeenCalled();
    }
  });
});
