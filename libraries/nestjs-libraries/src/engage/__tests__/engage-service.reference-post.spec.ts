import { describe, it, expect, vi, beforeEach } from 'vitest';
import { BadRequestException, InternalServerErrorException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CreatePostDto } from '@gitroom/nestjs-libraries/dtos/posts/create.post.dto';
import { EngageService } from '../engage.service';
import { TooSimilarToReferenceError } from '../engage-reference-post.service';

// Pins EngageService.generateReferencePost's own wiring — generate, bill,
// AND persist as an account-less draft, all in one call (no separate
// save-generated-post — see docs/engage/reference-post-generation.md §5/§7.1).
// The controller spec (which mocks EngageService entirely) and the
// EngageReferencePostService spec (which knows nothing about billing/repo/
// post-creation wiring) can't cover this.

// EngageService builds its own storage via UploadFactory.createStorage() as
// a class field (not constructor-injected, same as agent.graph.service.ts),
// so §6.1's media-reuse tests need to mock the module itself to control
// uploadSimple.
const uploadSimple = vi.fn();
vi.mock('@gitroom/nestjs-libraries/upload/upload.factory', () => ({
  UploadFactory: { createStorage: () => ({ uploadSimple }) },
}));

// The SSRF-guarded downloader has its own dedicated suite
// (safe-media-fetch.spec.ts); here it is mocked so these tests exercise
// EngageService's own orchestration without real DNS/HTTP.
const fetchMediaAsDataUri = vi.fn();
vi.mock('@gitroom/nestjs-libraries/engage/safe-media-fetch', () => ({
  fetchMediaAsDataUri: (...args: any[]) => fetchMediaAsDataUri(...args),
}));

// The mp4→gif transcode shells out to ffmpeg and has its own suite
// (x-animated-gif.spec.ts, which runs the real binary when one is present).
// Here only the DECISION matters: does an X animated GIF get transcoded, and
// what happens when it cannot be. The url helpers stay real — they are pure
// regex and mocking them would hide a convention change.
const transcodeMp4ToAnimatedGif = vi.fn(async () => null as Buffer | null);
vi.mock('@gitroom/nestjs-libraries/engage/x-animated-gif', async (orig) => ({
  ...((await orig()) as object),
  transcodeMp4ToAnimatedGif: (...a: any[]) => transcodeMp4ToAnimatedGif(...a),
}));

function buildService(deps: {
  repo?: Record<string, any>;
  posts?: Record<string, any>;
  aisee?: Record<string, any>;
  referencePost?: Record<string, any>;
  media?: Record<string, any> | null;
} = {}) {
  const repo = {
    getOpportunityById: vi.fn(async () => ({
      id: 'opp1',
      platform: 'x',
      externalPostUrl: 'https://x.com/coolwriter/status/1',
      authorUsername: 'coolwriter',
      title: null,
      postContent: 'The market for handmade ceramics quietly tripled.',
    })),
    getOpportunityMediaUrls: vi.fn(async () => []),
    attachReferenceOpportunity: vi.fn(async () => undefined),
    ...deps.repo,
  };
  const posts = {
    findFreeDateTime: vi.fn(async () => '2026-09-05T10:00:00.000Z'),
    mapTypeToPost: vi.fn(async (dto: any) => dto),
    createPost: vi.fn(async () => [{ postId: 'post1' }]),
    ...deps.posts,
  };
  const aisee = {
    // Default: the org can pay. The pre-flight gate runs before generation, so
    // without this every existing case would be refused before reaching the
    // behaviour it is actually asserting.
    hasCredits: vi.fn(async () => true),
    billCollectedUsages: vi.fn(async () => ({})),
    ...deps.aisee,
  };
  const referencePost = {
    generate: vi.fn(async () => ({
      text: 'an original take on ceramics pricing',
      parts: ['an original take on ceramics pricing'],
      usages: [
        {
          promptTokens: 100,
          completionTokens: 40,
          totalTokens: 140,
          provider: 'anthropic',
          model: 'claude-sonnet-4-6',
        },
      ],
    })),
    ...deps.referencePost,
  };
  const media =
    deps.media === null
      ? undefined
      : {
          saveFile: vi.fn(async (org: string, name: string, path: string) => ({
            id: `media-${name}`,
            name,
            path,
          })),
          ...deps.media,
        };

  const service = new EngageService(
    repo as any,
    {} as any, // temporal
    posts as any,
    {} as any, // post overage
    {} as any, // entitlement
    undefined,
    undefined,
    undefined,
    aisee as any,
    referencePost as any,
    media as any
  );

  return { service, repo, posts, aisee, referencePost, media };
}

const ORG = { id: 'org1' } as any;
const GEN_DTO = { strategy: 'EXPERT_ANSWER', brandStrength: 1, outputLength: 260 } as any;

beforeEach(() => {
  uploadSimple.mockReset();
  transcodeMp4ToAnimatedGif.mockReset();
  transcodeMp4ToAnimatedGif.mockResolvedValue(null);
  fetchMediaAsDataUri.mockReset();
  // Default: the guarded download succeeds, yielding an inert data: URI.
  fetchMediaAsDataUri.mockImplementation(
    async (url: string) => `data:image/jpeg;base64,${Buffer.from(url).toString('base64')}`
  );
});

