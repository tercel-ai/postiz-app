import 'reflect-metadata';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { XhsTargetQueryDto } from '../../dtos/engage/xiaohongshu-target.dto';
import { EngageRepository } from '../engage.repository';

// Triage of broken-address opportunities: which rows may be deleted, and which
// are spared because someone was charged for work against them. Getting this
// wrong in the deleting direction destroys paid work, so every signal that
// spares a row is pinned here.

const deleteMany = vi.fn();
const findManyReplies = vi.fn();
const findManyStates = vi.fn();
const findManyCharges = vi.fn();
const findManyOpps = vi.fn();
const countOpps = vi.fn();
const updateMany = vi.fn();
const countStates = vi.fn(async (_query: unknown) => 0);
const groupStates = vi.fn(async (_query: unknown) => []);
const transaction = vi.fn();

/** EngageRepository with only the four models this triage touches wired up. */
function buildRepo(scanConfig?: { getListDefaultMinScore: () => Promise<number> }): EngageRepository {
  const opportunity = {
    model: {
      engageOpportunity: {
        deleteMany,
        findMany: findManyOpps,
        count: countOpps,
        updateMany,
      },
    },
  };
  const oppState = {
    model: { engageOpportunityState: {
      findMany: findManyStates,
      count: countStates,
      groupBy: groupStates,
    } },
  };
  const sentReply = {
    model: { engageSentReply: { findMany: findManyReplies } },
  };
  const billingRecord = {
    model: { billingRecord: { findMany: findManyCharges } },
  };
  const unused = {} as never;

  return new EngageRepository(
    unused, // _config
    unused, // _keyword
    unused, // _trackedAccount
    opportunity as never,
    oppState as never,
    sentReply as never,
    unused, // _integration
    unused, // _integrationProject
    unused, // _post
    { model: { $transaction: transaction } } as never,
    unused, // _scanCursor
    unused, // _keywordInitialScan
    billingRecord as never,
    undefined,
    scanConfig as never
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  findManyReplies.mockResolvedValue([]);
  findManyStates.mockResolvedValue([]);
  findManyCharges.mockResolvedValue([]);
  findManyOpps.mockResolvedValue([]);
  deleteMany.mockResolvedValue({ count: 0 });
  transaction.mockImplementation(async (run) => run({
    engageOpportunity: { findMany: findManyOpps, deleteMany },
    engageOpportunityState: { findMany: findManyStates },
    engageSentReply: { findMany: findManyReplies },
    billingRecord: { findMany: findManyCharges },
  }));
});

describe('default opportunity list score', () => {
  it('applies the same configured threshold to total and breakdown, with an explicit zero override', async () => {
    const getListDefaultMinScore = vi.fn(async () => 10);
    const repo = buildRepo({ getListDefaultMinScore });
    await repo.countOpportunities('org', {});
    expect(countStates).toHaveBeenLastCalledWith({
      where: expect.objectContaining({ score: { gte: 10 } }),
    });
    expect(groupStates).toHaveBeenLastCalledWith(expect.objectContaining({
      where: expect.objectContaining({ score: { gte: 10 } }),
    }));
    await repo.countOpportunities('org', { minScore: 0 });
    expect(countStates).toHaveBeenLastCalledWith({
      where: expect.objectContaining({ score: { gte: 0 } }),
    });
    expect(getListDefaultMinScore).toHaveBeenCalledTimes(1);
  });
});

