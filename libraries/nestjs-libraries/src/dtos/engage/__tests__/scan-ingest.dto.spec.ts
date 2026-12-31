import 'reflect-metadata';
import { describe, it, expect } from 'vitest';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import {
  EngageScanIngestDto,
  EngageScanResumeDto,
  EngageScanSyncDto,
  INGEST_MAX_MEDIA_URLS,
  ScanUnitSelectorDto,
  scanIngestPostToRawPost,
} from '../scan-ingest.dto';

async function errorsFor(payload: unknown): Promise<string[]> {
  const dto = plainToInstance(EngageScanIngestDto, payload);
  const errors = await validate(dto as object, { whitelist: false });
  // flatten nested (posts[]) constraint keys for easy assertions
  const collect = (es: any[]): string[] =>
    es.flatMap((e) => [
      ...Object.keys(e.constraints ?? {}),
      ...collect(e.children ?? []),
    ]);
  return collect(errors);
}

const validPost = {
  platform: 'reddit',
  externalPostId: 't3_abc',
  externalPostUrl: 'https://reddit.com/r/x/comments/abc',
  authorUsername: 'someone',
  postContent: 'hello world',
  postPublishedAt: '2026-06-17T10:00:00.000Z',
  metricScore: -3, // Reddit score may be negative — allowed
  metricComments: 5,
};

it('accepts original Xiaohongshu note URLs and exact legacy locators', () => {
  const externalPostId = '0123456789abcdef01234567';
  const externalPostUrl = 'https://www.xiaohongshu.com/search_result_ai?keyword=AI&source=web_explore_feed#' + externalPostId;
  const post = { ...validPost, platform: 'xiaohongshu', externalPostId, externalPostUrl };
  expect(scanIngestPostToRawPost(post)).toMatchObject({ externalPostId, externalPostUrl });
  const detail = 'https://www.xiaohongshu.com/explore/' + externalPostId + '?xsec_token=fixture%3D&xsec_source=pc_search';
  const rawData = { xhsKeyword: 'private query', mediaUrls: ['https://example.org/image'] };
  const saved = scanIngestPostToRawPost({ ...post, externalPostUrl: detail, rawData });
  expect(saved).toMatchObject({ externalPostId, externalPostUrl: detail });
  expect(saved.rawData).toEqual({ mediaUrls: rawData.mediaUrls });
  for (const invalid of [
    { ...post, externalPostId: '0'.repeat(24) },
    { ...post, externalPostUrl: externalPostUrl.replace('#', '&extra=1#') },
  ]) {
    expect(() => scanIngestPostToRawPost(invalid)).toThrow('XIAOHONGSHU_NOTE_TARGET_INVALID');
  }
});

describe('EngageScanResumeDto', () => {
  it('accepts a lease token issued by the claim path', async () => {
    const dto = plainToInstance(EngageScanResumeDto, { taskId: 'a'.repeat(48) });
    expect(await validate(dto)).toEqual([]);
  });

  it.each([undefined, null, 123, 'cursor-id', 'a'.repeat(49)])(
    'rejects a malformed task token (%s)',
    async (taskId) => {
      const dto = plainToInstance(EngageScanResumeDto, { taskId });
      expect(await validate(dto)).toEqual([
        expect.objectContaining({ property: 'taskId' }),
      ]);
    }
  );
});

