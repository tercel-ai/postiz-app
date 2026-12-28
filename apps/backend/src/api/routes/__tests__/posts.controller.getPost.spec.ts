import { describe, it, expect, vi } from 'vitest';
import { PostsController } from '../posts.controller';

function createController() {
  const postsService = {
    getPostsList: vi.fn(),
    getSendingSummary: vi.fn(),
    getPost: vi.fn().mockResolvedValue({ group: 'g1', posts: [] }),
  };
  const controller = new PostsController(
    postsService as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any
  );
  return { controller, postsService };
}

const fakeOrg = { id: 'org-1' } as any;

describe('PostsController.getPost', () => {
  it('passes the projectId query param through to PostsService.getPost', async () => {
    const { controller, postsService } = createController();

    await controller.getPost(fakeOrg, 'post-1', 'proj-1');

    expect(postsService.getPost).toHaveBeenCalledWith('org-1', 'post-1', false, 'proj-1');
  });

  it('passes undefined projectId for a legacy, non-project request', async () => {
    const { controller, postsService } = createController();

    await controller.getPost(fakeOrg, 'post-1');

    expect(postsService.getPost).toHaveBeenCalledWith('org-1', 'post-1', false, undefined);
  });
});

it('passes the Post Now read-only option without changing ordinary detail reads', async () => {
  const { controller, postsService } = createController();
  await controller.getPost(fakeOrg, 'post-1', 'proj-1', undefined, 'true');
  expect(postsService.getPost).toHaveBeenCalledWith('org-1', 'post-1', false, 'proj-1', false);
});

it.each(['SENDING', 'RECONCILING'])('projects only list progress for %s without changing queue or paging', async status => {
  const { controller, postsService } = createController();
  const sending = { status };
  postsService.getPostsList.mockResolvedValue({ total: 3, results: [
    { id: 'root', state: 'QUEUE', sendIntent: { status } },
    { id: 'later', state: 'QUEUE', sendIntent: { status: 'QUEUED' } },
    { id: 'legacy', state: 'QUEUE', sendIntent: null },
  ] });
  expect(await controller.getPostsList(fakeOrg, {} as any, { id: 'actor' } as any)).toEqual({
    total: 3, results: [{ id: 'root', state: 'QUEUE', sending }, { id: 'later', state: 'QUEUE' }, { id: 'legacy', state: 'QUEUE' }],
  });
  expect(postsService.getSendingSummary).not.toHaveBeenCalled();
  const anonymous = await controller.getPostsList(fakeOrg, {} as any);
  expect(anonymous.results[0]).toEqual({ id: 'root', state: 'QUEUE' });
});