describe('periodic low-score cleanup', () => {
  it('requires all project matches to be old, low-scored and inactive and preserves generation evidence', async () => {
    const cutoff = new Date('2026-10-27T00:00:00Z');
    findManyOpps.mockResolvedValue([
      { id: 'unused' }, { id: 'history' }, { id: 'legacy' }, { id: 'reply' },
    ]);
    findManyStates.mockResolvedValue([
      { opportunityId: 'unused', generationHistory: [] },
      { opportunityId: 'history', generationHistory: [{ source: 'ai' }] },
    ]);
    findManyCharges.mockResolvedValue([{ relatedId: 'legacy' }]);
    findManyReplies.mockResolvedValue([{ opportunityId: 'reply' }]);
    deleteMany.mockResolvedValue({ count: 1 });
    const eligible = {
      createdAt: { lt: cutoff },
      postPublishedAt: { lt: cutoff },
      sentReplies: { none: {} },
      referencedByPosts: { none: {} },
      states: { some: {}, none: { OR: [
        { status: { notIn: ['EXPIRED', 'DISMISSED'] } },
        { score: { gte: 10 } },
        { createdAt: { gte: cutoff } },
        { bookmarked: true },
      ] } },
    };

    expect(await buildRepo().deleteStaleLowScoreOpportunities(cutoff, 10)).toBe(1);
    expect(transaction).toHaveBeenCalledWith(
      expect.any(Function), { isolationLevel: 'Serializable' }
    );
    expect(findManyOpps).toHaveBeenCalledWith(expect.objectContaining({ where: eligible }));
    expect(findManyCharges).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ businessType: 'engage_reply' }),
    }));
    expect(deleteMany).toHaveBeenCalledWith({ where: { ...eligible, id: { in: ['unused'] } } });
  });

  it('checks the ledger again when a concurrent reservation forces a retry', async () => {
    findManyOpps.mockResolvedValue([{ id: 'racing' }]);
    findManyCharges.mockResolvedValue([{ relatedId: 'racing' }]);
    transaction.mockRejectedValueOnce({ code: 'P2034' });

    expect(await buildRepo().deleteStaleLowScoreOpportunities(new Date(0), 10)).toBe(0);
    expect(transaction).toHaveBeenCalledTimes(2);
    expect(deleteMany).not.toHaveBeenCalled();
  });
});

describe('deleteOpportunitiesForAdmin — what is spared', () => {
  it('deletes a row with no replies, no history and no charge', async () => {
    deleteMany.mockResolvedValue({ count: 1 });

    const res = await buildRepo().deleteOpportunitiesForAdmin(['free']);

    expect(deleteMany).toHaveBeenCalledWith({ where: { id: { in: ['free'] } } });
    expect(res).toEqual({ deleted: 1, skipped: 0 });
  });

  it('spares a row that has a sent reply', async () => {
    findManyReplies.mockResolvedValue([{ opportunityId: 'paid' }]);

    const res = await buildRepo().deleteOpportunitiesForAdmin(['paid']);

    expect(deleteMany).not.toHaveBeenCalled();
    expect(res).toEqual({ deleted: 0, skipped: 1 });
  });

  it('spares a row with a non-empty generationHistory', async () => {
    findManyStates.mockResolvedValue([
      { opportunityId: 'paid', generationHistory: [{ source: 'ai' }] },
    ]);

    expect(await buildRepo().deleteOpportunitiesForAdmin(['paid'])).toEqual({
      deleted: 0,
      skipped: 1,
    });
  });

  it('does NOT spare a row whose generationHistory is an empty array', async () => {
    deleteMany.mockResolvedValue({ count: 1 });
    findManyStates.mockResolvedValue([
      { opportunityId: 'free', generationHistory: [] },
    ]);

    expect(await buildRepo().deleteOpportunitiesForAdmin(['free'])).toEqual({
      deleted: 1,
      skipped: 0,
    });
  });

  it('spares a legacy row that only has a charge — history is NULL there', async () => {
    // The signal that matters most: generationHistory was added later, so paid
    // generations from before it exists carry SQL NULL. Judging by history
    // alone would read those as free and delete them.
    findManyCharges.mockResolvedValue([{ relatedId: 'legacy' }]);

    expect(await buildRepo().deleteOpportunitiesForAdmin(['legacy'])).toEqual({
      deleted: 0,
      skipped: 1,
    });
  });

  it('spares a row whose only charge was released', async () => {
    // releaseReplyGeneration fires both when generateDraft threw (nothing made)
    // and when queueAutoReply failed to persist a draft that WAS made. Those are
    // indistinguishable in the data, so the charge row alone spares the row —
    // hence no status filter on the query at all.
    await buildRepo().deleteOpportunitiesForAdmin(['maybe']);

    expect(findManyCharges).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ businessType: 'engage_reply' }),
      })
    );
    const [[call]] = findManyCharges.mock.calls;
    expect(JSON.stringify(call.where)).not.toContain('status');
  });

  it('deletes only the free rows out of a mixed batch', async () => {
    findManyReplies.mockResolvedValue([{ opportunityId: 'a' }]);
    findManyCharges.mockResolvedValue([{ relatedId: 'c' }]);
    deleteMany.mockResolvedValue({ count: 2 });

    const res = await buildRepo().deleteOpportunitiesForAdmin(['a', 'b', 'c', 'd']);

    expect(deleteMany).toHaveBeenCalledWith({ where: { id: { in: ['b', 'd'] } } });
    expect(res).toEqual({ deleted: 2, skipped: 2 });
  });

  it('touches nothing for an empty id list', async () => {
    const res = await buildRepo().deleteOpportunitiesForAdmin([]);

    expect(deleteMany).not.toHaveBeenCalled();
    expect(res).toEqual({ deleted: 0, skipped: 0 });
  });
});