describe('EngageScanIngestDto', () => {
  it('accepts a minimal valid payload', async () => {
    expect(
      await errorsFor({ taskId: 'cur1', posts: [validPost] })
    ).toEqual([]);
  });

  it('requires taskId and the post identity/content fields', async () => {
    const errs = await errorsFor({ posts: [{ platform: 'x' }] });
    expect(errs).toContain('isString'); // missing taskId + required post fields
    expect(errs.length).toBeGreaterThan(0);
  });

  it('accepts an optional title and carries it into the RawPost', async () => {
    expect(
      await errorsFor({
        taskId: 'cur1',
        posts: [{ ...validPost, title: 'GPT-5 is out' }],
      })
    ).toEqual([]);
    expect(
      scanIngestPostToRawPost({ ...validPost, title: 'GPT-5 is out' } as any).title
    ).toBe('GPT-5 is out');
  });

  it('still accepts a post with no title — older extension builds send none', async () => {
    expect(await errorsFor({ taskId: 'cur1', posts: [validPost] })).toEqual([]);
    expect(scanIngestPostToRawPost(validPost as any).title).toBeUndefined();
  });

  it('rejects a non-ISO publish date', async () => {
    const errs = await errorsFor({
      taskId: 'c',
      posts: [{ ...validPost, postPublishedAt: 'yesterday' }],
    });
    expect(errs).toContain('isDateString');
  });

  it('rejects negative non-score metrics (Min 0)', async () => {
    const errs = await errorsFor({
      taskId: 'c',
      posts: [{ ...validPost, metricLikes: -1 }],
    });
    expect(errs).toContain('min');
  });

  it('accepts rawData.mediaUrls and carries it into the RawPost', async () => {
    // X's body only ever carried a t.co placeholder for an attachment, which
    // postContent strips; the real URLs are archived on rawData instead.
    const post = {
      ...validPost,
      platform: 'x',
      rawData: { mediaUrls: ['https://pbs.twimg.com/media/A.jpg'] },
    };
    expect(await errorsFor({ taskId: 'c', posts: [post] })).toEqual([]);
    expect(scanIngestPostToRawPost(post as any).rawData).toEqual({
      mediaUrls: ['https://pbs.twimg.com/media/A.jpg'],
    });
  });

  it("accepts a Medium article's worth of images, not just a tweet's 4", async () => {
    // The ceiling was X's platform limit of 4 until the extension started
    // archiving Medium article images, where a dozen is ordinary. Because
    // `posts` is @ValidateNested({ each: true }), an over-long list does not
    // merely lose the extra URLs — it fails the WHOLE ingest body.
    const mediaUrls = Array.from(
      { length: 12 },
      (_, i) => `https://miro.medium.com/v2/resize:fit:1400/0*img${i}`
    );
    const post = { ...validPost, rawData: { mediaUrls } };

    expect(await errorsFor({ taskId: 'c', posts: [post] })).toEqual([]);
    expect(scanIngestPostToRawPost(post as any).rawData).toEqual({ mediaUrls });
  });

  it('CLAMPS a media list past the ceiling instead of rejecting it', async () => {
    // The bound is a clamp, not a validator. mediaUrls is an optional archive:
    // nothing the ingest exists to do depends on it, so its length must not be
    // able to refuse the request.
    const post = {
      ...validPost,
      rawData: {
        mediaUrls: Array.from(
          { length: INGEST_MAX_MEDIA_URLS + 10 },
          (_, i) => `https://x/${i}.jpg`
        ),
      },
    };

    expect(await errorsFor({ taskId: 'c', posts: [post] })).toEqual([]);
    expect(
      (scanIngestPostToRawPost(post as any).rawData as any).mediaUrls
    ).toHaveLength(INGEST_MAX_MEDIA_URLS);
  });

  it('never lets one post\'s media list fail the whole batch', async () => {
    // The defect the clamp exists to prevent: `posts` is
    // @ValidateNested({ each: true }), so a per-item rejection used to take
    // every other post in the body — and the cursor — down with it.
    const errs = await errorsFor({
      taskId: 'c',
      posts: [
        validPost,
        {
          ...validPost,
          externalPostId: 'other',
          rawData: {
            mediaUrls: Array.from(
              { length: INGEST_MAX_MEDIA_URLS * 50 },
              (_, i) => `https://x/${i}.jpg`
            ),
          },
        },
      ],
    });
    expect(errs).toEqual([]);
  });

  it('keeps the clamp at or above what the extension sends', () => {
    // The extension self-caps at MEDIUM_MAX_IMAGES (20, scan.medium.ts). If
    // this ever drops below that, Medium articles start losing images here
    // silently — the failure a clamp trades for the batch-killing 400.
    expect(INGEST_MAX_MEDIA_URLS).toBeGreaterThanOrEqual(20);
  });

  it('rejects non-string mediaUrls', async () => {
    const errs = await errorsFor({
      taskId: 'c',
      posts: [{ ...validPost, rawData: { mediaUrls: [42] } }],
    });
    expect(errs).toContain('isString');
  });

  it('DROPS unknown rawData keys — the pipe does not whitelist, so the mapper must', async () => {
    // Without this, any caller could write arbitrary JSON into the rawData column.
    const post = {
      ...validPost,
      rawData: { mediaUrls: ['https://pbs.twimg.com/media/A.jpg'], injected: { junk: 'x' } },
    };
    expect(scanIngestPostToRawPost(post as any).rawData).toEqual({
      mediaUrls: ['https://pbs.twimg.com/media/A.jpg'],
    });
  });

  it('accepts rawData.postContentType and carries it into the RawPost', async () => {
    // X mixes Article (long-form) posts into the same search results as plain
    // tweets; the extension marks the ones it detects so downstream code does
    // not mistake an article preview for a full tweet body.
    const post = {
      ...validPost,
      platform: 'x',
      rawData: { postContentType: 'article' },
    };
    expect(await errorsFor({ taskId: 'c', posts: [post] })).toEqual([]);
    expect(scanIngestPostToRawPost(post as any).rawData).toEqual({
      postContentType: 'article',
    });
  });

  it('rejects a postContentType other than "article"', async () => {
    const errs = await errorsFor({
      taskId: 'c',
      posts: [{ ...validPost, rawData: { postContentType: 'video' } }],
    });
    expect(errs).toContain('isIn');
  });

  it('combines mediaUrls and postContentType in the same rawData', async () => {
    const post = {
      ...validPost,
      platform: 'x',
      rawData: {
        mediaUrls: ['https://pbs.twimg.com/media/A.jpg'],
        postContentType: 'article',
      },
    };
    expect(await errorsFor({ taskId: 'c', posts: [post] })).toEqual([]);
    expect(scanIngestPostToRawPost(post as any).rawData).toEqual({
      mediaUrls: ['https://pbs.twimg.com/media/A.jpg'],
      postContentType: 'article',
    });
  });

  it('leaves rawData undefined when there is nothing to archive', async () => {
    expect(scanIngestPostToRawPost(validPost as any).rawData).toBeUndefined();
    expect(
      scanIngestPostToRawPost({ ...validPost, rawData: { mediaUrls: [] } } as any).rawData
    ).toBeUndefined();
    expect(
      scanIngestPostToRawPost({ ...validPost, rawData: { mediaUrls: ['  '] } } as any).rawData
    ).toBeUndefined();
  });

  it('validates the optional nextCursor', async () => {
    expect(
      await errorsFor({
        taskId: 'c',
        posts: [validPost],
        nextCursor: { lastSeenExternalId: 't3_abc', lastSeenAt: '2026-06-17T10:00:00.000Z' },
        exhausted: true,
      })
    ).toEqual([]);
  });
});