describe('EngageService.generateReferencePost', () => {
  it.each(['youtube', 'tiktok'])('requires a text target for a %s reference before generating, saving or billing', async platform => {
    const getOpportunityById = vi.fn(async () => ({
      id: 'opp1',
      platform,
      externalPostUrl: platform === 'tiktok' ? 'https://www.tiktok.com/@creator/video/7716527102622846216' : 'https://www.youtube.com/watch?v=example',
      authorUsername: 'creator',
      postContent: 'Video transcript',
    }));
    const { service, posts, aisee, referencePost } = buildService({
      repo: { getOpportunityById },
    });

    await expect(
      service.generateReferencePost(ORG, 'user1', 'opp1', GEN_DTO)
    ).rejects.toMatchObject({ status: 400 });
    await expect(service.generateReferencePost(ORG, 'user1', 'opp1', { ...GEN_DTO, targetPlatform: platform as 'youtube' | 'tiktok' }))
      .rejects.toMatchObject({ response: { code: 'reference_post_target_required' } });
    expect(referencePost.generate).not.toHaveBeenCalled();
    expect(posts.createPost).not.toHaveBeenCalled();
    expect(aisee.billCollectedUsages).not.toHaveBeenCalled();

    await service.generateReferencePost(ORG, 'user1', 'opp1', {
      ...GEN_DTO, targetPlatform: 'x',
    });
    expect(posts.mapTypeToPost).toHaveBeenCalledWith(
      expect.objectContaining({
        posts: [expect.objectContaining({ providerIdentifier: 'x' })],
      }), ORG.id
    );
    expect(aisee.billCollectedUsages).toHaveBeenCalledTimes(1);
  });

  it('resolves the opportunity, generates with strategy/brandStrength, and bills exactly the reported usages', async () => {
    const { service, aisee, referencePost } = buildService();

    const result = await service.generateReferencePost(ORG, 'user1', 'opp1', GEN_DTO);

    expect(result.text).toBe('an original take on ceramics pricing');
    expect(referencePost.generate).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'opp1', platform: 'x' }),
      {
        strategy: 'EXPERT_ANSWER',
        // Defaulted to the opportunity's own platform — an omitted
        // targetPlatform keeps the original a→a behaviour.
        targetPlatform: 'x',
        sourceAdaptation: 'REFRAME',
        brandStrength: 1,
        mentions: undefined,
        outputLength: 260,
        thread: false,
        maxThreadParts: undefined,
        // The X account's post ceiling, resolved per request. 280 here because
        // this build wires no integration service, which is the same fallback
        // an org with no reported reading gets — X's free tier, and the safe
        // direction to be wrong in.
        maxWeighted: 280,
        signal: undefined,
      }
    );
    expect(aisee.billCollectedUsages).toHaveBeenCalledTimes(1);
    const [opts, usages] = aisee.billCollectedUsages.mock.calls[0];
    expect(opts).toMatchObject({
      userId: 'org1',
      businessType: 'ai_copywriting',
      subType: 'post_gen_reference',
      relatedId: 'opp1',
      data: { platform: 'x', strategy: 'EXPERT_ANSWER', sourceAdaptation: 'REFRAME' },
    });
    expect(usages).toEqual([
      {
        servicer: 'anthropic',
        provider: 'anthropic',
        model: 'claude-sonnet-4-6',
        type: 'text',
        billing_mode: 'per_token',
        method: 'messages.create',
        usage: { prompt_tokens: 100, completion_tokens: 40, total_tokens: 140 },
      },
    ]);
  });

  it("writes to the ACCOUNT's ceiling when the request carries one", async () => {
    // X grants 280 weighted characters without a subscription and 25000 with
    // one, so the same request has to produce a different post depending on
    // which account will publish it. The web app reads that live from the
    // extension and sends it; nothing here looks it up.
    const { service, referencePost } = buildService();

    await service.generateReferencePost(ORG, 'user1', 'opp1', {
      ...GEN_DTO,
      maxWeighted: 25000,
    });

    expect(referencePost.generate).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ maxWeighted: 25000 })
    );
  });

  it('ignores a ceiling past anything X grants', async () => {
    // Client-supplied, so it is bounded rather than trusted: a value outside
    // the range X is known to hand out is a bug or a stale client, never a more
    // generous account, and honouring it would write a post that cannot send.
    const { service, referencePost } = buildService();

    await service.generateReferencePost(ORG, 'user1', 'opp1', {
      ...GEN_DTO,
      maxWeighted: 1_000_000,
    });

    expect(referencePost.generate).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ maxWeighted: 280 })
    );
  });

  it('still returns the generated text when billing itself fails (best-effort)', async () => {
    const { service, aisee } = buildService({
      aisee: {
        billCollectedUsages: vi.fn(async () => {
          throw new Error('aisee unreachable');
        }),
      },
    });

    const result = await service.generateReferencePost(ORG, 'user1', 'opp1', GEN_DTO);
    expect(result.text).toBe('an original take on ceramics pricing');
    expect(aisee.billCollectedUsages).toHaveBeenCalledTimes(1);
  });

  it('does not call billCollectedUsages when generation produced no usage entries', async () => {
    const { service, aisee } = buildService({
      referencePost: {
        generate: vi.fn(async () => ({ text: '', parts: [], usages: [] })),
      },
    });

    await service.generateReferencePost(ORG, 'user1', 'opp1', GEN_DTO);
    expect(aisee.billCollectedUsages).not.toHaveBeenCalled();
  });

  it('still bills the usages attached to a ReferencePostGenerationError before rethrowing (e.g. TooSimilarToReferenceError)', async () => {
    const failedUsages = [
      {
        promptTokens: 100,
        completionTokens: 40,
        totalTokens: 140,
        provider: 'anthropic',
        model: 'claude-sonnet-4-6',
      },
      {
        promptTokens: 90,
        completionTokens: 35,
        totalTokens: 125,
        provider: 'anthropic',
        model: 'claude-sonnet-4-6',
      },
    ];
    const { service, aisee, posts } = buildService({
      referencePost: {
        generate: vi.fn(async () => {
          throw new TooSimilarToReferenceError(failedUsages as any);
        }),
      },
    });

    await expect(
      service.generateReferencePost(ORG, 'user1', 'opp1', GEN_DTO)
    ).rejects.toBeInstanceOf(TooSimilarToReferenceError);

    expect(aisee.billCollectedUsages).toHaveBeenCalledTimes(1);
    const [, usages] = aisee.billCollectedUsages.mock.calls[0];
    expect(usages).toHaveLength(2);
    // A failed generation never reaches persistence — nothing to save.
    expect(posts.createPost).not.toHaveBeenCalled();
  });

  it('does not attempt to bill when the failure carries no usages', async () => {
    const { service, aisee } = buildService({
      referencePost: {
        generate: vi.fn(async () => {
          throw new Error('no LLM provider configured');
        }),
      },
    });

    await expect(
      service.generateReferencePost(ORG, 'user1', 'opp1', GEN_DTO)
    ).rejects.toThrow('no LLM provider configured');
    expect(aisee.billCollectedUsages).not.toHaveBeenCalled();
  });

  describe('persistence (no separate save-generated-post — this call does it all)', () => {
    it('persists an account-less DRAFT post with the generated text', async () => {
      const { service, posts } = buildService();

      await service.generateReferencePost(ORG, 'user1', 'opp1', GEN_DTO);

      expect(posts.findFreeDateTime).toHaveBeenCalledWith('org1', undefined, undefined);
      const [dto, orgId] = posts.mapTypeToPost.mock.calls[0];
      expect(orgId).toBe('org1');
      expect(dto.type).toBe('draft');
      expect(dto.source).toBe('calendar');
      expect(dto.date).toBe('2026-09-05T10:00:00.000Z');
      expect(dto.posts[0].integration).toBeUndefined();
      expect(dto.posts[0].providerIdentifier).toBe('x');
      // Reference posts are initially account-less, but their settings still
      // have to be valid when the client later binds an account and re-submits
      // the draft through POST /api/posts.
      expect(dto.posts[0].settings).toEqual({
        __type: 'x',
        who_can_reply_post: 'everyone',
      });
      expect(dto.posts[0].value[0].content).toBe('an original take on ceramics pricing');
      expect(posts.createPost).toHaveBeenCalledWith('org1', dto, 'user1');
    });

    it.each([
      ['x', 'https://x.com/coolwriter/status/1'],
      ['reddit', 'https://www.reddit.com/r/typescript/comments/abc123/a_post/'],
      ['medium', 'https://medium.com/@writer/a-post-123'],
      ['quora', 'https://www.quora.com/A-question'],
      ['linkedin', 'https://www.linkedin.com/posts/writer_activity-123'],
      ['devto', 'https://dev.to/writer/a-post'],
      ['hackernews', 'https://news.ycombinator.com/item?id=123'],
    ])(
      'persists valid POST /posts settings for a %s reference',
      async (platform, externalPostUrl) => {
        const { service, posts } = buildService({
          repo: {
            getOpportunityById: vi.fn(async () => ({
              id: 'opp1',
              platform,
              externalPostUrl,
              authorUsername: 'writer',
              title: 'A useful generated post title',
              postContent: 'Reference content.',
            })),
          },
        });

        await service.generateReferencePost(ORG, 'user1', 'opp1', GEN_DTO);

        const [generatedDto] = posts.mapTypeToPost.mock.calls[0];
        const errors = await validate(
          plainToInstance(CreatePostDto, { ...generatedDto, type: 'schedule' })
        );
        expect(errors).toEqual([]);
      }
    );

    it('attaches referenceOpportunityId and a content snapshot to the created post', async () => {
      const { service, repo } = buildService();

      await service.generateReferencePost(ORG, 'user1', 'opp1', GEN_DTO);

      expect(repo.attachReferenceOpportunity).toHaveBeenCalledWith('post1', {
        opportunityId: 'opp1',
        platform: 'x',
        externalPostUrl: 'https://x.com/coolwriter/status/1',
        authorUsername: 'coolwriter',
        snapshotTitle: null,
        snapshotContent: 'The market for handmade ceramics quietly tripled.',
      });
    });

    it('returns the created postId alongside the text', async () => {
      const { service } = buildService();

      const result = await service.generateReferencePost(ORG, 'user1', 'opp1', GEN_DTO);
      expect(result).toEqual({
        text: 'an original take on ceramics pricing',
        postId: 'post1',
        parts: ['an original take on ceramics pricing'],
        thread: false,
      });
    });

    // Regression: a project whose IntegrationProject bindings carry no
    // postingTimes yields an empty schedule set, and findFreeDateTime walks
    // 365 days finding nothing and throws BadRequestException. That used to
    // sink the whole call — AFTER the model had run and the org had been
    // BILLED — surfacing to the client as an opaque `generation_failed`.
    it('falls back to a placeholder date when no posting-time slot can be resolved', async () => {
      const { service, posts, aisee } = buildService({
        posts: {
          findFreeDateTime: vi.fn(async () => {
            throw new BadRequestException(
              'No available posting time slot found within the next 365 days'
            );
          }),
        },
      });

      const result = await service.generateReferencePost(ORG, 'user1', 'opp1', {
        ...GEN_DTO,
        projectId: 'project1',
      });

      expect(result.postId).toBe('post1');
      // The generation was still billed, and the post still persisted.
      expect(aisee.billCollectedUsages).toHaveBeenCalledTimes(1);
      const [dto] = posts.mapTypeToPost.mock.calls[0];
      expect(dto.type).toBe('draft');
      expect(dto.date).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00$/);
    });

    it('throws when post creation fails to return a postId', async () => {
      const { service } = buildService({
        posts: { createPost: vi.fn(async () => []) },
      });

      await expect(
        service.generateReferencePost(ORG, 'user1', 'opp1', GEN_DTO)
      ).rejects.toBeInstanceOf(InternalServerErrorException);
    });

    // Billing used to fire the moment generation returned, so any failure in
    // the persistence steps below it charged the user for a post they never
    // received — and every one of those failures is our own bug or
    // misconfiguration, not something they asked for.
    it('does NOT bill when the post fails to persist', async () => {
      const { service, aisee } = buildService({
        posts: { createPost: vi.fn(async () => []) },
      });

      await expect(
        service.generateReferencePost(ORG, 'user1', 'opp1', GEN_DTO)
      ).rejects.toBeInstanceOf(InternalServerErrorException);

      expect(aisee.billCollectedUsages).not.toHaveBeenCalled();
    });

    it('does NOT bill when attaching the reference provenance fails', async () => {
      const { service, aisee } = buildService({
        repo: {
          attachReferenceOpportunity: vi.fn(async () => {
            throw new Error('db unreachable');
          }),
        },
      });

      await expect(
        service.generateReferencePost(ORG, 'user1', 'opp1', GEN_DTO)
      ).rejects.toThrow('db unreachable');

      expect(aisee.billCollectedUsages).not.toHaveBeenCalled();
    });

    it('bills only AFTER the post is persisted', async () => {
      const order: string[] = [];
      const { service } = buildService({
        posts: {
          createPost: vi.fn(async () => {
            order.push('createPost');
            return [{ postId: 'post1' }];
          }),
        },
        repo: {
          attachReferenceOpportunity: vi.fn(async () => {
            order.push('attach');
          }),
        },
        aisee: {
          billCollectedUsages: vi.fn(async () => {
            order.push('bill');
            return {};
          }),
        },
      });

      await service.generateReferencePost(ORG, 'user1', 'opp1', GEN_DTO);

      expect(order).toEqual(['createPost', 'attach', 'bill']);
    });
  });

  describe('truncated threads (droppedParts)', () => {
    it('forwards droppedParts and persists only the parts that survived', async () => {
      const { service, posts } = buildService({
        referencePost: {
          generate: vi.fn(async () => ({
            text: 'anchor\n\nsecond',
            parts: ['anchor', 'second'],
            usages: [],
            droppedParts: 2,
          })),
        },
      });

      const result = await service.generateReferencePost(ORG, 'user1', 'opp1', {
        ...GEN_DTO,
        thread: true,
      } as any);

      expect(result.droppedParts).toBe(2);
      const [dto] = posts.mapTypeToPost.mock.calls[0];
      expect(dto.posts[0].value).toHaveLength(2);
    });

    it('omits droppedParts entirely on a clean generation', async () => {
      const { service } = buildService();

      const result = await service.generateReferencePost(ORG, 'user1', 'opp1', GEN_DTO);

      expect(result).not.toHaveProperty('droppedParts');
    });
  });

  describe('source adaptation', () => {
    it('resolves the default (REFRAME) once and uses it for BOTH generation and the billing record', async () => {
      const { service, referencePost, aisee } = buildService();

      await service.generateReferencePost(ORG, 'user1', 'opp1', GEN_DTO);

      expect(referencePost.generate).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ sourceAdaptation: 'REFRAME' })
      );
      const [opts] = aisee.billCollectedUsages.mock.calls[0];
      expect(opts.data.sourceAdaptation).toBe('REFRAME');
    });

    it('forwards an explicitly requested mode', async () => {
      const { service, referencePost, aisee } = buildService();

      await service.generateReferencePost(ORG, 'user1', 'opp1', {
        ...GEN_DTO,
        sourceAdaptation: 'FRESH_ANGLE',
      });

      expect(referencePost.generate).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ sourceAdaptation: 'FRESH_ANGLE' })
      );
      const [opts] = aisee.billCollectedUsages.mock.calls[0];
      expect(opts.data.sourceAdaptation).toBe('FRESH_ANGLE');
    });

    it('bills the mode that ACTUALLY ran when an internal caller sends an invalid one', async () => {
      // Regression: the service used to resolve with a plain `?? DEFAULT`
      // while the generator separately validated the value, so an internal
      // caller (which bypasses the DTO's @IsIn) got REFRAME generated and
      // its own bogus string billed — audit data for a mode that never ran.
      const { service, referencePost, aisee } = buildService();

      await service.generateReferencePost(ORG, 'user1', 'opp1', {
        ...GEN_DTO,
        sourceAdaptation: 'CLOSE',
      } as any);

      expect(referencePost.generate).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ sourceAdaptation: 'REFRAME' })
      );
      const [opts] = aisee.billCollectedUsages.mock.calls[0];
      expect(opts.data.sourceAdaptation).toBe('REFRAME');
    });

    it('records the mode on a FAILED generation too (that spend is billed as well)', async () => {
      const { service, aisee } = buildService({
        referencePost: {
          generate: vi.fn(async () => {
            throw new TooSimilarToReferenceError([
              {
                promptTokens: 100,
                completionTokens: 40,
                totalTokens: 140,
                provider: 'anthropic',
                model: 'claude-sonnet-4-6',
              },
            ] as any);
          }),
        },
      });

      await expect(
        service.generateReferencePost(ORG, 'user1', 'opp1', {
          ...GEN_DTO,
          sourceAdaptation: 'PRESERVE_STRUCTURE',
        })
      ).rejects.toBeInstanceOf(TooSimilarToReferenceError);

      const [opts] = aisee.billCollectedUsages.mock.calls[0];
      expect(opts.data.sourceAdaptation).toBe('PRESERVE_STRUCTURE');
    });
  });

  // Thread support (§9's V1 "no thread expansion" is lifted): `thread: true`
  // asks for a native chain, and whether the PLATFORM can publish one is
  // decided by the shared capability rule, not by this feature.
  describe('thread generation (thread / maxThreadParts)', () => {
    const THREAD_PARTS = ['anchor post', 'follow-up one', 'follow-up two'];

    function buildThreadService(overrides: Record<string, any> = {}) {
      return buildService({
        referencePost: {
          generate: vi.fn(async () => ({
            text: THREAD_PARTS.join('\n\n'),
            parts: THREAD_PARTS,
            usages: [],
          })),
        },
        ...overrides,
      });
    }

    it('asks the generator for a thread and forwards the requested post count', async () => {
      const { service, referencePost } = buildThreadService();

      await service.generateReferencePost(ORG, 'user1', 'opp1', {
        ...GEN_DTO,
        thread: true,
        maxThreadParts: 3,
      });

      expect(referencePost.generate).toHaveBeenCalledWith(
        expect.objectContaining({ platform: 'x' }),
        expect.objectContaining({ thread: true, maxThreadParts: 3 })
      );
    });

    // A short chain is not an error — but it must not be silent either, or it
    // is exactly the "I asked for 5 and got 2" mystery this replaced.
    it('passes the generator-reported shortfall through to the caller', async () => {
      const { service } = buildThreadService({
        referencePost: {
          generate: vi.fn(async () => ({
            text: 'anchor post\n\nfollow-up one',
            parts: ['anchor post', 'follow-up one'],
            usages: [],
            requestedParts: 5,
          })),
        },
      });

      const result = await service.generateReferencePost(ORG, 'user1', 'opp1', {
        ...GEN_DTO,
        thread: true,
        maxThreadParts: 5,
      });

      expect(result.parts).toHaveLength(2);
      expect(result.requestedParts).toBe(5);
    });

    it('omits requestedParts when the chain came back at full length', async () => {
      const { service } = buildThreadService();

      const result = await service.generateReferencePost(ORG, 'user1', 'opp1', {
        ...GEN_DTO,
        thread: true,
        maxThreadParts: 3,
      });

      expect(result.requestedParts).toBeUndefined();
    });

    it('persists the chain as one value entry per part, in publish order', async () => {
      const { service, posts } = buildThreadService();

      const result = await service.generateReferencePost(ORG, 'user1', 'opp1', {
        ...GEN_DTO,
        thread: true,
      });

      const [dto] = posts.mapTypeToPost.mock.calls[0];
      // createOrUpdatePost turns entries 2..N into parentPostId-chained rows —
      // one value entry per part IS how a thread is stored in this app.
      expect(dto.posts[0].value.map((v: any) => v.content)).toEqual(THREAD_PARTS);
      expect(result.thread).toBe(true);
      expect(result.parts).toEqual(THREAD_PARTS);
      expect(result.text).toBe(THREAD_PARTS.join('\n\n'));
      // Still ONE draft from the caller's point of view — the root id.
      expect(result.postId).toBe('post1');
    });

    it('attaches reference media to the ANCHOR only (thread continuations are text-only)', async () => {
      const { service, posts } = buildThreadService({
        repo: {
          getOpportunityMediaUrls: vi.fn(async () => [
            'https://pbs.twimg.com/media/one.jpg',
          ]),
        },
      });
      uploadSimple.mockResolvedValueOnce('https://cdn.example.com/uploads/one.jpg');

      await service.generateReferencePost(ORG, 'user1', 'opp1', {
        ...GEN_DTO,
        thread: true,
        includeReferenceMedia: true,
      });

      const [dto] = posts.mapTypeToPost.mock.calls[0];
      expect(dto.posts[0].value[0].image).toEqual([
        { id: 'media-one.jpg', path: 'https://cdn.example.com/uploads/one.jpg' },
      ]);
      expect(dto.posts[0].value[1].image).toEqual([]);
      expect(dto.posts[0].value[2].image).toEqual([]);
    });

    it('degrades to a single post on a platform that cannot chain one, and says so', async () => {
      // devto/medium/quora are single-segment surfaces on every publish path.
      const { service, referencePost, posts } = buildService({
        repo: {
          getOpportunityById: vi.fn(async () => ({
            id: 'opp1',
            platform: 'devto',
            externalPostUrl: 'https://dev.to/someone/post',
            authorUsername: 'someone',
            title: null,
            postContent: 'A long-form article about ceramics pricing.',
          })),
        },
      });

      const result = await service.generateReferencePost(ORG, 'user1', 'opp1', {
        ...GEN_DTO,
        thread: true,
      });

      expect(referencePost.generate).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ thread: false })
      );
      expect(result.thread).toBe(false);
      expect(result.threadSkippedReason).toBe('platform_unsupported');
      const [dto] = posts.mapTypeToPost.mock.calls[0];
      expect(dto.posts[0].value).toHaveLength(1);
    });

    it('reports a thread-capable platform that still produced one post as single_post_generated', async () => {
      const { service } = buildService({
        referencePost: {
          generate: vi.fn(async () => ({
            text: 'one post was enough',
            parts: ['one post was enough'],
            usages: [],
          })),
        },
      });

      const result = await service.generateReferencePost(ORG, 'user1', 'opp1', {
        ...GEN_DTO,
        thread: true,
      });

      expect(result.thread).toBe(false);
      expect(result.threadSkippedReason).toBe('single_post_generated');
    });

    // `maxThreadParts: 1` is a valid request (@Min(1)) for exactly one post.
    // Under exact-count semantics the generator is TOLD to write one post and
    // emits no thread instructions at all, so calling that a skipped thread
    // would report a model decision that never happened. The generator-level
    // test ('treats a one-post thread as a single post') stops at `parts`;
    // the skip reason is assigned here, which is why this case needs its own.
    it('reports no skip reason when the caller explicitly asked for a single post', async () => {
      const { service } = buildThreadService({
        referencePost: {
          generate: vi.fn(async () => ({
            text: 'One original post.',
            parts: ['One original post.'],
            usages: [],
          })),
        },
      });

      const result = await service.generateReferencePost(ORG, 'user1', 'opp1', {
        ...GEN_DTO,
        thread: true,
        maxThreadParts: 1,
      });

      expect(result.thread).toBe(false);
      expect(result.threadSkippedReason).toBeUndefined();
      expect(result.requestedParts).toBeUndefined();
    });

    it('never reports a skip reason when no thread was asked for', async () => {
      const { service } = buildService();

      const result = await service.generateReferencePost(ORG, 'user1', 'opp1', GEN_DTO);

      expect(result.thread).toBe(false);
      expect(result.threadSkippedReason).toBeUndefined();
    });
  });

  describe('reference media reuse (§6.1 — opt-in via includeReferenceMedia)', () => {
    it('does not look up or download any media when includeReferenceMedia is omitted', async () => {
      const { service, repo, posts } = buildService();

      await service.generateReferencePost(ORG, 'user1', 'opp1', GEN_DTO);

      expect(repo.getOpportunityMediaUrls).not.toHaveBeenCalled();
      expect(fetchMediaAsDataUri).not.toHaveBeenCalled();
      expect(uploadSimple).not.toHaveBeenCalled();
      const [dto] = posts.mapTypeToPost.mock.calls[0];
      expect(dto.posts[0].value[0].image).toEqual([]);
    });

    it('downloads and re-hosts each media URL, attaching the resulting MediaDto[]', async () => {
      const { service, posts, media } = buildService({
        repo: {
          getOpportunityMediaUrls: vi.fn(async () => [
            'https://pbs.twimg.com/media/one.jpg',
            'https://pbs.twimg.com/media/two.mp4',
          ]),
        },
      });
      uploadSimple
        .mockResolvedValueOnce('https://cdn.example.com/uploads/one.jpg')
        .mockResolvedValueOnce('https://cdn.example.com/uploads/two.mp4');

      await service.generateReferencePost(ORG, 'user1', 'opp1', {
        ...GEN_DTO,
        includeReferenceMedia: true,
      });

      expect(uploadSimple).toHaveBeenCalledTimes(2);
      expect(media!.saveFile).toHaveBeenCalledWith(
        'org1',
        'one.jpg',
        'https://cdn.example.com/uploads/one.jpg'
      );
      expect(media!.saveFile).toHaveBeenCalledWith(
        'org1',
        'two.mp4',
        'https://cdn.example.com/uploads/two.mp4'
      );
      const [dto] = posts.mapTypeToPost.mock.calls[0];
      // Both were downloaded, re-hosted and saved (asserted above) — but only
      // the image is ATTACHED. A post carries one video or several images,
      // never a mix, so this set is capped before it reaches the draft; see
      // 'prefers the images over the video when a set mixes them'.
      expect(dto.posts[0].value[0].image).toEqual([
        { id: 'media-one.jpg', path: 'https://cdn.example.com/uploads/one.jpg' },
      ]);
    });

    it('routes every URL through the SSRF-guarded downloader, never straight to storage', async () => {
      const { service } = buildService({
        repo: {
          getOpportunityMediaUrls: vi.fn(async () => [
            'https://pbs.twimg.com/media/one.jpg',
          ]),
        },
      });
      uploadSimple.mockResolvedValue('https://cdn.example.com/uploads/one.jpg');

      await service.generateReferencePost(ORG, 'user1', 'opp1', {
        ...GEN_DTO,
        includeReferenceMedia: true,
      });

      expect(fetchMediaAsDataUri).toHaveBeenCalledWith(
        'https://pbs.twimg.com/media/one.jpg',
        { maxBytes: expect.any(Number), timeoutMs: expect.any(Number) }
      );
      // Storage only ever sees the inert data: URI the guard produced — never
      // the raw third-party URL (which is what made it an SSRF vector).
      expect(uploadSimple).toHaveBeenCalledWith(
        expect.stringMatching(/^data:image\/jpeg;base64,/)
      );
    });

    it('skips a URL the SSRF guard rejects, without failing the whole generation', async () => {
      const { service, posts } = buildService({
        repo: {
          getOpportunityMediaUrls: vi.fn(async () => [
            'http://169.254.169.254/latest/meta-data/',
            'https://pbs.twimg.com/media/ok.jpg',
          ]),
        },
      });
      fetchMediaAsDataUri
        .mockRejectedValueOnce(new Error('blocked address 169.254.169.254'))
        .mockResolvedValueOnce('data:image/jpeg;base64,b2s=');
      uploadSimple.mockResolvedValueOnce('https://cdn.example.com/uploads/ok.jpg');

      const result = await service.generateReferencePost(ORG, 'user1', 'opp1', {
        ...GEN_DTO,
        includeReferenceMedia: true,
      });

      expect(result.postId).toBe('post1');
      const [dto] = posts.mapTypeToPost.mock.calls[0];
      expect(dto.posts[0].value[0].image).toEqual([
        { id: 'media-ok.jpg', path: 'https://cdn.example.com/uploads/ok.jpg' },
      ]);
    });

    // X stores an animated GIF as a VIDEO, so re-hosting its mp4 verbatim
    // turns a gif into a "video" and two of them into an unpublishable draft.
    // The transcode puts it back: a .gif is an IMAGE, so several compose, and
    // the X provider uploads image/gif as `tweet_gif` with the animation
    // intact. Three steps, each a strict fallback from the last.
    describe('X animated GIFs (stored as mp4, re-hosted as real gifs)', () => {
      const GIF_A = 'https://video.twimg.com/tweet_video/HSOXegAbkAACBtP.mp4';
      const GIF_B = 'https://video.twimg.com/tweet_video/HSOXfSTbEAA4qB2.mp4';

      it('transcodes both GIFs so BOTH survive onto the post', async () => {
        const { service, posts } = buildService({
          repo: { getOpportunityMediaUrls: vi.fn(async () => [GIF_A, GIF_B]) },
        });
        transcodeMp4ToAnimatedGif.mockResolvedValue(Buffer.from('GIF89a-fake'));
        uploadSimple
          .mockResolvedValueOnce('https://cdn.example.com/uploads/a.gif')
          .mockResolvedValueOnce('https://cdn.example.com/uploads/b.gif');

        const result = await service.generateReferencePost(ORG, 'user1', 'opp1', {
          ...GEN_DTO,
          includeReferenceMedia: true,
        });

        expect(result.postId).toBe('post1');
        // Storage was handed GIF bytes, not the mp4 — that is what makes the
        // attachment an image rather than a video.
        for (const [arg] of uploadSimple.mock.calls) {
          expect(arg).toMatch(/^data:image\/gif;base64,/);
        }
        // And nothing was capped away, because two images are legal.
        const [dto] = posts.mapTypeToPost.mock.calls[0];
        expect(dto.posts[0].value[0].image).toEqual([
          { id: 'media-a.gif', path: 'https://cdn.example.com/uploads/a.gif' },
          { id: 'media-b.gif', path: 'https://cdn.example.com/uploads/b.gif' },
        ]);
      });

      it('falls back to X’s poster frame when the transcode cannot run', async () => {
        // No ffmpeg on the host, clip too big, or output over budget. A still
        // is still an IMAGE, so both GIFs keep a place on the post.
        const { service, posts } = buildService({
          repo: { getOpportunityMediaUrls: vi.fn(async () => [GIF_A, GIF_B]) },
        });
        transcodeMp4ToAnimatedGif.mockResolvedValue(null);
        uploadSimple
          .mockResolvedValueOnce('https://cdn.example.com/uploads/a.jpg')
          .mockResolvedValueOnce('https://cdn.example.com/uploads/b.jpg');

        await service.generateReferencePost(ORG, 'user1', 'opp1', {
          ...GEN_DTO,
          includeReferenceMedia: true,
        });

        // The poster url is DERIVED from the mp4 url — same media id.
        expect(fetchMediaAsDataUri).toHaveBeenCalledWith(
          'https://pbs.twimg.com/tweet_video_thumb/HSOXegAbkAACBtP.jpg',
          expect.anything()
        );
        const [dto] = posts.mapTypeToPost.mock.calls[0];
        expect(dto.posts[0].value[0].image).toHaveLength(2);
      });

      it('keeps the mp4 (capped to one) when even the poster cannot be fetched', async () => {
        const { service, posts } = buildService({
          repo: { getOpportunityMediaUrls: vi.fn(async () => [GIF_A, GIF_B]) },
        });
        transcodeMp4ToAnimatedGif.mockResolvedValue(null);
        fetchMediaAsDataUri.mockImplementation(async (url: string) => {
          if (url.includes('tweet_video_thumb')) throw new Error('404');
          return `data:video/mp4;base64,${Buffer.from(url).toString('base64')}`;
        });
        uploadSimple
          .mockResolvedValueOnce('https://cdn.example.com/uploads/a.mp4')
          .mockResolvedValueOnce('https://cdn.example.com/uploads/b.mp4');

        await service.generateReferencePost(ORG, 'user1', 'opp1', {
          ...GEN_DTO,
          includeReferenceMedia: true,
        });

        // Last resort: still publishable, just one GIF poorer.
        const [dto] = posts.mapTypeToPost.mock.calls[0];
        expect(dto.posts[0].value[0].image).toEqual([
          { id: 'media-a.mp4', path: 'https://cdn.example.com/uploads/a.mp4' },
        ]);
      });

      it('never transcodes a REAL video', async () => {
        // ext_tw_video is actual video content; turning it into a gif would be
        // an enormous size and quality regression.
        const { service } = buildService({
          repo: {
            getOpportunityMediaUrls: vi.fn(async () => [
              'https://video.twimg.com/ext_tw_video/1/pu/vid/720x1280/real.mp4',
            ]),
          },
        });
        uploadSimple.mockResolvedValue('https://cdn.example.com/uploads/real.mp4');

        await service.generateReferencePost(ORG, 'user1', 'opp1', {
          ...GEN_DTO,
          includeReferenceMedia: true,
        });

        expect(transcodeMp4ToAnimatedGif).not.toHaveBeenCalled();
      });
    });

    it('carries at most one video, so the seeded draft can actually be published', async () => {
      // X stores an animated GIF as a VIDEO — its only playable form is an
      // mp4 — so a post with two GIFs archives as two .mp4 urls. Measured on
      // x.com/vaato5455/status/2099688427440759097: two `animated_gif`
      // entries, which became files.aisee.live/RtNhFVwvFR.mp4 +
      // 8nUclyou1z.mp4. Seeding both makes the draft unpublishable — the
      // frontend refuses it with "Main post: only one video or all images
      // allowed" and the user cannot tell which attachment is at fault.
      const { service, posts, media } = buildService({
        repo: {
          getOpportunityMediaUrls: vi.fn(async () => [
            'https://video.twimg.com/tweet_video/one.mp4',
            'https://video.twimg.com/tweet_video/two.mp4',
          ]),
        },
      });
      uploadSimple
        .mockResolvedValueOnce('https://cdn.example.com/uploads/one.mp4')
        .mockResolvedValueOnce('https://cdn.example.com/uploads/two.mp4');

      const result = await service.generateReferencePost(ORG, 'user1', 'opp1', {
        ...GEN_DTO,
        includeReferenceMedia: true,
      });

      expect(result.postId).toBe('post1');
      const [dto] = posts.mapTypeToPost.mock.calls[0];
      expect(dto.posts[0].value[0].image).toEqual([
        { id: 'media-one.mp4', path: 'https://cdn.example.com/uploads/one.mp4' },
      ]);
      // Both were re-hosted before the cap applied — the second is simply not
      // attached to the post, not deleted from the library.
      expect(media!.saveFile).toHaveBeenCalledTimes(2);
    });

    it('prefers the images over the video when a set mixes them', async () => {
      const { service, posts } = buildService({
        repo: {
          getOpportunityMediaUrls: vi.fn(async () => [
            'https://video.twimg.com/tweet_video/clip.mp4',
            'https://pbs.twimg.com/media/a.jpg',
            'https://pbs.twimg.com/media/b.jpg',
          ]),
        },
      });
      uploadSimple
        .mockResolvedValueOnce('https://cdn.example.com/uploads/clip.mp4')
        .mockResolvedValueOnce('https://cdn.example.com/uploads/a.jpg')
        .mockResolvedValueOnce('https://cdn.example.com/uploads/b.jpg');

      const result = await service.generateReferencePost(ORG, 'user1', 'opp1', {
        ...GEN_DTO,
        includeReferenceMedia: true,
      });

      expect(result.postId).toBe('post1');
      const [dto] = posts.mapTypeToPost.mock.calls[0];
      expect(dto.posts[0].value[0].image).toEqual([
        { id: 'media-a.jpg', path: 'https://cdn.example.com/uploads/a.jpg' },
        { id: 'media-b.jpg', path: 'https://cdn.example.com/uploads/b.jpg' },
      ]);
    });

    it('drops a re-hosted file whose extension MediaDto would reject, instead of failing the whole post', async () => {
      // uploadSimple names files from the response Content-Type, and X serves
      // image/avif while Reddit serves video/webm — both yield extensions
      // ValidUrlExtension rejects. Letting one through means mapTypeToPost's
      // ValidationPipe throws and the already-generated, already-billed post
      // is lost.
      const { service, posts, media } = buildService({
        repo: {
          getOpportunityMediaUrls: vi.fn(async () => [
            'https://pbs.twimg.com/media/shot.avif',
            'https://v.redd.it/clip.webm',
            'https://pbs.twimg.com/media/fine.jpg',
          ]),
        },
      });
      uploadSimple
        .mockResolvedValueOnce('https://cdn.example.com/uploads/aaa.avif')
        .mockResolvedValueOnce('https://cdn.example.com/uploads/bbb.webm')
        .mockResolvedValueOnce('https://cdn.example.com/uploads/ccc.jpg');

      const result = await service.generateReferencePost(ORG, 'user1', 'opp1', {
        ...GEN_DTO,
        includeReferenceMedia: true,
      });

      expect(result.postId).toBe('post1');
      // No orphan Media row for the rejected files.
      expect(media!.saveFile).toHaveBeenCalledTimes(1);
      const [dto] = posts.mapTypeToPost.mock.calls[0];
      expect(dto.posts[0].value[0].image).toEqual([
        { id: 'media-ccc.jpg', path: 'https://cdn.example.com/uploads/ccc.jpg' },
      ]);
    });

    it('accepts every extension MediaDto allows', async () => {
      const { service, posts, media } = buildService({
        repo: {
          getOpportunityMediaUrls: vi.fn(async () => [
            'https://x.com/a',
            'https://x.com/b',
            'https://x.com/c',
            'https://x.com/d',
          ]),
        },
      });
      uploadSimple
        .mockResolvedValueOnce('https://cdn.example.com/uploads/a.png')
        .mockResolvedValueOnce('https://cdn.example.com/uploads/b.jpeg')
        .mockResolvedValueOnce('https://cdn.example.com/uploads/c.gif')
        .mockResolvedValueOnce('https://cdn.example.com/uploads/d.mp4');

      await service.generateReferencePost(ORG, 'user1', 'opp1', {
        ...GEN_DTO,
        includeReferenceMedia: true,
      });

      // What this test is about: NONE of the four was dropped by the
      // EXTENSION check — every one reached saveFile.
      expect(media!.saveFile).toHaveBeenCalledTimes(4);
      // Attachment is a separate rule. The mp4 cannot ride along with three
      // images, so the draft gets the images; see 'prefers the images over
      // the video when a set mixes them'.
      const [dto] = posts.mapTypeToPost.mock.calls[0];
      expect(dto.posts[0].value[0].image).toHaveLength(3);
    });

    it('caps the number of media items fetched', async () => {
      const { service } = buildService({
        repo: {
          getOpportunityMediaUrls: vi.fn(async () => [
            'https://x.com/1.jpg',
            'https://x.com/2.jpg',
            'https://x.com/3.jpg',
            'https://x.com/4.jpg',
            'https://x.com/5.jpg',
          ]),
        },
      });
      uploadSimple.mockImplementation(async (url: string) => url);

      await service.generateReferencePost(ORG, 'user1', 'opp1', {
        ...GEN_DTO,
        includeReferenceMedia: true,
      });

      expect(uploadSimple).toHaveBeenCalledTimes(4);
    });

    it('degrades to no media (not a failure) when MediaService is not configured', async () => {
      const { service, posts } = buildService({
        media: null,
        repo: {
          getOpportunityMediaUrls: vi.fn(async () => ['https://x.com/1.jpg']),
        },
      });

      const result = await service.generateReferencePost(ORG, 'user1', 'opp1', {
        ...GEN_DTO,
        includeReferenceMedia: true,
      });

      expect(result.postId).toBe('post1');
      expect(uploadSimple).not.toHaveBeenCalled();
      const [dto] = posts.mapTypeToPost.mock.calls[0];
      expect(dto.posts[0].value[0].image).toEqual([]);
    });

    it('degrades to no media when the opportunity media lookup itself fails', async () => {
      const { service, posts } = buildService({
        repo: {
          getOpportunityMediaUrls: vi.fn(async () => {
            throw new Error('db unreachable');
          }),
        },
      });

      const result = await service.generateReferencePost(ORG, 'user1', 'opp1', {
        ...GEN_DTO,
        includeReferenceMedia: true,
      });

      expect(result.postId).toBe('post1');
      const [dto] = posts.mapTypeToPost.mock.calls[0];
      expect(dto.posts[0].value[0].image).toEqual([]);
    });
  });
});

