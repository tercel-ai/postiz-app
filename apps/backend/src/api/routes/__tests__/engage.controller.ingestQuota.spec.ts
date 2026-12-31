import { describe, it, expect, vi } from 'vitest';
import { HttpException, HttpStatus } from '@nestjs/common';
import { EngageController } from '../engage.controller';

const ORG = { id: 'org1' } as any;

function build(quotaThrows = false) {
  const scanTasksService = {
    sync: vi.fn(async () => ({ accepted: 0, nextTasks: [] })),
    resumeTask: vi.fn(async () => 0),
    ingestCollectedPosts: vi.fn(async () => ({ accepted: 0 })),
    ingestManualPost: vi.fn(async () => 'opp_manual_1'),
  };
  const ingestQuota = {
    assertWithinQuota: vi.fn(async () => {
      if (quotaThrows) {
        throw new HttpException(
          { code: 'engage_ingest_quota_exceeded' },
          HttpStatus.TOO_MANY_REQUESTS
        );
      }
    }),
  };
  const engage = { listXhsNotes: vi.fn(), repairXhsNotes: vi.fn() };
  const controller = new EngageController(
    engage as any,
    {} as any,
    scanTasksService as any,
    {} as any,
    {} as any,
    ingestQuota as any,
    {} as any,
  );
  return { controller, scanTasksService, ingestQuota, engage };
}

const post = (id: string) => ({
  platform: 'reddit',
  externalPostId: id,
  externalPostUrl: `https://reddit.com/${id}`,
  authorUsername: 'someone',
  postContent: 'body',
  postPublishedAt: new Date().toISOString(),
});

describe('EngageController ingest quota gate', () => {
  it('charges scan-tasks ingest for the submitted post count', async () => {
    const { controller, ingestQuota } = build();
    await controller.scanTasksIngest(ORG, {
      completed: { taskId: 't1', posts: [post('a'), post('b')] },
    } as any);
    expect(ingestQuota.assertWithinQuota).toHaveBeenCalledWith('org1', 2);
  });

  it('charges nothing for a bootstrap claim that carries no completed unit', async () => {
    const { controller, ingestQuota, scanTasksService } = build();
    await controller.scanTasksIngest(ORG, { want: 2 } as any);
    expect(ingestQuota.assertWithinQuota).toHaveBeenCalledWith('org1', 0);
    expect(scanTasksService.sync).toHaveBeenCalled();
  });

  it('passes the YouTube keyword capability only when explicitly advertised', async () => {
    const { controller, scanTasksService } = build();
    await controller.scanTasksIngest(ORG, { want: 1 });
    await controller.scanTasksIngest(ORG, { want: 1 }, 'true');
    expect(scanTasksService.sync).toHaveBeenNthCalledWith(1, 'org1', expect.objectContaining({ youtubeSearch: false }));
    expect(scanTasksService.sync).toHaveBeenNthCalledWith(2, 'org1', expect.objectContaining({ youtubeSearch: true }));
  });

  it('scopes lease resume to the authenticated organization without charging for ingestion', async () => {
    const { controller, scanTasksService, ingestQuota } = build();
    const taskId = 'a'.repeat(48);
    scanTasksService.resumeTask.mockResolvedValueOnce(123_456);
    await expect(controller.scanTasksResume(ORG, { taskId })).resolves.toEqual({ validForMs: 123_456 });
    await expect(controller.scanTasksResume(ORG, { taskId })).resolves.toEqual({ validForMs: 0 });
    expect(scanTasksService.resumeTask).toHaveBeenCalledWith('org1', taskId);
    expect(ingestQuota.assertWithinQuota).not.toHaveBeenCalled();
    expect(scanTasksService.sync).not.toHaveBeenCalled();
  });

  it('does not reach the service when the quota rejects', async () => {
    const { controller, scanTasksService } = build(true);
    await expect(
      controller.scanTasksIngest(ORG, {
        completed: { taskId: 't1', posts: [post('a')] },
      } as any)
    ).rejects.toThrow(HttpException);
    // The whole point of checking first: an over-quota batch costs no parsing,
    // no scoring, no LLM call and no fan-out write.
    expect(scanTasksService.sync).not.toHaveBeenCalled();
  });

  it('charges scan-posts ingest too, and blocks it on rejection', async () => {
    const ok = build();
    await ok.controller.ingestScanPosts(ORG, {
      posts: [post('a'), post('b'), post('c')],
    } as any);
    expect(ok.ingestQuota.assertWithinQuota).toHaveBeenCalledWith('org1', 3);

    const blocked = build(true);
    await expect(
      blocked.controller.ingestScanPosts(ORG, { posts: [post('a')] } as any)
    ).rejects.toThrow(HttpException);
    expect(blocked.scanTasksService.ingestCollectedPosts).not.toHaveBeenCalled();
  });

  it('charges manual import for exactly one post, and blocks it on rejection', async () => {
    const ok = build();
    const result = await ok.controller.manualImportOpportunity(ORG, {
      ...post('manual-a'),
      projectId: 'proj-1',
    } as any);
    expect(ok.ingestQuota.assertWithinQuota).toHaveBeenCalledWith('org1', 1);
    expect(ok.scanTasksService.ingestManualPost).toHaveBeenCalledWith(
      'org1',
      'proj-1',
      expect.objectContaining({ externalPostId: 'manual-a' })
    );
    expect(result).toEqual({ opportunityId: 'opp_manual_1' });

    const blocked = build(true);
    await expect(
      blocked.controller.manualImportOpportunity(ORG, post('manual-b') as any)
    ).rejects.toThrow(HttpException);
    expect(blocked.scanTasksService.ingestManualPost).not.toHaveBeenCalled();
  });

  it('manual import resolves a missing projectId to null, not undefined', async () => {
    const { controller, scanTasksService } = build();
    await controller.manualImportOpportunity(ORG, post('manual-c') as any);
    expect(scanTasksService.ingestManualPost).toHaveBeenCalledWith(
      'org1',
      null,
      expect.anything()
    );
  });
});


