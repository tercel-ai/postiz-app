import { Prisma } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { PostsRepository } from '../posts.repository';
import { memorySendDatabase } from '../../../../extension/__tests__/support/memory-send-database';

// The extension publish-due query and the DRAFT->QUEUE schedule write are the
// DB-side of the "QUEUE state is the single source of truth" refactor. These
// assert the query/write SHAPES (the repo is a thin Prisma wrapper).

function createRepo(model: Record<string, any>) {
  return new PostsRepository(
    { model: { post: { findFirst: vi.fn().mockResolvedValue(null), findMany: vi.fn().mockResolvedValue([]), ...model } } } as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any
  );
}

describe('getDueExtensionPublishPosts', () => {
  it('returns explicit publishMethod=EXTENSION posts regardless of the env allowlist / integration', async () => {
    const findMany = vi.fn().mockResolvedValue([]);
    const repo = createRepo({ findMany });

    // Empty providerIdentifiers (no env allowlist) must NOT suppress the query:
    // explicit-EXTENSION posts still have to be picked up.
    await repo.getDueExtensionPublishPosts('org-1', [], new Date(), 10);

    expect(findMany).toHaveBeenCalledTimes(2);
    const where = findMany.mock.calls[0][0].where;
    expect(where.state).toBe('QUEUE');
    expect(where.parentPostId).toBeNull();
    // Recurring originals (intervalInDays > 0) are excluded — they publish via
    // the Temporal-only clone-per-cycle path and would loop through the extension.
    expect(where.intervalInDays).toBeNull();
    // Only the explicit EXTENSION branch is present (no legacy integration branch).
    expect(where.OR).toEqual([{ publishMethod: 'EXTENSION' }]);
    // The EXTENSION branch carries NO integration constraint (operation-plan posts
    // route by settings.__type with a null integrationId).
    expect(where).not.toHaveProperty('integration');
  });

  it('excludes engage replies — the due-item shape has no reply target', async () => {
    const findMany = vi.fn().mockResolvedValue([]);
    const repo = createRepo({ findMany });

    await repo.getDueExtensionPublishPosts('org-1', ['x', 'reddit'], new Date(), 10);

    // An engage reply offered to the extension would be published as a brand-NEW
    // post (X) or rejected forever for lacking a subreddit (Reddit). Replies are
    // stamped publishMethod=API at creation; this excludes legacy null-method rows.
    //
    // A Reddit post still PARKED without a community is excluded for the same
    // reason and in the same clause: the extension cannot publish it, so it
    // would sit in QUEUE and be re-offered on every poll forever.
    const where = findMany.mock.calls[0][0].where;
    expect(where.NOT).toEqual({
      OR: [
        { source: 'engage' },
        { settings: { contains: '"redditTargetPending"' } },
      ],
    });
  });

  it('adds the legacy publishMethod=null + extension-integration branch when providers are given', async () => {
    const findMany = vi.fn().mockResolvedValue([]);
    const repo = createRepo({ findMany });

    await repo.getDueExtensionPublishPosts('org-1', ['hackernews', 'quora'], new Date(), 10);

    const where = findMany.mock.calls[0][0].where;
    expect(where.OR).toHaveLength(3);
    expect(where.OR[0]).toEqual({ publishMethod: 'EXTENSION' });
    expect(where.OR[1]).toEqual({
      publishMethod: null,
      integration: {
        providerIdentifier: { in: ['hackernews', 'quora'] },
        disabled: false,
        deletedAt: null,
      },
    });
  });

  // An account-less post (reference-post / operation-plan drafts for a platform
  // the org never connected) carries its platform in Post.providerIdentifier and
  // has no integration to join on — routed to the extension by platform, it
  // would otherwise never be OFFERED to it and would sit in QUEUE until the
  // stale sweep flipped it to ERROR.
  it('offers account-less null-method posts whose own platform is extension-routed', async () => {
    const findMany = vi.fn().mockResolvedValue([]);
    const repo = createRepo({ findMany });

    await repo.getDueExtensionPublishPosts('org-1', ['x', 'reddit'], new Date(), 10);

    const where = findMany.mock.calls[0][0].where;
    expect(where.OR[2]).toEqual({
      publishMethod: null,
      integrationId: null,
      providerIdentifier: { in: ['x', 'reddit'] },
    });
  });
});

