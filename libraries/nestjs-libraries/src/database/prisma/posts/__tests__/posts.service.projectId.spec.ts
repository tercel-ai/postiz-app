import { describe, it, expect, vi, beforeEach } from 'vitest';
import { PostsService } from '../posts.service';

// ---------------------------------------------------------------------------
// projectId threading: PostsService must pass body.projectId /
// the projectId param straight through to PostsRepository, same as orgId,
// without inventing or dropping it (project-scoped-post-engage-design.md §8).
// ---------------------------------------------------------------------------

function createMocks() {
  return {
    postRepository: {
      createOrUpdatePost: vi.fn().mockResolvedValue({
        posts: [{ id: 'post-1', state: 'QUEUE' }],
      }),
      getPost: vi.fn().mockResolvedValue({
        id: 'post-1',
        group: 'group-1',
        image: '[]',
        settings: '{}',
        integrationId: 'int-1',
        integration: { picture: null },
        childrenPost: [],
      }),
    },
    integrationManager: {},
    integrationService: {},
    mediaService: {},
    shortLinkService: {
      convertTextToShortLinks: vi.fn().mockImplementation((_org, msgs) => msgs),
    },
    openaiService: {},
    temporalService: {},
    refreshIntegrationService: {},
    postOverageService: {
      deductIfOverage: vi.fn().mockResolvedValue(undefined),
    },
  };
}

function createService(mocks: ReturnType<typeof createMocks>) {
  const svc = new PostsService(
    mocks.postRepository as any,
    mocks.integrationManager as any,
    mocks.integrationService as any,
    mocks.mediaService as any,
    mocks.shortLinkService as any,
    mocks.openaiService as any,
    mocks.temporalService as any,
    mocks.refreshIntegrationService as any,
    mocks.postOverageService as any,
    {} as any
  );
  (svc as any).startWorkflow = vi.fn().mockResolvedValue(undefined);
  return svc;
}

function makeBody(overrides?: Partial<{ projectId: string }>) {
  return {
    type: 'schedule',
    date: '2026-04-01T10:00:00',
    shortLink: false,
    tags: [],
    posts: [
      {
        integration: { id: 'int-1' },
        settings: { __type: 'twitter' },
        value: [{ content: 'hello', image: [] }],
      },
    ],
    ...overrides,
  } as any;
}

describe('PostsService projectId threading', () => {
  let mocks: ReturnType<typeof createMocks>;
  let service: PostsService;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks = createMocks();
    service = createService(mocks);
  });

  it.each(['schedule', 'now'])('checks the selected TikTok OAuth credential before %s creates work', async type => {
    vi.spyOn(service, 'isControlled').mockResolvedValue(false);
    Object.assign(mocks.integrationService, {
      getIntegrationById: vi.fn().mockResolvedValue({ providerIdentifier: 'tiktok', token: '' }),
    });
    const body = makeBody();
    body.type = type;
    body.posts[0].settings.__type = 'tiktok';
    await expect(service.createPost('org-1', body, 'user-1')).rejects.toMatchObject({ status: 400 });
    expect(mocks.postRepository.createOrUpdatePost).not.toHaveBeenCalled();
    expect(service.startWorkflow).not.toHaveBeenCalled();
  });

  it('keeps a Controlled TikTok draft on the browser route without requiring API credentials', async () => {
    vi.spyOn(service, 'isControlled').mockResolvedValue(true);
    Object.assign(mocks.postOverageService, { assertDraftQuota: vi.fn() });
    const body = makeBody();
    body.type = 'draft';
    body.posts[0].settings.__type = 'tiktok';
    body.posts[0].publishMethod = 'extension';
    await service.createPost('org-1', body, 'user-1');
    expect(mocks.postRepository.createOrUpdatePost.mock.calls[0][8]).toBe('EXTENSION');
    expect(service.startWorkflow).not.toHaveBeenCalled();
  });

  it('createPost forwards body.projectId to PostsRepository.createOrUpdatePost', async () => {
    await service.createPost('org-1', makeBody({ projectId: 'proj-1' }), 'user-1');

    expect(mocks.postRepository.createOrUpdatePost).toHaveBeenCalledWith(
      'schedule',
      'org-1',
      expect.any(String),
      expect.any(Object),
      [],
      undefined,
      undefined,
      'proj-1',
      undefined,
      undefined,
      'AUTONOMOUS',
      { userId: 'user-1', existingOnly: false, requestId: undefined }
    );
  });

  it('createPost forwards undefined projectId for a legacy, non-project post', async () => {
    await service.createPost('org-1', makeBody(), 'user-1');

    expect(mocks.postRepository.createOrUpdatePost).toHaveBeenCalledWith(
      'schedule',
      'org-1',
      expect.any(String),
      expect.any(Object),
      [],
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      'AUTONOMOUS',
      { userId: 'user-1', existingOnly: false, requestId: undefined }
    );
  });

  it.each([true, false])('returns 404 for a missing scoped post (persistMedia: %s)', async (persistMedia) => {
    mocks.postRepository.getPost.mockResolvedValueOnce(null);

    await expect(service.getPost('org-1', 'missing-post', false, 'proj-1', persistMedia))
      .rejects.toMatchObject({ status: 404, message: 'Post not found' });
    expect(mocks.postRepository.getPost).toHaveBeenCalledTimes(1);
    expect(mocks.postRepository.getPost).toHaveBeenCalledWith('missing-post', true, 'org-1', true, 'proj-1');
  });

  it('getPost forwards projectId down to PostsRepository.getPost', async () => {
    await service.getPost('org-1', 'post-1', false, 'proj-1');

    expect(mocks.postRepository.getPost).toHaveBeenCalledWith(
      'post-1',
      true,
      'org-1',
      true,
      'proj-1'
    );
  });
});