describe('listOpportunitiesForAdmin', () => {
  const row = {
    id: 'o1',
    platform: 'linkedin',
    externalPostId: 'sdui-abc',
    externalPostUrl: 'https://www.linkedin.com/company/harba1/posts/',
    postContent: 'body',
    authorDisplayName: 'HARBA',
    postPublishedAt: new Date('2026-08-18T00:00:00Z'),
  };

  beforeEach(() => {
    findManyOpps.mockResolvedValue([row]);
    countOpps.mockResolvedValue(1);
  });

  it('flags rows with paid work so the client repairs instead of deleting', async () => {
    findManyCharges.mockResolvedValue([{ relatedId: 'o1' }]);

    const res = await buildRepo().listOpportunitiesForAdmin({ platform: 'linkedin' });

    expect(res.items[0].replyCount).toBe(1);
    expect(res.total).toBe(1);
  });

  it('reports a free row as deletable', async () => {
    const res = await buildRepo().listOpportunitiesForAdmin({});
    expect(res.items[0].replyCount).toBe(0);
  });

  it('filters to entity-page addresses only when asked', async () => {
    await buildRepo().listOpportunitiesForAdmin({ onlyBrokenUrls: true });

    const where = findManyOpps.mock.calls[0][0].where;
    expect(JSON.stringify(where.OR)).toContain('linkedin.com/company/');
    expect(JSON.stringify(where.OR)).toContain('linkedin.com/school/');
    expect(JSON.stringify(where.OR)).toContain('linkedin.com/showcase/');
  });

  it('applies no URL filter without the flag', async () => {
    await buildRepo().listOpportunitiesForAdmin({});
    expect(findManyOpps.mock.calls[0][0].where.OR).toBeUndefined();
  });

  it('pages from 1 and never serves soft-deleted rows', async () => {
    await buildRepo().listOpportunitiesForAdmin({ page: 3, pageSize: 25 });

    const args = findManyOpps.mock.calls[0][0];
    expect(args.skip).toBe(50);
    expect(args.take).toBe(25);
    expect(args.where.deletedAt).toBeNull();
  });
});

describe('repairOpportunityUrlsForAdmin', () => {
  it('writes only externalPostUrl, never the id it was verified against', async () => {
    updateMany.mockResolvedValue({ count: 1 });

    const res = await buildRepo().repairOpportunityUrlsForAdmin([
      { id: 'o1', externalPostUrl: 'https://www.linkedin.com/posts/a_b-activity-1-Z/' },
    ]);

    expect(updateMany).toHaveBeenCalledWith({
      where: { id: 'o1', deletedAt: null, platform: { not: 'xiaohongshu' } },
      data: { externalPostUrl: 'https://www.linkedin.com/posts/a_b-activity-1-Z/' },
    });
    expect(res).toEqual({ updated: 1 });
  });

  it('counts a vanished row as not updated rather than failing the batch', async () => {
    updateMany.mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 1 });

    const res = await buildRepo().repairOpportunityUrlsForAdmin([
      { id: 'gone', externalPostUrl: 'https://www.linkedin.com/posts/x-activity-1-Z/' },
      { id: 'here', externalPostUrl: 'https://www.linkedin.com/posts/y-activity-2-Z/' },
    ]);

    expect(res).toEqual({ updated: 1 });
  });
});