describe('legacy browser dispatch safety', () => {
  function singleAccountQueue(accountResolution: string | null) {
    const db = memorySendDatabase();
    const now = new Date('2026-12-14T00:01:00Z');
    db.seed('post', {
      id: 'original', organizationId: 'org', state: 'QUEUE',
      publishMethod: 'EXTENSION', executionProtocol: 'LEGACY',
      parentPostId: null, intervalInDays: null, publishDate: now,
      source: 'web', providerIdentifier: 'x', sendIntentId: null,
      accountResolution, releaseId: null, claimedAt: null,
    });
    const repo = createRepo(db.post);
    const claim = (token: string, at: Date) => repo.claimDueExtensionPublishPosts(
      'org', ['x'], at, 1, token,
    );
    return { db, now, claim };
  }

  it('does not hand a historically transferred post awaiting account selection to an older plugin', async () => {
    const { db, now, claim } = singleAccountQueue('PRESELECTION_REQUIRED');
    await expect(claim('old-plugin', now)).resolves.toEqual([]);
    expect(db.rows('post')[0].releaseId).toBeNull();
  });

  it('hands out a normal task once and retains its original claim after expiry without stop evidence', async () => {
    const { db, now, claim } = singleAccountQueue(null);
    await expect(claim('client-a', now)).resolves.toMatchObject([{ id: 'original' }]);
    await expect(claim('client-b', new Date(+now + 60_000))).resolves.toEqual([]);
    await expect(claim('client-b', new Date(+now + 11 * 60_000))).resolves.toEqual([]);
    expect(db.rows('post')[0]).toMatchObject({ releaseId: 'client-a', claimedAt: now });
    expect(db.rows('sendMutationReceipt')).toHaveLength(0);
  });
});

