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

/** Called in the same serializable transaction as node authentication and the mode lock. */
export async function releaseUnreferencedLocalVideosIn(
  tx: Prisma.TransactionClient, organizationId: string, userId: string, node: { id: string; nodeId: string },
  assetIds: string[],
) {
  const ids = [...new Set(assetIds.map(id => id.toLowerCase()))];
  const operation = releaseOperation(node.nodeId);
  const receipts = await tx.sendMutationReceipt.findMany({
    where: { organizationId, operation, requestId: { in: ids } }, select: { requestId: true },
  });
  const released = new Set(receipts.map(receipt => receipt.requestId));
  const candidates = ids.filter(id => !released.has(id));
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
        OR: [{ state: { not: 'PUBLISHED' } }, { intervalInDays: { gt: 0 } }],
        AND: [{ OR: candidates.map(id => ({ image: { contains: id, mode: 'insensitive' } })) }],
      },
      select: { image: true },
    }),
    tx.sendExecution.findMany({
      where: {
        organizationId, extensionNodeId: { in: [...new Set(nodeIds)] }, platform: 'youtube', action: 'POST',
        OR: [
          { status: { in: ['RESERVED', 'SENDING', 'RECONCILING'] } },
          { segments: { some: { status: { in: ['AUTHORIZED', 'UNKNOWN'] } } } },
        ],
      },
      select: { payload: true },
    }),
  ]);
  // Search even malformed or historical serialized media conservatively.
  const protectedContent = [
    ...posts.map(post => post.image ?? ''),
    ...executions.map(execution => JSON.stringify(execution.payload)),
  ].map(content => content.toLowerCase());
  const available = candidates.filter(id => !protectedContent.some(content => content.includes(id)));
  if (available.length) {
    await tx.sendMutationReceipt.createMany({
      data: available.map(requestId => ({
        organizationId, userId, operation, requestId, requestHash: requestId, result: { released: true },
      })),
    });
  }
  return { releasedAssetIds: ids.filter(id => released.has(id) || available.includes(id)) };
}
