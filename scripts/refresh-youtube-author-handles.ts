/** Preview or repair legacy YouTube author names without re-ingesting opportunities. */
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { PrismaClient, type Prisma } from '@prisma/client';
import { recoveryDatabase } from './lib/recovery-database';

const VIDEO_ID = /^[\w-]{11}$/;
const ORIGIN = 'https://www.youtube.com';

export async function youtubeHandle(video: string): Promise<string | undefined> {
  if (!VIDEO_ID.test(video)) return;
  const endpoint = new URL('/oembed', ORIGIN);
  endpoint.searchParams.set('url', ORIGIN + '/watch?v=' + video);
  endpoint.searchParams.set('format', 'json');
  const response = await fetch(endpoint, { redirect: 'error', signal: AbortSignal.timeout(10_000) });
  if ([401, 403, 404, 410].includes(response.status)) return;
  if (!response.ok) throw new Error('YouTube HTTP ' + response.status);
  const data = await response.json();
  if (typeof data?.author_url !== 'string') return;
  try {
    const link = new URL(data.author_url);
    if (link.origin !== ORIGIN || link.username || link.password) return;
    return /^\/@([\p{L}\p{M}\p{N}_.·-]{1,30})\/?$/u.exec(decodeURIComponent(link.pathname))?.[1];
  } catch {
    return;
  }
}

export async function refreshYouTubeAuthors(
  db: Pick<PrismaClient, 'engageOpportunity'>,
  options: { video?: string; execute?: boolean; limit?: number }
) {
  const posts = db.engageOpportunity;
  const scope: Prisma.EngageOpportunityWhereInput = {
    platform: 'youtube', deletedAt: null,
    postPublishedAt: { lt: new Date(Date.now() - 7 * 86_400_000) },
  };
  const totals = { checked: 0, planned: 0, updated: 0, skipped: 0, conflicts: 0 };
  const limit = options.limit ?? Infinity;
  let after: string | undefined;
  while (totals.checked < limit) {
    const take = Math.min(100, limit - totals.checked);
    const rows = await posts.findMany({
      where: {
        ...scope,
        ...(after ? { id: { gt: after } } : {}),
        ...(options.video ? { externalPostId: options.video } : {}),
        // The old scanner stored the channel ID or, if absent, the exact byline.
        OR: [
          { authorUsername: { equals: posts.fields.channelId } },
          { channelId: null, authorUsername: { equals: posts.fields.authorDisplayName } },
        ],
      },
      select: { id: true, externalPostId: true, channelId: true, authorUsername: true, authorDisplayName: true },
      orderBy: { id: 'asc' }, take,
    });
    for (const row of rows) {
      if (totals.checked) await delay(1000);
      totals.checked++;
      const handle = await youtubeHandle(row.externalPostId);
      if (!handle || row.authorUsername === handle) {
        totals.skipped++;
        console.log(JSON.stringify({ video: row.externalPostId, status: handle ? 'unchanged' : 'unavailable' }));
        continue;
      }
      totals.planned++;
      console.log(JSON.stringify({ video: row.externalPostId, from: row.authorUsername, to: handle }));
      if (!options.execute) continue;
      // Compare the selected identity again after the network round trip.
      const result = await posts.updateMany({
        where: { ...scope, ...row },
        data: { authorUsername: handle },
      });
      totals.updated += result.count;
      if (!result.count) totals.conflicts++;
    }
    if (rows.length < take) break;
    after = rows[rows.length - 1].id;
  }
  return totals;
}

async function main() {
  const { values } = parseArgs({ options: {
    scan: { type: 'boolean' }, video: { type: 'string' }, limit: { type: 'string' },
    'database-verified': { type: 'boolean' }, execute: { type: 'boolean' }, help: { type: 'boolean' },
  } });
  const singleVideo = values.video !== undefined;
  const limit = values.limit === undefined ? undefined : Number(values.limit);
  if (values.help || !values['database-verified'] || Boolean(values.scan) === singleVideo
      || (singleVideo && !VIDEO_ID.test(values.video))
      || (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1))) {
    console.log('Usage: pnpm exec ts-node --project scripts/tsconfig.json scripts/refresh-youtube-author-handles.ts ' +
      '--database-verified (--video <video-id> | --scan) [--limit <count>] [--execute]');
    console.log('Verify the target database first. Preview is the default. --scan covers all organizations.');
    process.exitCode = values.help ? 0 : 1;
    return;
  }
  const connection = recoveryDatabase(values['database-verified']);
  const db = new PrismaClient({ datasources: { db: { url: connection.url } } });
  try {
    console.log(JSON.stringify({ database: connection.target.database, mode: values.execute ? 'execute' : 'preview' }));
    const totals = await refreshYouTubeAuthors(db, {
      video: values.video, execute: values.execute, limit,
    });
    console.log(JSON.stringify(totals));
  } finally {
    await db.$disconnect();
  }
}

if (require.main === module) {
  main().catch(error => {
    // Database errors can contain credentials.
    console.error(error instanceof Error && /^YouTube HTTP \d{3}$/.test(error.message)
      ? error.message : 'Refresh stopped. Check arguments, database access and YouTube connectivity.');
    process.exitCode = 1;
  });
}