describe('claimDueExtensionPublishPosts (lease)', () => {
  it('leases due+available candidates with our token, then returns only rows we won', async () => {
    const now = new Date('2026-07-27T00:10:00.000Z');
    const findMany = vi
      .fn()
      // Priority subset is empty; ordinary candidates retain their database order.
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: 'p1', sendTarget: null }, { id: 'p2', sendTarget: null }])
      // 2nd call: read-back of rows carrying our token
      .mockResolvedValueOnce([{ id: 'p1', content: 'a', settings: '{}' }]);
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const repo = createRepo({ findMany, updateMany });

    const res = await repo.claimDueExtensionPublishPosts(
      'org-1',
      ['hackernews'],
      now,
      10,
      'ext_token_123'
    );

    // Candidate scan filters due (via the shared where) AND lease-availability.
    const candidateWhere = findMany.mock.calls[0][0].where;
    expect(candidateWhere.AND[1]).toEqual({ releaseId: null });

    // The claim write stamps our token + claimedAt, guarded by availability so a
    // racing puller can't steal an already-leased row.
    const claim = updateMany.mock.calls[0][0];
    expect(claim.where).toEqual({
      AND: [candidateWhere.AND[0], candidateWhere.AND[1], { id: 'p1' }, { sendTarget: { equals: Prisma.AnyNull } }],
    });
    expect(candidateWhere.AND[0].organizationId).toBe('org-1');
    expect(candidateWhere.AND[0].AND).toContainEqual({ OR: [{ executionProtocol: null }, { executionProtocol: 'LEGACY' }] });
    expect(claim.data).toEqual({ releaseId: 'ext_token_123', claimedAt: now });

    // Read-back is scoped to OUR token — the rows we actually won.
    expect(findMany.mock.calls[2][0].where).toEqual({ AND: [candidateWhere.AND[0], {
      id: { in: ['p1', 'p2'] }, releaseId: 'ext_token_123',
    }] });
    expect(res).toEqual([{ id: 'p1', content: 'a', settings: '{}' }]);
  });

  it('stages an untouched Reddit root and still claims the next platform in the same batch', async () => {
    const now = new Date('2026-07-27T00:10:00Z');
    const reddit: any = { id: 'reddit', organizationId: 'org-1', group: 'g', parentPostId: null,
      operationPlanId: 'plan', projectId: 'project', providerIdentifier: 'reddit', state: 'QUEUE',
      sendIntentId: null, claimedAt: null, releaseId: null, releaseURL: null, routeRevision: 0, contentRevision: 0,
      settings: JSON.stringify({ subreddit: [{ value: { subreddit: 'test', title: 'Title', type: 'self' } }] }) };
    const x = { id: 'x', organizationId: 'org-1', providerIdentifier: 'x' };
    const findMany = vi.fn().mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: 'reddit', sendTarget: null, publishDate: now }])
      .mockResolvedValueOnce([reddit]).mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: 'x', sendTarget: null, publishDate: now }])
      .mockResolvedValueOnce([x]);
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const tx: any = { post: { findMany, updateMany,
      findFirst: vi.fn(async ({ where }: any) => where.id === 'reddit' ? reddit : x) },
      sendMutationReceipt: { findMany: vi.fn(async () => []) } };
    const result = await createRepo({}).claimDueExtensionPublishPosts('org-1', ['reddit', 'x'], now, 1,
      'lease', [], tx);
    expect(result).toEqual([x]);
    expect(JSON.parse(updateMany.mock.calls[0][0].data.settings).redditTargetPending.reason).toBe('flair-pending');
    expect(updateMany.mock.calls[1][0].data).toEqual({ releaseId: 'lease', claimedAt: now });
  });

  it('skips an unproven old Reddit claim and leases another platform without replaying it', async () => {
    const now = new Date('2026-07-27T00:10:00Z');
    const reddit: any = { id: 'reddit', organizationId: 'org-1', group: 'g', parentPostId: null,
      operationPlanId: 'plan', projectId: 'project', providerIdentifier: 'reddit', state: 'QUEUE',
      sendIntentId: null, claimedAt: new Date('2026-07-26T00:00:00Z'), releaseId: 'old-lease',
      releaseURL: null, routeRevision: 0, contentRevision: 0,
      settings: JSON.stringify({ subreddit: [{ value: { subreddit: 'test', title: 'Title', type: 'self' } }] }) };
    const x = { id: 'x', organizationId: 'org-1', providerIdentifier: 'x' };
    const findMany = vi.fn().mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: 'reddit', sendTarget: null, publishDate: now }])
      .mockResolvedValueOnce([reddit]).mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: 'x', sendTarget: null, publishDate: now }]).mockResolvedValueOnce([x]);
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const tx: any = { post: { findMany, updateMany,
      findFirst: vi.fn(async ({ where }: any) => where.id === 'reddit' ? reddit : x) },
      sendMutationReceipt: { findMany: vi.fn(async () => []) } };
    expect(await createRepo({}).claimDueExtensionPublishPosts('org-1', ['reddit', 'x'], now, 1,
      'new-lease', [], tx)).toEqual([x]);
    expect(updateMany).toHaveBeenCalledTimes(1);
    expect(updateMany.mock.calls[0][0].where.AND).toContainEqual({ id: 'x' });
  });

  it('gives legacy accountless non-Reddit posts a chance after a full blocked Reddit scan', async () => {
    const now = new Date('2026-07-27T00:10:00Z');
    const findMany = vi.fn();
    const posts = new Map<string, any>();
    for (let i = 0; i < 10; i++) {
      const id = `reddit-${i}`;
      const post = { id, organizationId: 'org-1', group: id, parentPostId: null, operationPlanId: 'plan',
        projectId: 'project', providerIdentifier: 'reddit', state: 'QUEUE', sendIntentId: null,
        claimedAt: new Date('2026-07-26T00:00:00Z'), releaseId: 'old-lease', releaseURL: null,
        routeRevision: 0, contentRevision: 0, settings: JSON.stringify({ subreddit: [{ value: {
          subreddit: 'test', title: 'Title', type: 'self' } }] }) };
      posts.set(id, post);
      findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id, sendTarget: null, publishDate: now }]).mockResolvedValueOnce([post]);
    }
    const x = { id: 'x', organizationId: 'org-1', providerIdentifier: null, integrationId: null,
      settings: JSON.stringify({ __type: 'x' }) };
    posts.set('x', x);
    findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: 'x', sendTarget: null, publishDate: now }]).mockResolvedValueOnce([x]);
    const tx: any = { post: { findMany, findFirst: vi.fn(async ({ where }: any) => posts.get(where.id)),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }) }, sendMutationReceipt: { findMany: vi.fn(async () => []) } };
    expect(await createRepo({}).claimDueExtensionPublishPosts('org-1', ['reddit', 'x'], now, 1,
      'lease', [], tx)).toEqual([x]);
    expect(findMany.mock.calls[30][0].where.AND).toContainEqual({ OR: [
      { providerIdentifier: { not: 'reddit' } },
      { providerIdentifier: null, integration: { providerIdentifier: { not: 'reddit' } } },
      { providerIdentifier: null, integrationId: null },
    ] });
  });

  it('claims nothing (no update / no read-back) when there are no candidates', async () => {
    const findMany = vi.fn().mockResolvedValue([]);
    const updateMany = vi.fn();
    const repo = createRepo({ findMany, updateMany });

    const res = await repo.claimDueExtensionPublishPosts(
      'org-1',
      [],
      new Date(),
      10,
      'ext_token'
    );

    expect(res).toEqual([]);
    expect(updateMany).not.toHaveBeenCalled();
    expect(findMany).toHaveBeenCalledTimes(2);
  });
});