describe('EngageService.generateReferencePost — credit gate', () => {

  it('refuses before generating when the balance is exhausted', async () => {
    const { service, referencePost, posts, aisee } = buildService({
      aisee: { hasCredits: vi.fn(async () => false) },
    });

    await expect(
      service.generateReferencePost(ORG, 'user1', 'opp1', GEN_DTO)
    ).rejects.toMatchObject({
      response: { code: 'engage_insufficient_credits' },
    });

    // The whole point of a PRE-flight gate: a refused call runs no model and
    // persists nothing, so there is no post to bill for afterwards either.
    expect(referencePost.generate).not.toHaveBeenCalled();
    expect(posts.createPost).not.toHaveBeenCalled();
    expect(aisee.billCollectedUsages).not.toHaveBeenCalled();
  });

  it('generates and bills as before when the balance is positive', async () => {
    const { service, referencePost, aisee } = buildService();
    const result = await service.generateReferencePost(
      ORG,
      'user1',
      'opp1',
      GEN_DTO
    );
    expect(result.postId).toBe('post1');
    expect(referencePost.generate).toHaveBeenCalled();
    expect(aisee.billCollectedUsages).toHaveBeenCalled();
  });

  it('does not gate a self-hosted install with billing switched off', async () => {
    // hasCredits() returns true when Aisee is disabled, so the gate is a no-op
    // there rather than blocking every generation on an install with no billing.
    const { service, referencePost } = buildService({
      aisee: { hasCredits: vi.fn(async () => true) },
    });
    await service.generateReferencePost(ORG, 'user1', 'opp1', GEN_DTO);
    expect(referencePost.generate).toHaveBeenCalled();
  });
});

