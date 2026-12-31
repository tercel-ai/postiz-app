import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Prisma } from '@prisma/client';
import {
  EngageScanIngestService,
  normalizeExternalPost,
  normalizeExternalPostUrl,
} from '../engage-scan-ingest.service';

// Fixtures must be published INSIDE the platform's opportunity TTL, or the
// ingest gate drops them before any of the persistence mechanics under test
// run. Relative to now, not a literal date, so these specs cannot rot.
function recentlyPublished(): Date {
  return new Date(Date.now() - 60 * 60 * 1000);
}

function makeScoredPost(n: number): any {
  return {
    id: `p${n}`,
    platform: 'reddit',
    externalPostId: `t3_${n}`,
    externalPostUrl: `https://reddit.com/${n}`,
    authorUsername: `u${n}`,
    postContent: `react and nextjs ${n}`,
    postPublishedAt: recentlyPublished(),
    channelId: 'webdev',
    metricLikes: 0,
    metricReplies: 0,
    metricRetweets: 0,
    metricQuotes: 0,
    metricScore: 5,
    metricComments: 2,
    score: 70,
    scoreKeyword: 30,
    scoreTracked: 0,
    scoreHeat: 18,
    scoreAuthority: 8,
    scoreRecency: 4,
    matchedKeywords: ['react', 'nextjs'],
    intentTags: ['support'],
    primaryIntent: 'support',
    intentScore: 0.8,
  };
}

function build(scanConfig?: { getIngestMinScore: () => Promise<number> }) {
  const oppFindFirst = vi.fn(async () => null);
  const oppUpsert = vi.fn(async (args: any) => ({
    id: `opp_${args.where.platform_externalPostId.externalPostId}`,
  }));
  const oppUpdate = vi.fn(async (args: any) => ({ id: args.where.id }));
  // projectId defaults to null in every test below (the legacy, pre-project
  // config) — a nullable column can't back a compound-unique upsert
  // (Postgres NULL != NULL), so state writes go through findFirst + create/
  // update, not upsert. stateUpsert is exercised separately by the
  // projectId-not-null tests.
  const stateFindFirst = vi.fn(async () => null);
  const stateCreate = vi.fn(async (args: any) => ({ id: 'new-state-id', ...args.data }));
  const stateUpdate = vi.fn(async (args: any) => ({ id: args.where.id }));
  const stateUpsert = vi.fn(async () => ({}));
  const kwFindMany = vi.fn(async () => []);
  const kwUpdate = vi.fn(async () => ({}));
  const txRun = vi.fn(async (ops: any[]) => ops);
  // The rawData merge reaches $executeRaw on the runtime PrismaClient. Capture
  // the tagged-template call so the test can assert BOTH that a merge happened
  // and what it was given.
  const executeRaw = vi.fn(async () => 1);

  const svc = new EngageScanIngestService(
    {
      model: {
        engageOpportunity: { findFirst: oppFindFirst, upsert: oppUpsert, update: oppUpdate },
        $executeRaw: executeRaw,
      },
    } as any,
    {
      model: {
        engageOpportunityState: {
          findFirst: stateFindFirst,
          create: stateCreate,
          update: stateUpdate,
          upsert: stateUpsert,
        },
      },
    } as any,
    { model: { engageKeyword: { findMany: kwFindMany, update: kwUpdate } } } as any,
    { classifyBatch: vi.fn(async () => ({})) } as any,
    { model: { $transaction: txRun } } as any,
    scanConfig as any
  );
  return {
    svc,
    oppFindFirst,
    oppUpsert,
    oppUpdate,
    executeRaw,
    stateFindFirst,
    stateCreate,
    stateUpdate,
    stateUpsert,
    kwFindMany,
    kwUpdate,
    txRun,
  };
}

describe('engage scan post canonicalization', () => {
  it('strips X status tracking params and normalizes twitter.com to x.com', () => {
    expect(
      normalizeExternalPostUrl(
        'x',
        'https://twitter.com/elonmusk/status/2075259819154341957?s=20'
      )
    ).toBe('https://x.com/elonmusk/status/2075259819154341957');
  });

  it('uses the X status id from the URL as the stable externalPostId', () => {
    expect(
      normalizeExternalPost({
        ...makeScoredPost(1),
        platform: 'x',
        externalPostId: 'unstable-share-id',
        externalPostUrl: 'https://x.com/elonmusk/status/2075259819154341957?s=20',
      }).externalPostId
    ).toBe('2075259819154341957');
  });
});