describe('schedulePostGroupToQueue', () => {
  it('rejects an OPFS draft read inside the scheduling transaction before updating the group', async () => {
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const repo = createRepo({});
    const tx = { post: {
      findMany: vi.fn().mockResolvedValue([{ image: '[{"storageType":"local_opfs"}]' }]),
      updateMany,
    } } as any;

    await expect(repo.schedulePostGroupToQueue('org-1', 'local-video-group', 'API', undefined, tx))
      .rejects.toThrow('LOCAL_VIDEO_CONTROLLED_REQUIRED');
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('flips DRAFT->QUEUE for the whole group and stamps the send method', async () => {
    const updateMany = vi.fn().mockResolvedValue({ count: 2 });
    const repo = createRepo({ updateMany });

    await repo.schedulePostGroupToQueue('org-1', 'plan-1:c1:x', 'EXTENSION');

    expect(updateMany).toHaveBeenCalledTimes(1);
    const arg = updateMany.mock.calls[0][0];
    // Group-scoped, DRAFT-only (never disturbs already-scheduled/published work).
    expect(arg.where).toEqual({
      organizationId: 'org-1',
      group: 'plan-1:c1:x',
      state: 'DRAFT',
      deletedAt: null,
      AND: [{ OR: [{ executionProtocol: null }, { executionProtocol: 'LEGACY' }] }],
    });
    expect(arg.data).toEqual({ state: 'QUEUE', publishMethod: 'EXTENSION' });
  });

  it('leaves the group in DRAFT if the ready Reddit settings change before the autonomous write', async () => {
    const findFirst = vi.fn().mockResolvedValue(null);
    const updateMany = vi.fn();
    const repo = createRepo({ findFirst, updateMany });
    const expected = { id: 'reddit-root', settings: '{"subreddit":[{"value":{"flairLabel":"Discussion"}}]}' };

    await expect(repo.schedulePostGroupToQueue(
      'org-1', 'reddit-group', 'EXTENSION', undefined, undefined, undefined, expected
    )).resolves.toEqual({ count: 0 });

    expect(findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        ...expected,
        organizationId: 'org-1',
        group: 'reddit-group',
        parentPostId: null,
        state: 'DRAFT',
      }),
    }));
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('overrides publishDate group-wide when a new date is passed', async () => {
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const repo = createRepo({ updateMany });
    const when = new Date('2026-08-01T09:00:00.000Z');

    await repo.schedulePostGroupToQueue('org-1', 'g1', 'API', when);

    expect(updateMany.mock.calls[0][0].data).toEqual({
      state: 'QUEUE',
      publishMethod: 'API',
      publishDate: when,
    });
  });

  it('leaves publishDate untouched when no date is passed', async () => {
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const repo = createRepo({ updateMany });

    await repo.schedulePostGroupToQueue('org-1', 'g1', 'EXTENSION');

    expect(updateMany.mock.calls[0][0].data).not.toHaveProperty('publishDate');
  });
});