describe('Reddit capability observation scope', () => {
  it.each(['organization', 'user'])('rejects a changed %s before writing', mismatch => {
    const controller = Object.create(EngageController.prototype) as any;
    controller._engageService = { reportRedditChannelCapability: vi.fn() };
    const body = { subreddit: 'test', expectedOrganizationId: mismatch === 'organization' ? 'other' : 'org1',
      expectedUserId: mismatch === 'user' ? 'other' : 'user1' };
    expect(() => controller.reportRedditChannelCapability(ORG, body, { id: 'user1' })).toThrow('REDDIT_CAPABILITY_OWNER_CHANGED');
    expect(controller._engageService.reportRedditChannelCapability).not.toHaveBeenCalled();
  });
  it('accepts a matching scope and legacy unscoped observations', () => {
    const controller = Object.create(EngageController.prototype) as any;
    controller._engageService = { reportRedditChannelCapability: vi.fn() };
    controller.reportRedditChannelCapability(ORG, { subreddit: 'test', expectedOrganizationId: 'org1', expectedUserId: 'user1' }, { id: 'user1' });
    controller.reportRedditChannelCapability(ORG, { subreddit: 'test' }, { id: 'user1' });
    expect(controller._engageService.reportRedditChannelCapability).toHaveBeenCalledTimes(2);
  });
});

it('uses the authenticated collection organization for note repair without creating new scan work', () => {
  const { controller, engage, ingestQuota, scanTasksService } = build();
  const note = '6b2f7f26000000001203d55c';
  const query = { organizationId: 'other', page: 1, pageSize: 25, onlyBrokenUrls: false };
  const body = { organizationId: 'other', items: [{ id: 'row', previousUrl: 'old',
    externalPostUrl: 'https://www.xiaohongshu.com/explore/' + note + '?xsec_token=fixture' }] };
  controller.listXhsNotes(ORG, query);
  controller.listXhsNotes(ORG, { ...query, noteId: note });
  controller.repairXhsNotes(ORG, body);
  expect(engage.listXhsNotes).toHaveBeenCalledWith(ORG.id, query);
  expect(engage.listXhsNotes).toHaveBeenLastCalledWith(ORG.id, { ...query, noteId: note });
  expect(engage.repairXhsNotes).toHaveBeenCalledWith(ORG.id, body.items);
  expect(ingestQuota.assertWithinQuota).not.toHaveBeenCalled();
  expect(scanTasksService.sync).not.toHaveBeenCalled();
});