describe('EngageScanIngestService.persistOpportunities', () => {
  beforeEach(() => vi.clearAllMocks());

  it('no-ops on empty posts', async () => {
    const { svc, oppUpsert } = build();
    await svc.persistOpportunities('org1', null, []);
    expect(oppUpsert).not.toHaveBeenCalled();
  });

  it('upserts the global post by [platform, externalPostId] without per-org columns', async () => {
    const { svc, oppUpsert } = build();
    await svc.persistOpportunities('org1', null, [makeScoredPost(1)]);
    const arg = oppUpsert.mock.calls[0][0];
    expect(arg.where.platform_externalPostId).toEqual({
      platform: 'reddit',
      externalPostId: 't3_1',
    });
    // per-org fields must NOT be on the global row
    expect(arg.create).not.toHaveProperty('score');
    expect(arg.create).not.toHaveProperty('status');
  });

  it('refreshes postContent on re-scan for a title-less platform (X)', async () => {
    // An X row stored by an older extension holds X's wire format in the body
    // (t.co shortlinks instead of the real links). X has no title, so there is
    // no "title\nbody" pair to break — re-scanning must repair the body.
    const { svc, oppUpsert } = build();
    await svc.persistOpportunities('org1', null, [
      {
        ...makeScoredPost(1),
        platform: 'x',
        externalPostId: '2090431343046095255',
        externalPostUrl: 'https://x.com/alex/status/2090431343046095255',
        postContent: 'audit here: https://seo-stuff.com/free-audit',
      },
    ]);
    expect(oppUpsert.mock.calls[0][0].update.postContent).toBe(
      'audit here: https://seo-stuff.com/free-audit'
    );
  });

  it('still leaves postContent untouched on a titled platform that sends no title', async () => {
    // Reddit HAS titles: a row stored before the title column existed holds
    // "title\nbody" in postContent, so a scraper that did not split the pair
    // must not rewrite the body — the guard this asserts is unchanged.
    const { svc, oppUpsert } = build();
    await svc.persistOpportunities('org1', null, [makeScoredPost(1)]);
    expect(oppUpsert.mock.calls[0][0].update).not.toHaveProperty('postContent');
  });

  it('repairs YouTube handles by video ID and URL on re-scan', async () => {
    const { svc, oppUpsert, oppFindFirst, oppUpdate } = build();
    const post = {
      ...makeScoredPost(1), platform: 'youtube', externalPostId: 'rSD2smHw_R8',
      externalPostUrl: 'https://www.youtube.com/watch?v=rSD2smHw_R8',
      authorUsername: 'tech.mayankagg', authorDisplayName: 'Mayank Aggarwal',
      channelId: 'UCcYKjf55fmOsJW_on8UIs9w',
    };
    await svc.persistOpportunities('org1', null, [post]);
    const { authorUsername, channelId } = post;
    expect(oppUpsert.mock.calls[0][0].update).toMatchObject({ authorUsername, channelId });
    oppFindFirst.mockResolvedValueOnce({ id: 'saved' } as any);
    await svc.persistOpportunities('org1', null, [post]);
    expect(oppUpdate.mock.calls[0][0].data).toMatchObject({ authorUsername, channelId });
  });

  it.each([
    ['youtube', 'UCcYKjf55fmOsJW_on8UIs9w', 'UCcYKjf55fmOsJW_on8UIs9w'],
    ['youtube', 'Channel', undefined],
    ['x', 'newname', undefined],
  ])('preserves saved handles on %s re-scan with %s', async (platform, authorUsername, channelId) => {
    const { svc, oppUpsert } = build();
    await svc.persistOpportunities('org1', null, [{
      ...makeScoredPost(1), platform, authorUsername, channelId, authorDisplayName: 'Channel',
    }]);
    expect(oppUpsert.mock.calls[0][0].update).not.toHaveProperty('authorUsername');
  });

  it('refreshes authorFollowers on re-scan when the scanner reports it', async () => {
    // On X there is no channel, so authorFollowers IS scoreAuthority. Leaving it
    // out of the update branch is why a row that landed null stayed null through
    // every later re-scan.
    const { svc, oppUpsert } = build();
    await svc.persistOpportunities('org1', null, [
      { ...makeScoredPost(1), platform: 'x', authorFollowers: 2992 },
    ]);
    expect(oppUpsert.mock.calls[0][0].update.authorFollowers).toBe(2992);
  });

  it('leaves a stored authorFollowers alone when the scanner reports none', async () => {
    // NOT `?? null` like channelFollowers: the field is optional on the ingest
    // DTO and only X reports it, so a scanner that cannot supply it must not
    // clear one that could. The live case is extension version skew — a build
    // predating the relationship_counts fix reports nothing, and clobbering
    // would wipe the count a current build just stored.
    const { svc, oppUpsert } = build();
    await svc.persistOpportunities('org1', null, [
      { ...makeScoredPost(1), platform: 'x', authorFollowers: undefined },
    ]);
    expect(oppUpsert.mock.calls[0][0].update).not.toHaveProperty(
      'authorFollowers'
    );
  });

  it('still writes authorFollowers on create, including a genuine zero', async () => {
    // 0 is a real follower count. The create branch keeps `?? null` because
    // there is no prior value to protect there.
    const { svc, oppUpsert } = build();
    await svc.persistOpportunities('org1', null, [
      { ...makeScoredPost(1), platform: 'x', authorFollowers: 0 },
    ]);
    const arg = oppUpsert.mock.calls[0][0];
    expect(arg.create.authorFollowers).toBe(0);
    expect(arg.update.authorFollowers).toBe(0);
  });

  it('merges rawData instead of letting the archive block it', async () => {
    // The two ingest paths write DIFFERENT keys — the server adapter archives
    // { tweet, author }, the extension contributes { mediaUrls } — so `||`
    // keeps both. The old rule left rawData untouched on update, which read a
    // merge as an either/or and meant an existing row could never gain images.
    const { svc, executeRaw } = build();
    await svc.persistOpportunities('org1', null, [
      {
        ...makeScoredPost(1),
        platform: 'x',
        rawData: { mediaUrls: ['https://pbs.twimg.com/media/a.jpg'] },
      } as any,
    ]);
    expect(executeRaw).toHaveBeenCalledOnce();
    // The payload the merge was handed, regardless of template chunking.
    const args = executeRaw.mock.calls[0].flat().map(String).join(' ');
    expect(args).toContain('mediaUrls');
    expect(args).toContain('https://pbs.twimg.com/media/a.jpg');
  });

  it('performs a shallow merge, not a replace', async () => {
    // Pinned on the SQL: `||` is what preserves { tweet, author }. A plain
    // assignment here would silently discard the server-side archive, which is
    // still the only way to diagnose what the X API returned for a row.
    const { svc, executeRaw } = build();
    await svc.persistOpportunities('org1', null, [
      { ...makeScoredPost(1), platform: 'x', rawData: { mediaUrls: ['a.jpg'] } } as any,
    ]);
    const sql = executeRaw.mock.calls[0][0].join('?');
    expect(sql).toContain('||');
  });

  it('guards the merge on jsonb_typeof, not COALESCE — JSON null is a value', async () => {
    // COALESCE only catches SQL NULL. A row created with no archive held the
    // jsonb SCALAR null instead, which COALESCE passes straight through, and
    // `||` converts BOTH sides to arrays when one is a scalar:
    //   null || {"mediaUrls":[…]}  ->  [null, {"mediaUrls":[…]}]
    // Every later merge appended one more element. The row then holds an ARRAY
    // where opportunityMediaUrls expects an object, so it reads no .mediaUrls
    // and serves [] — the images sat in the column, invisible to every client.
    // Seen on a real Reddit row: scanned before it could carry images, then
    // manually re-imported three times.
    const { svc, executeRaw } = build();
    await svc.persistOpportunities('org1', null, [
      { ...makeScoredPost(1), platform: 'x', rawData: { mediaUrls: ['a.jpg'] } } as any,
    ]);
    const sql = executeRaw.mock.calls[0][0].join('?');
    expect(sql).toContain(`jsonb_typeof("rawData") = 'object'`);
    // The left side must never be COALESCE again — that is the exact bug.
    expect(sql).not.toContain('COALESCE("rawData"');
  });

  it('creates a row with NO archive as SQL NULL, never as JSON null', async () => {
    // The source of the array corruption above. Prisma writes a bare `null`
    // into a Json column as the jsonb SCALAR null — a value, not an absent
    // one — which the merge then had to concatenate onto. "No archive" has to
    // be DbNull so the column is genuinely empty.
    const { svc, oppUpsert } = build();
    await svc.persistOpportunities('org1', null, [makeScoredPost(1)]);
    expect(oppUpsert).toHaveBeenCalledOnce();
    const { create } = oppUpsert.mock.calls[0][0] as any;
    expect(create.rawData).toBe(Prisma.DbNull);
    expect(create.rawData).not.toBeNull();
  });

  it('skips the extra write when the scanner sent no rawData', async () => {
    // Most posts have no attachments, so this is the common path — it must not
    // cost a second UPDATE per row.
    const { svc, executeRaw } = build();
    await svc.persistOpportunities('org1', null, [makeScoredPost(1)]);
    expect(executeRaw).not.toHaveBeenCalled();
  });

  it('skips an empty rawData object too', async () => {
    const { svc, executeRaw } = build();
    await svc.persistOpportunities('org1', null, [
      { ...makeScoredPost(1), rawData: {} } as any,
    ]);
    expect(executeRaw).not.toHaveBeenCalled();
  });

  it('dedups duplicate (platform,externalPostId) within one batch → single global upsert (W3)', async () => {
    const { svc, oppUpsert, stateCreate } = build();
    const dup1 = makeScoredPost(1);
    const dup2 = { ...makeScoredPost(1), metricScore: 999 }; // same id, newer metrics
    await svc.persistOpportunities('org1', null, [dup1, dup2]);
    // one global upsert (not two concurrent upserts on the same unique key)
    expect(oppUpsert).toHaveBeenCalledTimes(1);
    expect(stateCreate).toHaveBeenCalledTimes(1);
    // last-write-wins: the newer metrics are persisted
    expect(oppUpsert.mock.calls[0][0].create.metricScore).toBe(999);
  });

  it('creates, upgrades and refreshes signed Xiaohongshu notes without allowing legacy scans to downgrade them', async () => {
    const { svc, oppUpsert } = build();
    const externalPostId = '6b2f7f26000000001203d55c';
    const legacy = 'https://www.xiaohongshu.com/search_result_ai?keyword=AI&source=web_explore_feed#' + externalPostId;
    const detail = 'https://www.xiaohongshu.com/explore/' + externalPostId + '?xsec_token=fixture';
    const refreshed = detail + '2';
    const scan = async (externalPostUrl: string) => {
      await svc.persistOpportunities('org1', null, [{
        ...makeScoredPost(1), platform: 'xiaohongshu', externalPostId, externalPostUrl,
      }]);
      return oppUpsert.mock.calls.at(-1)![0];
    };
    const first = await scan(detail);
    expect(first.where.platform_externalPostId).toEqual({ platform: 'xiaohongshu', externalPostId });
    expect(first.create.externalPostUrl).toBe(detail);
    expect(first.update.externalPostUrl).toBe(detail);
    expect((await scan(legacy)).update).not.toHaveProperty('externalPostUrl');
    expect((await scan(refreshed)).update.externalPostUrl).toBe(refreshed);
    expect(oppUpsert).toHaveBeenCalledTimes(3);
  });

  it('dedups duplicate X share URLs within one batch after canonicalization', async () => {
    const { svc, oppUpsert, stateCreate } = build();
    const first = {
      ...makeScoredPost(1),
      platform: 'x',
      externalPostId: 'share-a',
      externalPostUrl: 'https://x.com/elonmusk/status/2075259819154341957?s=20',
    };
    const second = {
      ...makeScoredPost(2),
      platform: 'x',
      externalPostId: 'share-b',
      externalPostUrl: 'https://twitter.com/elonmusk/status/2075259819154341957?ref_src=twsrc%5Etfw',
      metricScore: 999,
    };

    await svc.persistOpportunities('org1', null, [first, second]);

    expect(oppUpsert).toHaveBeenCalledTimes(1);
    expect(stateCreate).toHaveBeenCalledTimes(1);
    expect(oppUpsert.mock.calls[0][0].where.platform_externalPostId).toEqual({
      platform: 'x',
      externalPostId: '2075259819154341957',
    });
    expect(oppUpsert.mock.calls[0][0].create.externalPostUrl).toBe(
      'https://x.com/elonmusk/status/2075259819154341957'
    );
    expect(oppUpsert.mock.calls[0][0].create.metricScore).toBe(999);
  });

  it('updates an existing global post found by normalized platform+externalPostUrl', async () => {
    const { svc, oppFindFirst, oppUpsert, oppUpdate, stateFindFirst, stateCreate } = build();
    oppFindFirst.mockResolvedValueOnce({ id: 'opp_existing' });

    await svc.persistOpportunities('org1', null, [
      {
        ...makeScoredPost(1),
        platform: 'x',
        externalPostId: '2075259819154341957',
        externalPostUrl: 'https://x.com/elonmusk/status/2075259819154341957?s=20',
      },
    ]);

    expect(oppFindFirst).toHaveBeenCalledWith({
      where: {
        platform: 'x',
        externalPostUrl: 'https://x.com/elonmusk/status/2075259819154341957',
      },
      select: { id: true },
    });
    expect(oppUpsert).not.toHaveBeenCalled();
    expect(oppUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'opp_existing' } })
    );
    expect(stateFindFirst).toHaveBeenCalledWith({
      where: { organizationId: 'org1', projectId: null, opportunityId: 'opp_existing' },
      select: { id: true },
    });
    expect(stateCreate.mock.calls[0][0].data).toEqual(
      expect.objectContaining({ organizationId: 'org1', projectId: null, opportunityId: 'opp_existing' })
    );
  });

  it('upserts per-org state NEW on create, aligned to its post id', async () => {
    const { svc, stateCreate } = build();
    await svc.persistOpportunities('org1', null, [makeScoredPost(1)]);
    const arg = stateCreate.mock.calls[0][0].data;
    expect(arg.organizationId).toBe('org1');
    expect(arg.projectId).toBeNull();
    expect(arg.opportunityId).toBe('opp_t3_1');
    expect(arg.status).toBe('NEW');
    expect(arg.score).toBe(70);
    expect(arg.isCurrentlyMatched).toBe(true);
  });

  it('upserts per-project state via the compound key when projectId is set (not findFirst+create)', async () => {
    const { svc, stateUpsert, stateFindFirst, stateCreate } = build();
    await svc.persistOpportunities('org1', 'proj-1', [makeScoredPost(1)]);
    expect(stateFindFirst).not.toHaveBeenCalled();
    expect(stateCreate).not.toHaveBeenCalled();
    expect(stateUpsert).toHaveBeenCalledTimes(1);
    const arg = stateUpsert.mock.calls[0][0];
    expect(arg.where.organizationId_projectId_opportunityId).toEqual({
      organizationId: 'org1',
      projectId: 'proj-1',
      opportunityId: 'opp_t3_1',
    });
    expect(arg.create.projectId).toBe('proj-1');
  });
});