describe('markStaleQueuePostsAsError — never sweeps what waits for a browser', () => {
  // The sweep selects stale ROOTS with findMany (their `group` is what carries
  // the thread children along) and then updates by id, so the exclusions live
  // on the findMany predicate.
  it('excludes explicit EXTENSION and legacy null-method extension-integration posts', async () => {
    const findMany = vi.fn().mockResolvedValue([{ id: 'root-1', group: 'g1' }]);
    const updateMany = vi.fn().mockResolvedValue({ count: 3 });
    const repo = createRepo({ findMany, updateMany });

    await repo.markStaleQueuePostsAsError(['hackernews', 'quora']);

    const where = findMany.mock.calls[0][0].where;
    expect(where.state).toBe('QUEUE');
    expect(where.NOT).toEqual({
      OR: [
        { publishMethod: 'EXTENSION' },
        {
          publishMethod: null,
          // The live-account condition is shared with the due query on purpose:
          // a post on a DISABLED account is not offered to the extension, so it
          // must NOT be excluded from the sweep — otherwise it is diverted from
          // Temporal, never offered, never swept, and sits in QUEUE forever with
          // nothing reporting it.
          integration: {
            providerIdentifier: { in: ['hackernews', 'quora'] },
            disabled: false,
            deletedAt: null,
          },
        },
        // Account-less posts route by their own providerIdentifier. The sweep
        // MUST exclude them for the same reason the due query offers them —
        // otherwise a post the extension is being handed gets ERRORed out from
        // under it seven days later, and retryPost cannot resurrect it (no
        // integration to retry through).
        {
          publishMethod: null,
          integrationId: null,
          providerIdentifier: { in: ['hackernews', 'quora'] },
        },
        // Engage replies match NO routing branch — no publishMethod, no
        // integration, and their platform column is not what routes them — so
        // they need naming separately. They are drained by reply-due, another
        // pull executor waiting on the same browser.
        { source: 'engage' },
      ],
    });
  });

  // Regression: the sweep and the due query each built this predicate by hand
  // and drifted — the due query grew the account-less branch, the sweep did
  // not, and posts the extension was actively being offered were swept to ERROR
  // a week later. They now share extensionRouteBranches.
  it('excludes exactly what the publish-due query offers', async () => {
    const sweepFindMany = vi.fn().mockResolvedValue([]);
    const sweepRepo = createRepo({ findMany: sweepFindMany, updateMany: vi.fn() });
    await sweepRepo.markStaleQueuePostsAsError(['x', 'reddit']);

    const dueFindMany = vi.fn().mockResolvedValue([]);
    const dueRepo = createRepo({ findMany: dueFindMany });
    await dueRepo.getDueExtensionPublishPosts('org-1', ['x', 'reddit'], new Date(), 10);

    const swept = sweepFindMany.mock.calls[0][0].where.NOT.OR.filter(
      (branch: any) => !branch.source
    );
    const offered = dueFindMany.mock.calls[0][0].where.OR;

    // IDENTICAL, not merely similar: "excluded from the sweep" must mean
    // exactly "the due query will offer it". Any branch the sweep excludes but
    // the due query does not offer is a post nothing publishes and nothing
    // reports.
    expect(swept).toEqual(offered);
  });

  it('excludes only explicit EXTENSION when no provider list is passed', async () => {
    const findMany = vi.fn().mockResolvedValue([{ id: 'root-1', group: 'g1' }]);
    const updateMany = vi.fn().mockResolvedValue({ count: 0 });
    const repo = createRepo({ findMany, updateMany });

    await repo.markStaleQueuePostsAsError();

    expect(findMany.mock.calls[0][0].where.NOT).toEqual({
      OR: [{ publishMethod: 'EXTENSION' }, { source: 'engage' }],
    });
  });
});

describe('findStuckQueuePosts — excludes extension posts (keeps legacy null rows)', () => {
  it('adds NOT { publishMethod: EXTENSION } (not a nullable `not` that would drop null rows)', async () => {
    const findMany = vi.fn().mockResolvedValue([]);
    const repo = createRepo({ findMany });

    await repo.findStuckQueuePosts(new Date());

    expect(findMany.mock.calls[0][0].where.NOT).toEqual({ publishMethod: 'EXTENSION' });
  });
});

describe('getSchedulablePostsByIds', () => {
  it('loads only org-owned, non-deleted ROOT posts with the fields the resolver needs', async () => {
    const findMany = vi.fn().mockResolvedValue([]);
    const repo = createRepo({ findMany });

    await repo.getSchedulablePostsByIds('org-1', ['p1', 'p2']);

    const arg = findMany.mock.calls[0][0];
    expect(arg.where).toEqual({
      id: { in: ['p1', 'p2'] },
      organizationId: 'org-1',
      deletedAt: null,
      parentPostId: null,
    });
    expect(arg.select).toMatchObject({
      group: true,
      state: true,
      integrationId: true,
      settings: true,
    });
  });

  it('short-circuits on an empty id list (no query)', async () => {
    const findMany = vi.fn().mockResolvedValue([]);
    const repo = createRepo({ findMany });

    const res = await repo.getSchedulablePostsByIds('org-1', []);

    expect(res).toEqual([]);
    expect(findMany).not.toHaveBeenCalled();
  });
});

