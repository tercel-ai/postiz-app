import { afterEach, describe, expect, it, vi } from 'vitest';
import { refreshYouTubeAuthors, youtubeHandle } from './refresh-youtube-author-handles';

vi.mock('node:timers/promises', () => ({ setTimeout: async () => {} }));

const row = {
  id: 'old-video', externalPostId: 'rSD2smHw_R8', channelId: 'UCcYKjf55fmOsJW_on8UIs9w',
  authorUsername: 'UCcYKjf55fmOsJW_on8UIs9w', authorDisplayName: 'Mayank Aggarwal',
};

function fixture() {
  const findMany = vi.fn().mockResolvedValueOnce([row]).mockResolvedValue([]);
  const updateMany = vi.fn().mockResolvedValue({ count: 1 });
  const fields = { channelId: 'channelRef', authorDisplayName: 'displayRef' };
  const db = { engageOpportunity: { findMany, updateMany, fields } };
  const fetchPage = vi.fn().mockResolvedValue(Response.json({ author_url: 'https://www.youtube.com/@tech.mayankagg' }));
  vi.stubGlobal('fetch', fetchPage);
  return { db: db as unknown as Parameters<typeof refreshYouTubeAuthors>[0], findMany, updateMany, fetchPage };
}

describe('historical YouTube usernames', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

  it('previews only historical fallbacks and leaves the database unchanged', async () => {
    vi.useFakeTimers({ now: new Date('2026-12-21T11:00:00Z') });
    const { db, findMany, updateMany, fetchPage } = fixture();
    expect(await refreshYouTubeAuthors(db, { video: row.externalPostId })).toMatchObject({ planned: 1, updated: 0 });
    expect(findMany.mock.calls[0][0].where).toMatchObject({
      platform: 'youtube', deletedAt: null, externalPostId: row.externalPostId,
      postPublishedAt: { lt: new Date('2026-12-14T11:00:00Z') },
      OR: [
        { authorUsername: { equals: 'channelRef' } },
        { channelId: null, authorUsername: { equals: 'displayRef' } },
      ],
    });
    expect(new URL(fetchPage.mock.calls[0][0]).searchParams.get('url')).toBe('https://www.youtube.com/watch?v=rSD2smHw_R8');
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('repairs a collaboration by video ID and guards against concurrent changes', async () => {
    const { db, findMany, updateMany, fetchPage } = fixture();
    const byline = 'KT - 케이티 and 4 more';
    const collab: typeof row = { ...row, externalPostId: 'gUFafJG4220', channelId: null, authorUsername: byline, authorDisplayName: byline };
    findMany.mockReset().mockResolvedValueOnce([collab]).mockResolvedValue([]);
    fetchPage.mockResolvedValueOnce(Response.json({ author_url: 'https://www.youtube.com/@KT_CORP' }));
    updateMany.mockResolvedValueOnce({ count: 0 });
    expect(await refreshYouTubeAuthors(db, { execute: true })).toMatchObject({ planned: 1, updated: 0, conflicts: 1 });
    expect(updateMany.mock.calls[0][0].where).toMatchObject({ ...collab, platform: 'youtube', deletedAt: null });
    expect(updateMany.mock.calls[0][0].data).toEqual({ authorUsername: 'KT_CORP' });
  });

  it('updates only the username when the original record still matches', async () => {
    const { db, updateMany } = fixture();
    expect(await refreshYouTubeAuthors(db, { execute: true })).toMatchObject({ planned: 1, updated: 1 });
    expect(updateMany.mock.calls[0][0].data).toEqual({ authorUsername: 'tech.mayankagg' });
  });

  it('pages past unavailable rows, respects the limit and leaves an identical handle alone', async () => {
    const { db, findMany, updateMany, fetchPage } = fixture();
    const first = Array.from({ length: 100 }, (_, index) => ({ ...row, id: 'row-' + index }));
    const same: typeof row = { ...row, channelId: null, authorUsername: 'CNN', authorDisplayName: 'CNN' };
    findMany.mockReset().mockResolvedValueOnce(first).mockResolvedValueOnce([same]);
    fetchPage.mockImplementation(async () => fetchPage.mock.calls.length <= 100
      ? new Response(null, { status: 404 })
      : Response.json({ author_url: 'https://www.youtube.com/@CNN' }));
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(await refreshYouTubeAuthors(db, { limit: 101, execute: true })).toMatchObject({ checked: 101, skipped: 101 });
      expect(findMany.mock.calls[1][0]).toMatchObject({ take: 1, where: { id: { gt: 'row-99' } } });
      expect(findMany).toHaveBeenCalledTimes(2);
      expect(updateMany).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });

  it('leaves unavailable videos alone and stops on throttling', async () => {
    const { db, fetchPage, updateMany } = fixture();
    fetchPage.mockResolvedValueOnce(new Response(null, { status: 404 }));
    expect(await refreshYouTubeAuthors(db, { execute: true })).toMatchObject({ skipped: 1 });
    expect(updateMany).not.toHaveBeenCalled();
    fetchPage.mockResolvedValueOnce(new Response(null, { status: 429 }));
    await expect(youtubeHandle('2O_qmHLn5HY')).rejects.toThrow('429');
  });

  it('accepts encoded handles and rejects unrelated links, channel IDs and malformed input', async () => {
    const { fetchPage } = fixture();
    for (const [url, expected] of [
      ['https://www.youtube.com/@%E5%B8%B3%E8%99%9F.test', '帳號.test'],
      ['https://www.youtube.com/channel/' + row.channelId, undefined],
      ['https://evil.example/@guest', undefined],
      ['https://www.youtube.com/@bad%2Fpath', undefined],
      ['https://www.youtube.com/@%ZZ', undefined],
    ]) {
      fetchPage.mockResolvedValueOnce(Response.json({ author_url: url }));
      expect(await youtubeHandle(row.externalPostId)).toBe(expected);
    }
    expect(await youtubeHandle('../invalid')).toBeUndefined();
    expect(fetchPage).toHaveBeenCalledTimes(5);
  });
});