// These persistence fixtures exercise posts above the current score threshold.
function rawPost(over: any = {}): any {
  return {
    id: 'r1',
    platform: 'reddit',
    externalPostId: 't3_1',
    externalPostUrl: 'https://reddit.com/1',
    authorUsername: 'u1',
    postContent: 'I love react and nextjs',
    postPublishedAt: recentlyPublished(),
    channelId: 'webdev',
    metricLikes: 0, metricReplies: 0, metricRetweets: 0, metricQuotes: 0,
    metricScore: 850, metricComments: 50,
    ...over,
  };
}

const ctx = {
  organizationId: 'org1',
  projectId: null,
  keywords: [{ id: 'k1', keyword: 'react', type: null, enabled: true }],
  trackedAccounts: [],
  monitoredChannels: [{ platform: 'reddit', channelId: 'webdev' }],
} as any;

describe('EngageScanIngestService.scoreForOrg', () => {
  it('drops posts that match no keyword', async () => {
    const { svc } = build();
    const out = await svc.scoreForOrg([rawPost({ postContent: 'unrelated chatter' })], ctx);
    expect(out).toEqual([]);
  });

  it('returns [] when the org has no keywords', async () => {
    const { svc } = build();
    expect(await svc.scoreForOrg([rawPost()], { ...ctx, keywords: [] })).toEqual([]);
  });

  it('marks a post in a monitored subreddit as tracked', async () => {
    const { svc } = build();
    const out = await svc.scoreForOrg([rawPost()], ctx);
    // high-engagement post matching "react" in a monitored subreddit → scored
    expect(out.length).toBe(1);
    expect(out[0].isFromTrackedAccount).toBe(true);
    expect(out[0].scoreTracked).toBeGreaterThan(0);
  });
});