// Post.title used to be written ONLY by the operation-plan materializer, so
// every post created through the API landed with title=null and its headline
// reachable only inside settings — the shape of which is per-platform. That is
// what made the extension reject Reddit posts as "reddit post needs a title"
// forever (a rejected item never leaves QUEUE, so it is re-offered each poll).
describe('createOrUpdatePost — Post.title persistence', () => {
  function repoWithUpsert() {
    const upsert = vi.fn().mockImplementation(async ({ create }) => ({
      id: create?.id ?? 'post-1',
    }));
    // createOrUpdatePost also clears tag links, so this needs the tagsPosts
    // repo rather than the bare post model createRepo() provides.
    const repo = new PostsRepository(
      { model: { post: { upsert, findFirst: vi.fn().mockResolvedValue(null) } } } as any,
      {} as any,
      {} as any,
      {} as any,
      { model: { tagsPosts: { deleteMany: vi.fn(), create: vi.fn() } } } as any,
      {} as any
    );
    return { repo, upsert };
  }

  function body(settings: Record<string, any>, providerIdentifier?: string) {
    return {
      value: [{ content: 'body text', id: 'post-1' }],
      settings,
      ...(providerIdentifier ? { providerIdentifier } : {}),
    } as any;
  }

  it('sets priority only on the root and clears it when returning to draft', async () => {
    const { repo, upsert } = repoWithUpsert();
    const input = body({ __type: 'x' });
    input.value.push({ id: 'child', content: 'thread' });
    const now = '2026-11-11T12:00:00Z';
    await repo.createOrUpdatePost('now', 'org-1', now, input, []);
    expect(upsert.mock.calls[0][0].create.sendTarget).toEqual({dispatch:{mode:'now',requestedAt:new Date(now).toISOString()}});
    expect(upsert.mock.calls[1][0].create.sendTarget).toBe(Prisma.DbNull);
    upsert.mockClear();
    await repo.createOrUpdatePost('draft', 'org-1', now, input, []);
    expect(upsert.mock.calls[0][0].update.sendTarget).toBe(Prisma.DbNull);
  });

  it('persists the reddit title from settings.subreddit[0].value', async () => {
    const { repo, upsert } = repoWithUpsert();

    await repo.createOrUpdatePost(
      'schedule',
      'org-1',
      '2030-01-01T00:00:00.000Z',
      body({
        __type: 'reddit',
        subreddit: [{ value: { subreddit: 'football', title: 'Tactical Deep-Dive' } }],
      }),
      []
    );

    expect(upsert.mock.calls[0][0].create.title).toBe('Tactical Deep-Dive');
    // Written on update too, so an edited settings title doesn't leave a stale
    // Post.title behind.
    expect(upsert.mock.calls[0][0].update.title).toBe('Tactical Deep-Dive');
  });

  it('persists a top-level settings title for the article platforms', async () => {
    const { repo, upsert } = repoWithUpsert();

    await repo.createOrUpdatePost(
      'schedule',
      'org-1',
      '2030-01-01T00:00:00.000Z',
      body({ __type: 'devto', title: 'My dev.to article' }),
      []
    );

    expect(upsert.mock.calls[0][0].create.title).toBe('My dev.to article');
  });

  it('writes null (not undefined) when the platform carries no title', async () => {
    const { repo, upsert } = repoWithUpsert();

    await repo.createOrUpdatePost(
      'schedule',
      'org-1',
      '2030-01-01T00:00:00.000Z',
      body({ __type: 'x' }),
      []
    );

    expect(upsert.mock.calls[0][0].create.title).toBeNull();
  });

  it('resolves the platform from providerIdentifier when settings has no __type', async () => {
    const { repo, upsert } = repoWithUpsert();

    await repo.createOrUpdatePost(
      'schedule',
      'org-1',
      '2030-01-01T00:00:00.000Z',
      body(
        { subreddit: [{ value: { subreddit: 'football', title: 'From providerIdentifier' } }] },
        'reddit'
      ),
      []
    );

    expect(upsert.mock.calls[0][0].create.title).toBe('From providerIdentifier');
  });
});