// ─── Cross-platform targets (dto.targetPlatform) ──────────────────────────
// `opportunity.platform` keeps meaning "where the reference came from"; the
// DRAFT that gets persisted belongs to the TARGET.
describe('EngageService.generateReferencePost — cross-platform targets', () => {
  const CROSS_DTO = { ...GEN_DTO, targetPlatform: 'linkedin' };

  it('forwards the resolved target to the generator', async () => {
    const { service, referencePost } = buildService();

    await service.generateReferencePost(ORG, 'user1', 'opp1', CROSS_DTO);

    expect(referencePost.generate).toHaveBeenCalledWith(
      expect.objectContaining({ platform: 'x' }),
      expect.objectContaining({ targetPlatform: 'linkedin' })
    );
  });

  it('persists the draft under the TARGET platform, with the TARGET settings', async () => {
    const { service, posts } = buildService();

    await service.generateReferencePost(ORG, 'user1', 'opp1', CROSS_DTO);

    const [dto] = posts.mapTypeToPost.mock.calls[0];
    expect(dto.posts[0].providerIdentifier).toBe('linkedin');
    expect(dto.posts[0].settings.__type).toBe('linkedin');
  });

  it('still records the SOURCE platform as the reference provenance', async () => {
    const { service, repo } = buildService();

    await service.generateReferencePost(ORG, 'user1', 'opp1', CROSS_DTO);

    // The opportunity did not move platforms just because the post did.
    expect(repo.attachReferenceOpportunity).toHaveBeenCalledWith(
      'post1',
      expect.objectContaining({ platform: 'x' })
    );
  });

  it('bills the target platform and records the source alongside it', async () => {
    const { service, aisee } = buildService();

    await service.generateReferencePost(ORG, 'user1', 'opp1', CROSS_DTO);

    const [opts] = aisee.billCollectedUsages.mock.calls[0];
    expect(opts.data).toMatchObject({
      platform: 'linkedin',
      sourcePlatform: 'x',
    });
  });

  it('normalizes a legacy twitter target onto the x provider', async () => {
    const { service, posts } = buildService({
      repo: {
        getOpportunityById: vi.fn(async () => ({
          id: 'opp1',
          platform: 'reddit',
          externalPostUrl:
            'https://www.reddit.com/r/typescript/comments/abc123/a_post/',
          authorUsername: 'writer',
          title: null,
          postContent: 'Reference content.',
        })),
      },
    });

    await service.generateReferencePost(ORG, 'user1', 'opp1', {
      ...GEN_DTO,
      targetPlatform: 'twitter',
    });

    const [dto] = posts.mapTypeToPost.mock.calls[0];
    expect(dto.posts[0].providerIdentifier).toBe('x');
    expect(dto.posts[0].settings.__type).toBe('x');
  });

  it('produces a draft POST /posts still accepts, for every target', async () => {
    for (const targetPlatform of [
      'x',
      'medium',
      'quora',
      'linkedin',
      'devto',
      'hackernews',
    ]) {
      const { service, posts } = buildService();

      await service.generateReferencePost(ORG, 'user1', 'opp1', {
        ...GEN_DTO,
        targetPlatform,
      });

      const [generatedDto] = posts.mapTypeToPost.mock.calls[0];
      const errors = await validate(
        plainToInstance(CreatePostDto, { ...generatedDto, type: 'schedule' })
      );
      expect(errors, `settings invalid for ${targetPlatform}`).toEqual([]);
    }
  });

  // An X opportunity carries no subreddit in any of its fields, and the caller
  // named none, so there is no destination to submit to. Refused BEFORE the
  // model runs — the draft is unsavable either way, and failing after the
  // spend would burn a paid generation on a post that can never be persisted.
  it('refuses a reddit target it cannot derive a subreddit for, without generating', async () => {
    const { service, referencePost, aisee } = buildService();

    await expect(
      service.generateReferencePost(ORG, 'user1', 'opp1', {
        ...GEN_DTO,
        targetPlatform: 'reddit',
      })
    ).rejects.toBeInstanceOf(BadRequestException);

    expect(referencePost.generate).not.toHaveBeenCalled();
    expect(aisee.billCollectedUsages).not.toHaveBeenCalled();
  });

  // Which subreddit a reddit-targeted post is submitted to, most specific
  // source first: the caller's `targetChannel`, then the subreddit the
  // scanner recorded on the opportunity, then the opportunity URL re-parsed
  // inside RedditProvider.
  describe('subreddit resolution', () => {
    const submittedSubreddit = (posts: any): string =>
      posts.mapTypeToPost.mock.calls[0][0].posts[0].settings.subreddit[0].value
        .subreddit;

    const redditOpportunityIn = (channelId: string | null) => ({
      getOpportunityById: vi.fn(async () => ({
        id: 'opp1',
        platform: 'reddit',
        externalPostUrl:
          'https://www.reddit.com/r/fromtheurl/comments/abc123/a_post/',
        channelId,
        authorUsername: 'writer',
        title: null,
        postContent: 'Reference content.',
      })),
    });

    // The whole point of the parameter: an X opportunity has no subreddit
    // anywhere, so this is the ONLY thing that makes a cross-platform reddit
    // post possible at all.
    it('lets targetChannel make a cross-platform reddit post possible', async () => {
      const { service, posts, referencePost } = buildService();

      await service.generateReferencePost(ORG, 'user1', 'opp1', {
        ...GEN_DTO,
        targetPlatform: 'reddit',
        targetChannel: 'pottery',
      } as any);

      expect(referencePost.generate).toHaveBeenCalled();
      expect(submittedSubreddit(posts)).toBe('pottery');
    });

    it('prefers targetChannel over the recorded channel', async () => {
      const { service, posts } = buildService({
        repo: redditOpportunityIn('recordedsub'),
      });

      await service.generateReferencePost(ORG, 'user1', 'opp1', {
        ...GEN_DTO,
        targetChannel: 'callerschoice',
      } as any);

      expect(submittedSubreddit(posts)).toBe('callerschoice');
    });

    // reddit→reddit needs no caller input: the scanner already stored the
    // subreddit, and that column beats re-parsing the URL for the same value.
    it('uses the recorded channel when the caller names none', async () => {
      const { service, posts } = buildService({
        repo: redditOpportunityIn('recordedsub'),
      });

      await service.generateReferencePost(ORG, 'user1', 'opp1', GEN_DTO);

      expect(submittedSubreddit(posts)).toBe('recordedsub');
    });

    // Rows stored before channelId was populated still resolve.
    it('falls back to the opportunity URL when no channel was recorded', async () => {
      const { service, posts } = buildService({
        repo: redditOpportunityIn(null),
      });

      await service.generateReferencePost(ORG, 'user1', 'opp1', GEN_DTO);

      expect(submittedSubreddit(posts)).toBe('fromtheurl');
    });
  });

  describe('thread capability follows the TARGET', () => {
    const threadDto = (targetPlatform: string) => ({
      ...GEN_DTO,
      targetPlatform,
      thread: true,
      maxThreadParts: 3,
    });

    // medium cannot chain a thread on either publish path. Asking for one
    // from a thread-capable X opportunity degrades to a single post and says
    // why, rather than 400-ing.
    it('degrades to a single post when the target cannot chain one', async () => {
      const { service, referencePost } = buildService();

      const result = await service.generateReferencePost(
        ORG,
        'user1',
        'opp1',
        threadDto('medium')
      );

      expect(referencePost.generate).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ thread: false, targetPlatform: 'medium' })
      );
      expect(result.thread).toBe(false);
      expect(result.threadSkippedReason).toBe('platform_unsupported');
    });

    // The mirror image: a medium OPPORTUNITY targeting X can thread, even
    // though the source platform cannot.
    it('allows a thread when the target can chain one but the source cannot', async () => {
      const { service, referencePost } = buildService({
        repo: {
          getOpportunityById: vi.fn(async () => ({
            id: 'opp1',
            platform: 'medium',
            externalPostUrl: 'https://medium.com/@writer/a-post-123',
            authorUsername: 'writer',
            title: null,
            postContent: 'Reference content.',
          })),
        },
        referencePost: {
          generate: vi.fn(async () => ({
            text: 'one\n\ntwo',
            parts: ['one', 'two'],
            usages: [],
          })),
        },
      });

      const result = await service.generateReferencePost(
        ORG,
        'user1',
        'opp1',
        threadDto('x')
      );

      expect(referencePost.generate).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ thread: true, targetPlatform: 'x' })
      );
      expect(result.thread).toBe(true);
      expect(result.threadSkippedReason).toBeUndefined();
    });
  });
});

