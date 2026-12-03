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
      post: { findMany: vi.fn().mockResolvedValue([{ image: reference(active) }]) },
      extensionNode: { findMany: vi.fn().mockResolvedValue([{ id: 'same-installation-other-user' }]) },
      sendExecution: { findMany: vi.fn().mockResolvedValue([{ payload: [{ image: reference(uncertain) }] }]) },
      sendMutationReceipt: receipt,
    };
    const db = { $transaction: vi.fn((work: Function) => work(tx)) };
    const nodes = { authenticateIn: vi.fn().mockResolvedValue({ id: 'node-row', nodeId: 'browser' }) };
    const sends = { assertControlledIn: vi.fn() };
    const service = new SendExecutionService(db as never, nodes as never, sends as never);
    await expect(service.releaseLocalVideos(auth, [active, uncertain, unused]))
      .resolves.toEqual({ releasedAssetIds: [unused] });
    expect(nodes.authenticateIn).toHaveBeenCalledWith(tx, auth.org, auth.user, auth.nodeId, auth.token);
    expect(sends.assertControlledIn).toHaveBeenCalledWith(tx, auth.org);
    expect(tx.post.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ organizationId: auth.org, deletedAt: null,
        OR: [{ state: { not: 'PUBLISHED' } }, { intervalInDays: { gt: 0 } }] }),
    }));
    expect(tx.sendExecution.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ organizationId: auth.org, extensionNodeId: { in: ['node-row', 'same-installation-other-user'] },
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