describe('EngageScanIngestService.ingestForOrg', () => {
  beforeEach(() => vi.clearAllMocks());

  it('applies the latest configured ingest score before persisting scan results', async () => {
    const getIngestMinScore = vi.fn().mockResolvedValueOnce(105).mockResolvedValueOnce(0);
    const { svc, oppUpsert } = build({ getIngestMinScore });
    expect(await svc.ingestForOrg(ctx, [rawPost()])).toBe(0);
    expect(oppUpsert).not.toHaveBeenCalled();
    expect(await svc.ingestForOrg(ctx, [rawPost()])).toBe(1);
    expect(oppUpsert).toHaveBeenCalledOnce();
  });

  it('returns 0 and persists nothing when nothing scores', async () => {
    const { svc, oppUpsert } = build();
    const n = await svc.ingestForOrg(ctx, [rawPost({ postContent: 'nope' })]);
    expect(n).toBe(0);
    expect(oppUpsert).not.toHaveBeenCalled();
  });

  it('scores → persists → counts for a matching post', async () => {
    const { svc, oppUpsert, stateCreate } = build();
    const n = await svc.ingestForOrg(ctx, [rawPost()]);
    expect(n).toBe(1);
    expect(oppUpsert).toHaveBeenCalledTimes(1);
    expect(stateCreate).toHaveBeenCalledTimes(1);
  });
});

