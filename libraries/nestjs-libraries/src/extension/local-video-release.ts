import { ConflictException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { localOpfsVideo } from './send-coordination.utils';

function releaseOperation(nodeId: string) {
  return `local-video-release:${nodeId}`;
}

export async function assertLocalVideosAvailableIn(
  tx: Prisma.TransactionClient, organizationId: string, images: Array<string | undefined>,
) {
  const keys = images.flatMap(image => {
    const asset = localOpfsVideo(image);
    return asset ? [{ operation: releaseOperation(asset.ownerNodeId), requestId: asset.localAssetId.toLowerCase() }] : [];
  });
  if (keys.length && await tx.sendMutationReceipt.findFirst({
    where: { organizationId, OR: keys }, select: { id: true },
  })) throw new ConflictException('LOCAL_VIDEO_RELEASED');
}

export async function readLocalVideoPostsIn(
  tx: Prisma.TransactionClient, organizationId: string, nodeId: string, localAssetId: string,
) {
  const id = localAssetId.toLowerCase();
  const [receipt, candidates] = await Promise.all([
    tx.sendMutationReceipt.findFirst({
      where: { organizationId, operation: releaseOperation(nodeId), requestId: id },
      select: { id: true },
    }),
    tx.post.findMany({
      where: {
        organizationId, deletedAt: null, parentPostId: null, providerIdentifier: { in: ['youtube', 'tiktok', 'douyin', 'xiaohongshu', 'x'] },
        image: { contains: id, mode: 'insensitive' },
      },
      orderBy: [{ publishDate: 'desc' }, { id: 'desc' }],
      select: { id: true, title: true, state: true, publishDate: true, image: true },
    }),
  ]);
  const posts = candidates.flatMap(({ image, ...post }) => {
    const asset = localOpfsVideo(image);
    return asset?.ownerNodeId === nodeId && asset.localAssetId.toLowerCase() === id ? [post] : [];
  });
  return { released: !!receipt, posts };
}

/** Called in the same serializable transaction as node authentication and the mode lock. */
export async function releaseUnreferencedLocalVideosIn(
  tx: Prisma.TransactionClient, organizationId: string, userId: string, node: { id: string; nodeId: string },
  assetIds: string[],
  selectedPosts?: ReadonlySet<string>,
) {
  const ids = [...new Set(assetIds.map(id => id.toLowerCase()))];
  const operation = releaseOperation(node.nodeId);
  const receipts = await tx.sendMutationReceipt.findMany({
    where: { organizationId, operation, requestId: { in: ids } }, select: { requestId: true },
  });
  const released = new Set(receipts.map(receipt => receipt.requestId));
  const candidates = selectedPosts ? ids : ids.filter(id => !released.has(id));
  if (!candidates.length) return { releasedAssetIds: ids };

  // A public installation ID can have more than one authenticated user row.
  // The release fence is shared across those rows, so frozen references are too.
  const registrations = await tx.extensionNode.findMany({
    where: { organizationId, nodeId: node.nodeId }, select: { id: true },
  });
  const nodeIds = [node.id, ...registrations.map(registration => registration.id)];
  const [posts, executions] = await Promise.all([
    tx.post.findMany({
      where: {
        organizationId, deletedAt: null,
        ...(!selectedPosts ? { OR: [{ state: { not: 'PUBLISHED' as const } }, { intervalInDays: { gt: 0 } }] } : {}),
        AND: [{ OR: candidates.map(id => ({ image: { contains: id, mode: 'insensitive' } })) }],
      },
      select: { id: true, state: true, intervalInDays: true, image: true },
    }),
    tx.sendExecution.findMany({
      where: {
        organizationId, extensionNodeId: { in: [...new Set(nodeIds)] }, platform: { in: ['youtube', 'tiktok', 'douyin', 'xiaohongshu', 'x'] }, action: 'POST',
        OR: [
          { status: { in: ['RESERVED', 'SENDING', 'RECONCILING'] } },
          { segments: { some: { status: { in: ['AUTHORIZED', 'UNKNOWN'] } } } },
        ],
      },
      select: { payload: true },
    }),
  ]);
  // Search even malformed or historical serialized media conservatively.
  const postContent = posts.filter(post => post.state !== 'PUBLISHED' || (post.intervalInDays ?? 0) > 0 ||
    (selectedPosts && !selectedPosts.has(post.id))).map(post => (post.image ?? '').toLowerCase());
  const executionContent = executions.map(execution => JSON.stringify(execution.payload).toLowerCase());
  const available: string[] = [];
  const blockedAssets: Array<{ assetId: string; reason: 'POST_IN_USE' | 'SEND_UNRESOLVED' }> = [];
  for (const assetId of candidates) {
    if (executionContent.some(content => content.includes(assetId))) {
      blockedAssets.push({ assetId, reason: 'SEND_UNRESOLVED' });
    } else if (postContent.some(content => content.includes(assetId))) {
      blockedAssets.push({ assetId, reason: 'POST_IN_USE' });
    } else {
      available.push(assetId);
    }
  }
  const newlyReleased = available.filter(id => !released.has(id));
  if (newlyReleased.length) {
    await tx.sendMutationReceipt.createMany({
      data: newlyReleased.map(requestId => ({
        organizationId, userId, operation, requestId, requestHash: requestId, result: { released: true },
      })),
    });
  }
  return {
    releasedAssetIds: ids.filter(id => available.includes(id) || (!selectedPosts && released.has(id))),
    ...(blockedAssets.length ? { blockedAssets } : {}),
  };
}