// `Post.settings.title` is the real, user-visible title on the four platforms
// that submit one separately. It used to be `referencePostTitle(text)` — the
// generated body's first 280 characters — unconditionally, so a long-form post
// published a title cut off mid-sentence that its own body then repeated. The
// generator now returns the model's own title and this is where it lands.
describe('EngageService.generateReferencePost — separated post title', () => {
  const titledGenerate = (title?: string) => ({
    generate: vi.fn(async () => ({
      text: 'Most makers set a number in 2019 and never revisited it. '.repeat(8),
      parts: ['Most makers set a number in 2019 and never revisited it. '.repeat(8)],
      ...(title ? { title } : {}),
      usages: [
        {
          promptTokens: 100,
          completionTokens: 40,
          totalTokens: 140,
          provider: 'anthropic',
          model: 'claude-sonnet-4-6',
        },
      ],
    })),
  });

  const redditOpportunity = {
    getOpportunityById: vi.fn(async () => ({
      id: 'opp1',
      platform: 'reddit',
      externalPostUrl: 'https://www.reddit.com/r/pottery/comments/abc123/a_post/',
      authorUsername: 'writer',
      title: null,
      postContent: 'Reference content.',
    })),
  };

  it("uses the model's own title on a devto target", async () => {
    const { service, posts } = buildService({
      referencePost: titledGenerate('What most ceramic sellers get wrong about price'),
    });

    await service.generateReferencePost(ORG, 'user1', 'opp1', {
      ...GEN_DTO,
      targetPlatform: 'devto',
    } as any);

    const [dto] = posts.mapTypeToPost.mock.calls[0];
    expect(dto.posts[0].settings.title).toBe(
      'What most ceramic sellers get wrong about price'
    );
  });

  it("carries the model's title into reddit's nested submission settings", async () => {
    const { service, posts } = buildService({
      repo: redditOpportunity,
      referencePost: titledGenerate('Three pricing mistakes I keep seeing'),
    });

    await service.generateReferencePost(ORG, 'user1', 'opp1', GEN_DTO);

    const [dto] = posts.mapTypeToPost.mock.calls[0];
    expect(dto.posts[0].settings.subreddit[0].value.title).toBe(
      'Three pricing mistakes I keep seeing'
    );
  });

  // The old behaviour, kept as the LAST resort rather than the norm: a
  // generation is paid for the moment the model answers, so a missing TITLE
  // line degrades instead of failing.
  it('falls back to a body-derived title when the generator returned none', async () => {
    const { service, posts } = buildService({
      repo: redditOpportunity,
      referencePost: titledGenerate(),
    });

    await service.generateReferencePost(ORG, 'user1', 'opp1', GEN_DTO);

    const [dto] = posts.mapTypeToPost.mock.calls[0];
    expect(dto.posts[0].settings.subreddit[0].value.title).toBe(
      'Most makers set a number in 2019 and never revisited it. '
        .repeat(8)
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 280)
    );
  });

  it('ignores a blank title rather than publishing an empty one', async () => {
    const { service, posts } = buildService({
      repo: redditOpportunity,
      referencePost: titledGenerate('   '),
    });

    await service.generateReferencePost(ORG, 'user1', 'opp1', GEN_DTO);

    const [dto] = posts.mapTypeToPost.mock.calls[0];
    expect(dto.posts[0].settings.subreddit[0].value.title).not.toBe('');
    expect(dto.posts[0].settings.subreddit[0].value.title).toContain('Most makers');
  });

  // The title is lifted OFF the response before text/parts are built, so
  // without this field a client rendering the streamed text alone shows a
  // Reddit/HN/Medium/dev.to post with no headline at all — indistinguishable
  // from the platform never having generated one.
  it.each([
    ['medium', 'https://medium.com/@writer/a-post-123'],
    ['devto', 'https://dev.to/writer/a-post'],
    ['hackernews', 'https://news.ycombinator.com/item?id=123'],
  ])('returns the saved title to the caller on a %s target', async (
    platform,
    externalPostUrl
  ) => {
    const { service } = buildService({
      repo: {
        getOpportunityById: vi.fn(async () => ({
          id: 'opp1',
          platform,
          externalPostUrl,
          authorUsername: 'writer',
          title: null,
          postContent: 'Reference content.',
        })),
      },
      referencePost: titledGenerate('What most ceramic sellers get wrong'),
    });

    const result = await service.generateReferencePost(
      ORG,
      'user1',
      'opp1',
      GEN_DTO as any
    );

    expect(result.title).toBe('What most ceramic sellers get wrong');
    // The body never carries it: repeating it here is what makes the platform
    // print the headline twice.
    expect(result.text).not.toContain('What most ceramic sellers get wrong');
  });

  // Reddit keeps its title nested under subreddit[0].value, so it is the case
  // a hand-rolled `settings.title` read would silently return nothing for.
  it('returns the saved title on a reddit target, read out of the nested settings', async () => {
    const { service } = buildService({
      repo: redditOpportunity,
      referencePost: titledGenerate('Three pricing mistakes I keep seeing'),
    });

    const result = await service.generateReferencePost(
      ORG,
      'user1',
      'opp1',
      GEN_DTO
    );

    expect(result.title).toBe('Three pricing mistakes I keep seeing');
  });

  // The fallback is what actually publishes when the model skips its TITLE
  // line, so the caller has to be shown THAT — not the absent model title.
  it('returns the body-derived fallback title when the generator returned none', async () => {
    const { service, posts } = buildService({
      repo: redditOpportunity,
      referencePost: titledGenerate(),
    });

    const result = await service.generateReferencePost(
      ORG,
      'user1',
      'opp1',
      GEN_DTO
    );

    const [dto] = posts.mapTypeToPost.mock.calls[0];
    expect(result.title).toBe(dto.posts[0].settings.subreddit[0].value.title);
  });

  // x/linkedin/quora have no title field on any publish path, so the frame
  // they always had must not grow one.
  it.each([
    ['x', 'https://x.com/writer/status/123'],
    ['linkedin', 'https://www.linkedin.com/posts/writer_activity-123'],
    ['quora', 'https://www.quora.com/A-question'],
  ])('omits the title entirely on a %s target', async (platform, externalPostUrl) => {
    const { service } = buildService({
      repo: {
        getOpportunityById: vi.fn(async () => ({
          id: 'opp1',
          platform,
          externalPostUrl,
          authorUsername: 'writer',
          title: null,
          postContent: 'Reference content.',
        })),
      },
      referencePost: titledGenerate('A title nothing on this platform can use'),
    });

    const result = await service.generateReferencePost(
      ORG,
      'user1',
      'opp1',
      GEN_DTO as any
    );

    expect(result.title).toBeUndefined();
    expect('title' in result).toBe(false);
  });
});