function oppRow(over: any = {}): any {
  return {
    id: 'opp1',
    platform: 'reddit',
    externalPostId: 't3_1',
    externalPostUrl: 'https://reddit.com/1',
    channelId: 'webdev',
    channelName: null,
    channelFollowers: 5000,
    authorUsername: 'u1',
    authorDisplayName: null,
    authorFollowers: null,
    authorAvatarUrl: null,
    postContent: 'react and nextjs are great',
    postPublishedAt: recentlyPublished(),
    metricLikes: 0, metricReplies: 0, metricRetweets: 0, metricQuotes: 0,
    metricBookmarks: 0, metricViews: 0, metricShares: 0, metricSaves: 0,
    metricScore: 850, metricUpvoteRatio: null, metricComments: 50,
    ...over,
  };
}

describe('EngageScanIngestService.attributeExisting', () => {
  beforeEach(() => vi.clearAllMocks());

  it('no-ops on empty input', async () => {
    const { svc, stateCreate } = build();
    expect(await svc.attributeExisting(ctx, [])).toBe(0);
    expect(stateCreate).not.toHaveBeenCalled();
  });

  it('re-scores existing opportunities and writes ONLY per-org state (no global upsert)', async () => {
    const { svc, oppUpsert, stateFindFirst, stateCreate } = build();
    const n = await svc.attributeExisting(ctx, [oppRow()]);
    expect(n).toBe(1);
    expect(oppUpsert).not.toHaveBeenCalled(); // global row untouched
    expect(stateFindFirst).toHaveBeenCalledWith({
      where: { organizationId: 'org1', projectId: null, opportunityId: 'opp1' },
      select: { id: true },
    });
    const arg = stateCreate.mock.calls[0][0].data;
    expect(arg.organizationId).toBe('org1');
    expect(arg.projectId).toBeNull();
    expect(arg.opportunityId).toBe('opp1');
    expect(arg.status).toBe('NEW');
  });

  it('returns the count of states actually written, not scored candidates (W4)', async () => {
    const { svc, stateCreate } = build();
    // two matching opportunities → two state writes → count 2
    const n = await svc.attributeExisting(ctx, [oppRow(), oppRow({ id: 'opp2', externalPostId: 't3_2' })]);
    expect(n).toBe(stateCreate.mock.calls.length); // count == actual writes
    expect(n).toBe(2);
  });

  it('skips opportunities that do not match the org keywords', async () => {
    const { svc, stateCreate } = build();
    const n = await svc.attributeExisting(ctx, [oppRow({ postContent: 'totally unrelated' })]);
    expect(n).toBe(0);
    expect(stateCreate).not.toHaveBeenCalled();
  });
});

