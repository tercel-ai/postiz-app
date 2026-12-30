import { assertDouyinTitle, assertXiaohongshuPost } from '../send-coordination.utils';
import { describe, expect, it, vi } from 'vitest';
import { assertLocalVideosAvailableIn } from '../local-video-release';
import { SendExecutionService } from '../send-execution.service';

const active = 'ac2ad10a-793a-442a-80ce-076f0a3f0a21';
const uncertain = 'ac2ad10a-793a-442a-80ce-076f0a3f0a22';
const unused = 'ac2ad10a-793a-442a-80ce-076f0a3f0a23';
const auth = { org: 'org', user: 'user', nodeId: 'browser', token: 'node-token' };
const reference = (localAssetId: string) => JSON.stringify([{ storageType: 'local_opfs',
  ownerNodeId: 'browser', localAssetId, fileName: 'video.mp4', fileSize: 10, mimeType: 'video/mp4' }]);

describe('local video release', () => {
  it('retains shared Post references and unresolved frozen uploads, and replays the durable release', async () => {
    const receipt = { findMany: vi.fn().mockResolvedValue([]), createMany: vi.fn().mockResolvedValue({ count: 1 }) };
    const tx = {
      post: { findMany: vi.fn().mockResolvedValue([{ image: reference(active) }, { image: reference(uncertain) }]) },
      extensionNode: { findMany: vi.fn().mockResolvedValue([{ id: 'same-installation-other-user' }]) },
      sendExecution: { findMany: vi.fn().mockResolvedValue([{ payload: [{ image: reference(uncertain) }] }]) },
      sendMutationReceipt: receipt,
    };
    const db = { $transaction: vi.fn((work: Function) => work(tx)) };
    const nodes = { authenticateIn: vi.fn().mockResolvedValue({ id: 'node-row', nodeId: 'browser' }) };
    const sends = { assertControlledIn: vi.fn() };
    const service = new SendExecutionService(db as never, nodes as never, sends as never);
    await expect(service.releaseLocalVideos(auth, [active, uncertain, unused]))
      .resolves.toEqual({
        releasedAssetIds: [unused],
        blockedAssets: [
          { assetId: active, reason: 'POST_IN_USE' },
          { assetId: uncertain, reason: 'SEND_UNRESOLVED' },
        ],
      });
    expect(nodes.authenticateIn).toHaveBeenCalledWith(tx, auth.org, auth.user, auth.nodeId, auth.token);
    expect(sends.assertControlledIn).toHaveBeenCalledWith(tx, auth.org);
    expect(tx.post.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ organizationId: auth.org, deletedAt: null,
        OR: [{ state: { not: 'PUBLISHED' } }, { intervalInDays: { gt: 0 } }] }),
    }));
    expect(tx.sendExecution.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ organizationId: auth.org, extensionNodeId: { in: ['node-row', 'same-installation-other-user'] },
        platform: { in: ['youtube', 'tiktok', 'douyin', 'xiaohongshu', 'x'] },
        OR: expect.arrayContaining([{ segments: { some: { status: { in: ['AUTHORIZED', 'UNKNOWN'] } } } }]) }),
    }));
    expect(receipt.createMany).toHaveBeenCalledWith({ data: [expect.objectContaining({
      organizationId: auth.org, userId: auth.user, operation: 'local-video-release:browser', requestId: unused,
    })] });
    receipt.findMany.mockResolvedValue([{ requestId: unused }]);
    receipt.createMany.mockClear();
    await expect(service.releaseLocalVideos(auth, [unused])).resolves.toEqual({ releasedAssetIds: [unused] });
    expect(receipt.createMany).not.toHaveBeenCalled();
  });

  it('retains a file shared with an unselected published Post even when an older release receipt exists', async () => {
    const receipt = { findMany: vi.fn().mockResolvedValue([{ requestId: active }]), createMany: vi.fn() };
    const tx = {
      post: { findMany: vi.fn().mockResolvedValue([
        { id: 'selected-a', state: 'PUBLISHED', image: reference(active) },
        { id: 'other', state: 'PUBLISHED', image: reference(active) },
        { id: 'selected-b', state: 'PUBLISHED', image: reference(unused) },
        { id: 'selected-c', state: 'QUEUE', image: reference(uncertain) },
      ]) },
      extensionNode: { findMany: vi.fn().mockResolvedValue([]) },
      sendExecution: { findMany: vi.fn().mockResolvedValue([]) },
      sendMutationReceipt: receipt,
    };
    const db = { $transaction: vi.fn((work: Function) => work(tx)) };
    const nodes = { authenticateIn: vi.fn().mockResolvedValue({ id: 'node-row', nodeId: 'browser' }) };
    const service = new SendExecutionService(db as never, nodes as never, { assertControlledIn: vi.fn() } as never);
    await expect(service.releaseLocalVideos(auth, [active, uncertain, unused], new Set(['selected-a', 'selected-b', 'selected-c'])))
      .resolves.toEqual({
        releasedAssetIds: [unused],
        blockedAssets: [{ assetId: active, reason: 'POST_IN_USE' }, { assetId: uncertain, reason: 'POST_IN_USE' }],
      });
    expect(tx.post.findMany.mock.calls[0][0].where).not.toHaveProperty('OR');
    expect(receipt.createMany).toHaveBeenCalledExactlyOnceWith({ data: [expect.objectContaining({ requestId: unused })] });
  });

  it('blocks a stale attachment after retirement, including when another user saved the Post', async () => {
    const findFirst = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 'release' });
    const tx = { sendMutationReceipt: { findFirst } };
    await expect(assertLocalVideosAvailableIn(tx as never, auth.org, [reference(unused)])).resolves.toBeUndefined();
    await expect(assertLocalVideosAvailableIn(tx as never, auth.org, [reference(unused)]))
      .rejects.toThrow('LOCAL_VIDEO_RELEASED');
    expect(findFirst).toHaveBeenCalledWith({
      where: { organizationId: auth.org, OR: [{ operation: 'local-video-release:browser', requestId: unused }] },
      select: { id: true },
    });
  });

  it('does not inspect or release files for an unauthenticated browser', async () => {
    const tx = { post: { findMany: vi.fn() } };
    const db = { $transaction: vi.fn((work: Function) => work(tx)) };
    const nodes = { authenticateIn: vi.fn().mockRejectedValue(new Error('invalid node')) };
    const service = new SendExecutionService(db as never, nodes as never, { assertControlledIn: vi.fn() } as never);
    await expect(service.releaseLocalVideos(auth, [active])).rejects.toThrow('invalid node');
    expect(tx.post.findMany).not.toHaveBeenCalled();
  });
});