// The read-only backlog count. It exists BECAUSE the claim query cannot answer
// the question — that one leases what it returns — so what matters here is that
// it stays a pure read and keeps the same routing rules as the claim, split
// across the three windows a client needs to tell apart.
describe('countDueExtensionPublishPosts', () => {
  const NOW = new Date('2030-01-01T12:00:00.000Z');

  function countingRepo() {
    const count = vi.fn().mockResolvedValue(0);
    const updateMany = vi.fn();
    const findMany = vi.fn().mockResolvedValue([]);
    return { repo: createRepo({ count, updateMany, findMany }), count, updateMany, findMany };
  }

  it('never writes — no claim, no lease stamp', async () => {
    const { repo, count, updateMany, findMany } = countingRepo();

    await repo.countDueExtensionPublishPosts('org-1', ['hackernews'], NOW);

    expect(count).toHaveBeenCalledTimes(3);
    // A single updateMany here would hand the backlog to whoever asked how big
    // it is, and delay the publish it was reporting on by a full lease window.
    expect(updateMany).not.toHaveBeenCalled();
    expect(findMany).not.toHaveBeenCalled();
  });

  it('counts dueNow as due AND claimable, the same predicate the claim uses', async () => {
    const { repo, count } = countingRepo();

    await repo.countDueExtensionPublishPosts('org-1', ['hackernews'], NOW);

    expect(count.mock.calls[0][0].where).toMatchObject({
      publishDate: { lte: NOW }, state: 'QUEUE', releaseId: null,
    });
  });

  it('counts outstanding claims even if they are old or have no timestamp', async () => {
    const { repo, count } = countingRepo();

    await repo.countDueExtensionPublishPosts('org-1', ['hackernews'], NOW);

    expect(count.mock.calls[1][0].where).toMatchObject({ releaseId: { not: null } });
    expect(JSON.stringify(count.mock.calls[1][0].where)).not.toContain('claimedAt');
  });

  it('counts scheduledAhead with the due half’s rules but the opposite window', async () => {
    const { repo, count } = countingRepo();

    await repo.countDueExtensionPublishPosts('org-1', ['hackernews'], NOW);

    const where = count.mock.calls[2][0].where;
    expect(where.publishDate).toEqual({ gt: NOW });
    // Same exclusions as the due half: counting a post the poll would never
    // offer is how a queue reads as backed up while nothing is publishable.
    expect(where.state).toBe('QUEUE');
    expect(where.parentPostId).toBeNull();
    expect(where.intervalInDays).toBeNull();
    expect(where.NOT).toEqual({
      OR: [
        { source: 'engage' },
        { settings: { contains: '"redditTargetPending"' } },
      ],
    });
    expect(where.OR).toHaveLength(3);
    // Not yet due means not yet leasable — the lease predicate has no business
    // narrowing this one.
    expect(where).not.toHaveProperty('releaseId');
    expect(where).not.toHaveProperty('claimedAt');
  });

  it('returns the three counts in their own fields', async () => {
    const count = vi
      .fn()
      .mockResolvedValueOnce(2)
      .mockResolvedValueOnce(1)
      .mockResolvedValueOnce(7);
    const repo = createRepo({ count, updateMany: vi.fn(), findMany: vi.fn() });

    await expect(
      repo.countDueExtensionPublishPosts('org-1', [], NOW)
    ).resolves.toEqual({ dueNow: 2, leased: 1, scheduledAhead: 7 });
  });
});





it('orders priority requests FIFO before ordinary due roots before limiting', async () => {
  const findMany = vi.fn().mockResolvedValue([]);
  const repo = createRepo({ findMany });
  await repo.claimDueExtensionPublishPosts('org', ['x'], new Date(), 1, 'lease');
  expect(findMany.mock.calls[0][0].take).toBe(100);
  expect(findMany.mock.calls[0][0].where.AND).toContainEqual({sendTarget:{path:['dispatch','mode'],equals:'now'}});
  expect(findMany.mock.calls[1][0].take).toBe(1);
  expect(findMany.mock.calls[1][0].orderBy).toEqual([{publishDate:'asc'},{id:'asc'}]);
});


it('clears priority on an explicit calendar reschedule', async () => {
  const update = vi.fn().mockResolvedValue({});
  const repo = createRepo({ update });
  await repo.changeDate('org', 'p', '2099-01-01T00:00:00Z');
  expect(update.mock.calls[0][0].data.sendTarget).toBe(Prisma.DbNull);
});