describe('EngageScanIngestService.classifyIntents', () => {
  it('falls back to discussion when the classifier returns nothing', async () => {
    const { svc } = build();
    const [out] = await svc.classifyIntents([makeScoredPost(1)]);
    expect(out.primaryIntent).toBe('discussion');
    expect(out.intentTags).toEqual(['discussion']);
  });
});

describe('EngageScanIngestService.updateKeywordHitCounts', () => {
  beforeEach(() => vi.clearAllMocks());

  it('increments hits for matched, enabled keywords (skipping recently counted)', async () => {
    const { svc, kwUpdate, txRun } = build();
    const kws = [
      { id: 'k1', keyword: 'react', enabled: true },
      { id: 'k2', keyword: 'vue', enabled: true }, // not in content → no hit
    ] as any;
    await svc.updateKeywordHitCounts('org1', [makeScoredPost(1)], kws);
    expect(kwUpdate).toHaveBeenCalledTimes(1);
    expect(kwUpdate.mock.calls[0][0].where.id).toBe('k1');
    expect(txRun).toHaveBeenCalledTimes(1);
  });

  it('no-ops when nothing matches', async () => {
    const { svc, txRun } = build();
    await svc.updateKeywordHitCounts('org1', [makeScoredPost(1)], [
      { id: 'k2', keyword: 'svelte', enabled: true },
    ] as any);
    expect(txRun).not.toHaveBeenCalled();
  });
});