describe('signed-in Xiaohongshu note repair', () => {
  it('limits the list and its count to the user organization without global billing information', async () => {
    findManyOpps.mockResolvedValueOnce([]);
    countOpps.mockResolvedValueOnce(0);
    await buildRepo().listXhsNotes('org', { page: 2, pageSize: 25, onlyBrokenUrls: true });
    const where = { platform: 'xiaohongshu', deletedAt: null, states: { some: { organizationId: 'org' } },
      externalPostUrl: { startsWith: 'https://www.xiaohongshu.com/search_result_ai?' } };
    expect(findManyOpps).toHaveBeenCalledWith(expect.objectContaining({ where, skip: 25, take: 25 }));
    expect(countOpps).toHaveBeenCalledWith({ where });
    expect(findManyCharges).not.toHaveBeenCalled();
  });

  it('never runs an unscoped repair', async () => {
    await expect(buildRepo().repairXhsNotes('', [])).rejects.toThrow('ORGANIZATION_REQUIRED');
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('requires the previous URL and binds a Xiaohongshu repair to the stored note ID', async () => {
    const id = '6b2f7f26000000001203d55c';
    const externalPostUrl = 'https://www.xiaohongshu.com/explore/' + id + '?xsec_token=fixture&xsec_source=pc_search';
    const previousUrl = 'https://www.xiaohongshu.com/search_result_ai?keyword=AI&source=web_explore_feed#' + id;
    await expect(buildRepo().repairXhsNotes('org', [
      { id: 'valid', externalPostUrl, previousUrl },
      { id: 'missing', externalPostUrl, previousUrl: '' },
    ])).rejects.toThrow('XIAOHONGSHU_PREVIOUS_URL_REQUIRED');
    await expect(buildRepo().repairXhsNotes('org', [
      { id: 'valid', externalPostUrl, previousUrl },
      { id: 'invalid', externalPostUrl: previousUrl, previousUrl },
    ])).rejects.toThrow('INVALID_XIAOHONGSHU_DETAIL_URL');
    expect(updateMany).not.toHaveBeenCalled();
    updateMany.mockResolvedValueOnce({ count: 0 });
    expect(await buildRepo().repairXhsNotes('org', [{ id: 'row', externalPostUrl, previousUrl }])).toEqual({ updated: 0 });
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: 'row', deletedAt: null, platform: 'xiaohongshu', externalPostId: id, externalPostUrl: previousUrl, states: { some: { organizationId: 'org' } } },
      data: { externalPostUrl },
    });
  });

  it('updates an eligible note and skips stale or inaccessible rows in the same batch', async () => {
    const externalPostUrl = 'https://www.xiaohongshu.com/explore/6b2f7f26000000001203d55c?xsec_token=new';
    const previousUrl = externalPostUrl.replace('new', 'expired');
    updateMany.mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 1 });
    const items = ['inaccessible', 'owned'].map(id => ({ id, externalPostUrl, previousUrl }));
    expect(await buildRepo().repairXhsNotes('org', items)).toEqual({ updated: 1 });
    for (const [args] of updateMany.mock.calls) {
      expect(args.where.states).toEqual({ some: { organizationId: 'org' } });
      expect(args.data).toEqual({ externalPostUrl });
    }
  });

  it('finds a signed note by ID despite the default broken-only filter and scopes it to the current organization', async () => {
    const noteId = '6b2f7f26000000001203d55c';
    const query = plainToInstance(XhsTargetQueryDto, { noteId });
    expect(await validate(query)).toEqual([]);
    expect(query.onlyBrokenUrls).toBe(true);
    const row = { id: 'row', platform: 'xiaohongshu', externalPostId: noteId, authorUsername: 'author',
      externalPostUrl: 'https://www.xiaohongshu.com/explore/' + noteId + '?xsec_token=fixture' };
    findManyOpps.mockResolvedValueOnce([row]).mockResolvedValueOnce([]);
    const repo = buildRepo();
    expect(await repo.listXhsNotes('org', query)).toEqual({ items: [row], total: 1, page: 1, pageSize: 25 });
    expect(findManyOpps).toHaveBeenCalledWith(expect.objectContaining({
      where: { platform: 'xiaohongshu', externalPostId: noteId, deletedAt: null, states: { some: { organizationId: 'org' } } },
      select: { id: true, platform: true, externalPostId: true, authorUsername: true, externalPostUrl: true, postContent: false },
    }));
    expect(await repo.listXhsNotes('other', query)).toMatchObject({ items: [], total: 0 });
    expect(countOpps).not.toHaveBeenCalled();
  });

  it.each(['', 'abc', 'X'.repeat(24), 'a'.repeat(25)])('rejects malformed note ID %s instead of listing other notes', async noteId => {
    const errors = await validate(plainToInstance(XhsTargetQueryDto, { noteId }));
    expect(errors.some(error => error.property === 'noteId')).toBe(true);
  });
});