describe('ScanUnitSelectorDto', () => {
  const selectorErrorsFor = async (payload: unknown): Promise<string[]> => {
    const dto = plainToInstance(ScanUnitSelectorDto, payload);
    const errors = await validate(dto as object, { whitelist: false });
    return errors.flatMap((e) => Object.keys(e.constraints ?? {}));
  };

  it('accepts every platform the scan system serves', async () => {
    for (const platform of ['x', 'reddit', 'linkedin', 'devto', 'hackernews', 'medium', 'quora', 'toutiao']) {
      expect(
        await selectorErrorsFor({ platform, scanType: 'keyword', scanKey: 'ai search' })
      ).toEqual([]);
    }
  });

  it('accepts a batch of selected Toutiao keywords for a claim of up to five tasks', async () => {
    const dto = plainToInstance(EngageScanSyncDto, {
      want: 5,
      force: true,
      selectedUnits: ['ai agents', 'mcp', 'open source ai', 'a2a', 'ai governance', 'ai security']
        .map(scanKey => ({ platform: 'toutiao', scanType: 'keyword', scanKey })),
    });
    expect(await validate(dto)).toEqual([]);
  });

  it('rejects an unknown platform', async () => {
    const errs = await selectorErrorsFor({ platform: 'facebook', scanType: 'keyword', scanKey: 'x' });
    expect(errs).toContain('isIn');
  });

  it('rejects an invalid scanType', async () => {
    const errs = await selectorErrorsFor({ platform: 'quora', scanType: 'author', scanKey: 'x' });
    expect(errs).toContain('isIn');
  });

  it('requires scanKey', async () => {
    const errs = await selectorErrorsFor({ platform: 'quora', scanType: 'keyword' });
    expect(errs).toContain('isString');
  });
});