describe('EngageScanIngestService — addressless posts', () => {
  beforeEach(() => vi.clearAllMocks());

  it('never persists a post with no externalPostUrl', async () => {
    const { svc, oppUpsert } = build();

    await svc.persistOpportunities('org1', null, [
      { ...makeScoredPost(1), externalPostUrl: '' },
    ] as any);

    // The whole failure this gate exists for: such a row cannot be replied to,
    // yet the reply driver would pick it up, pay to draft a reply, queue it,
    // and only the in-browser poster would find there is nowhere to send it —
    // every lease cycle, forever, since the record never leaves QUEUE.
    expect(oppUpsert).not.toHaveBeenCalled();
  });

  it('treats a whitespace-only address as no address', async () => {
    const { svc, oppUpsert } = build();

    await svc.persistOpportunities('org1', null, [
      { ...makeScoredPost(1), externalPostUrl: '   ' },
    ] as any);

    expect(oppUpsert).not.toHaveBeenCalled();
  });

  it('keeps the addressed posts in a mixed batch', async () => {
    const { svc, oppUpsert } = build();

    await svc.persistOpportunities('org1', null, [
      { ...makeScoredPost(1), externalPostUrl: '' },
      makeScoredPost(2),
    ] as any);

    // One bad row must not cost the scan its good ones — and, before this gate,
    // two addressless rows in ONE batch also collapsed onto the same dedup key
    // (`<platform>:<externalPostUrl>`) and silently overwrote each other.
    expect(oppUpsert).toHaveBeenCalledTimes(1);
    expect(
      oppUpsert.mock.calls[0][0].where.platform_externalPostId.externalPostId
    ).toBe('t3_2');
  });

  it('reports what it dropped', () => {
    const { svc } = build();

    const { kept, dropped } = svc.filterAddressless([
      { platform: 'linkedin', externalPostUrl: '' },
      { platform: 'linkedin', externalPostUrl: 'https://www.linkedin.com/feed/update/urn:li:activity:1/' },
    ]);

    expect(dropped).toBe(1);
    expect(kept).toHaveLength(1);
  });
});