it('reads exact YouTube and TikTok Post references for an authenticated browser without releasing the asset', async () => {
  const post = { id: 'published', title: 'Published demo', state: 'PUBLISHED', publishDate: new Date('2026-12-01T10:00:00Z') };
  const draft = { ...post, id: 'draft', state: 'DRAFT' };
  const findMany = vi.fn().mockResolvedValue([
    { ...post, image: reference(active) },
    { ...draft, image: reference(active.toUpperCase()) },
    { ...draft, id: 'foreign-node', image: reference(active).replace('browser', 'another-browser') },
    { ...draft, id: 'different-asset', image: reference(unused) },
    { ...draft, id: 'malformed', image: `invalid ${active}` },
  ]);
  const release = { findFirst: vi.fn().mockResolvedValue({ id: 'receipt' }), createMany: vi.fn() };
  const tx = { post: { findMany }, sendMutationReceipt: release };
  const db = { $transaction: vi.fn((work: Function) => work(tx)) };
  const nodes = { authenticateIn: vi.fn().mockResolvedValue({ id: 'node-row', nodeId: 'browser' }) };
  const service = new SendExecutionService(db as never, nodes as never, { assertControlledIn: vi.fn() } as never);
  await expect(service.localVideoPosts(auth, active.toUpperCase())).resolves.toEqual({ released: true, posts: [post, draft] });
  expect(nodes.authenticateIn).toHaveBeenCalledWith(tx, auth.org, auth.user, auth.nodeId, auth.token);
  expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
    where: expect.objectContaining({ organizationId: auth.org, providerIdentifier: { in: ['youtube', 'tiktok', 'douyin', 'xiaohongshu', 'x'] }, deletedAt: null, parentPostId: null }),
  }));
  expect(release.findFirst).toHaveBeenCalledWith(expect.objectContaining({
    where: { organizationId: auth.org, operation: 'local-video-release:browser', requestId: active },
  }));
  expect(release.createMany).not.toHaveBeenCalled();
  nodes.authenticateIn.mockRejectedValue(new Error('invalid node'));
  findMany.mockClear();
  await expect(service.localVideoPosts(auth, active)).rejects.toThrow('invalid node');
  expect(findMany).not.toHaveBeenCalled();
});

it('allows optional Douyin titles and rejects overlong titles without clipping', () => {
  for (const photo of [true, false]) {
    const limit = photo ? 20 : 30;
    for (const value of [undefined, '', 'a', 'a'.repeat(limit)])
      expect(() => assertDouyinTitle(value, photo)).not.toThrow();
    expect(() => assertDouyinTitle('a'.repeat(limit + 1), photo)).toThrow('DOUYIN_TITLE_INVALID');
  }
});

it('accepts a single local Xiaohongshu video or at most 18 supported photos', () => {
  const photos = (n: number, fileSize = 32 * 1024 ** 2) => JSON.stringify(Array(n).fill({ path: 'a.png', fileSize }));
  expect(() => assertXiaohongshuPost('', reference(active))).not.toThrow();
  expect(() => assertXiaohongshuPost('x'.repeat(20), photos(18))).not.toThrow();
  expect(() => assertXiaohongshuPost('x'.repeat(21), photos(1))).toThrow('XIAOHONGSHU_TITLE_INVALID');
  for (const image of [photos(0), photos(19), photos(1, 32 * 1024 ** 2 + 1), JSON.stringify([{ path: 'a.gif' }])])
    expect(() => assertXiaohongshuPost('', image)).toThrow('XIAOHONGSHU_POST_MEDIA_REQUIRED');
});

it('keeps article intent explicit and rejects mixed or incomplete articles', () => {
  expect(() => assertXiaohongshuPost('Title', '[]', false, true, '文'.repeat(10000))).not.toThrow();
  expect(() => assertXiaohongshuPost('Title', '[]', false, true, '文'.repeat(10001))).toThrow('XIAOHONGSHU_BODY_TOO_LONG');
  expect(() => assertXiaohongshuPost('Title', '[]', false, true, ' ')).toThrow('XIAOHONGSHU_ARTICLE_CONTENT_REQUIRED');
  expect(() => assertXiaohongshuPost('Title', reference(active), false, true, 'body')).toThrow('XIAOHONGSHU_ARTICLE_MEDIA_UNSUPPORTED');
  expect(() => assertXiaohongshuPost('Title', '[]')).toThrow('XIAOHONGSHU_POST_MEDIA_REQUIRED');
});