describe('EngageScanIngestService — manual import (POST /engage/opportunities/manual-import)', () => {
  beforeEach(() => vi.clearAllMocks());

  const manualRawPost: any = {
    id: 'manual-1',
    platform: 'reddit',
    externalPostId: 'ext-manual-1',
    externalPostUrl: 'https://reddit.com/r/webdev/comments/manual-1',
    authorUsername: 'someone',
    postContent: 'this post matches no configured keyword at all',
    postPublishedAt: recentlyPublished(),
    metricLikes: 0,
    metricReplies: 0,
    metricRetweets: 0,
    metricQuotes: 0,
    metricScore: 0,
    metricComments: 0,
  };

  it('scoreManualPost never returns null even when no keyword matches and none are configured', () => {
    const { svc } = build();
    const ctx = {
      organizationId: 'org1',
      projectId: null,
      keywords: [],
      trackedAccounts: [],
      monitoredChannels: [],
    };
    const scored = svc.scoreManualPost(manualRawPost, ctx);
    expect(scored).not.toBeNull();
    expect(scored.scoreKeyword).toBe(0);
    expect(scored.matchedKeywords).toEqual([]);
  });

  it('scoreManualPost still applies the tracked-account bonus', () => {
    const { svc } = build();
    const ctx = {
      organizationId: 'org1',
      projectId: null,
      keywords: [],
      trackedAccounts: [{ platform: 'reddit', username: 'someone' }],
      monitoredChannels: [],
    };
    // Tracked bonus only applies to 'x' by construction (see scoreAllForOrg);
    // an x post from a tracked username must score the +5 bonus even through
    // the manual-import path.
    const scored = svc.scoreManualPost(
      { ...manualRawPost, platform: 'x' },
      { ...ctx, trackedAccounts: [{ platform: 'x', username: 'someone' }] }
    );
    expect(scored.scoreTracked).toBe(5);
  });

  it('persistOpportunities({ skipTtlGate: true }) keeps a post the default TTL gate would drop', async () => {
    const { svc, oppUpsert } = build();
    const stale = {
      ...makeScoredPost(9),
      postPublishedAt: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000), // 30d old, past reddit's 7d default TTL
    };

    const droppedByDefault = await svc.persistOpportunities('org1', null, [stale]);
    expect(droppedByDefault).toEqual([]);
    expect(oppUpsert).not.toHaveBeenCalled();

    const kept = await svc.persistOpportunities('org1', null, [stale], {
      skipTtlGate: true,
    });
    expect(kept).toHaveLength(1);
    expect(oppUpsert).toHaveBeenCalledTimes(1);
  });

  it('ingestManualPost persists unconditionally and returns the opportunity id', async () => {
    const { svc, oppUpsert, stateCreate } = build();
    const ctx = {
      organizationId: 'org1',
      projectId: null,
      keywords: [{ id: 'k1', keyword: 'nonmatching', type: 'GENERAL', enabled: true }],
      trackedAccounts: [],
      monitoredChannels: [],
    };

    const opportunityId = await svc.ingestManualPost(ctx as any, manualRawPost);

    expect(opportunityId).toBe('opp_ext-manual-1');
    expect(oppUpsert).toHaveBeenCalledTimes(1);
    expect(stateCreate).toHaveBeenCalledTimes(1);
    expect(stateCreate.mock.calls[0][0].data.opportunityId).toBe(opportunityId);
  });

  it('ingestManualPost throws instead of silently returning nothing when nothing persisted', async () => {
    const { svc } = build();
    const ctx = {
      organizationId: 'org1',
      projectId: null,
      keywords: [],
      trackedAccounts: [],
      monitoredChannels: [],
    };
    // externalPostUrl empty would fail DTO validation before reaching here in
    // production, but the service itself must not swallow that case silently.
    await expect(
      svc.ingestManualPost(ctx as any, { ...manualRawPost, externalPostUrl: '' })
    ).rejects.toThrow(/no persisted row/);
  });
});
