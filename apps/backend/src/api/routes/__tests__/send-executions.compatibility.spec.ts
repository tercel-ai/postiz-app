import 'reflect-metadata';
import { validateSync } from 'class-validator';
import { StartSendDto } from '@gitroom/nestjs-libraries/extension/send-execution.dto';
import { SendExecutionsController } from '../send-executions.controller';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PostsController } from '../posts.controller';
import { EngageController } from '../engage.controller';
import { ExtensionExecutionReadyGuard } from '@gitroom/nestjs-libraries/extension/extension-execution.guard';
import { SendExecutionService } from '@gitroom/nestjs-libraries/extension/send-execution.service';
import { setupSend, sendNow } from '@gitroom/nestjs-libraries/extension/__tests__/support/send-fixture';
const org = { id: 'org' } as any;
const user = { id: 'user' } as any;
const headers = {
  'x-extension-node-id': 'node',
  'x-extension-node-token': 'node-token',
  'x-extension-protocol-version': 'ACCOUNT_BOUND_V1',
};
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });
describe('compatible due endpoint routing', () => {
  it('forwards the exact YouTube draft retry capability through controlled post polling', async () => {
    const claim = vi.fn().mockResolvedValue({ items: [] });
    const controller = Object.create(PostsController.prototype) as PostsController;
    Object.assign(controller, { _sendExecutions: { claim },
      _platformPacing: { getPlatformPacing: vi.fn().mockResolvedValue({}) } });
    await controller.getDuePublish(org, { requestId: 'request', authorizationMode: 'NATIVE_FLOW_V1', youtubeDraftRetry: true }, user, headers);
    expect(claim).toHaveBeenCalledWith(
      { org: 'org', user: 'user', nodeId: 'node', token: 'node-token' },
      { requestId: 'request', action: 'POST', authorizationMode: 'NATIVE_FLOW_V1', youtubeDraftRetry: true }
    );
  });

  it('skips due TikTok photos for an older extension and claims them after photo support is advertised', async () => {
    vi.stubEnv('ACCOUNT_BOUND_SENDING_ENABLED', 'true');
    vi.stubEnv('SEND_EXECUTION_CREDENTIAL_KEY', 'photo-poll-fixture-key-at-least-32-characters');
    vi.useFakeTimers();
    vi.setSystemTime(sendNow);
    const { create, db, service } = setupSend();
    await create('root', 'EXTENSION');
    const actor = { id: '1234567890123456789', idNamespace: 'tiktok.user_id', handle: 'alice' };
    const photos = ['https://example.com/cover.jpg', 'https://example.com/second.webp'];
    Object.assign(db.rows('post')[0], {
      providerIdentifier: 'tiktok', image: JSON.stringify(photos.map(path => ({ path }))),
      settings: JSON.stringify({ privacy_level: 'SELF_ONLY' }),
    });
    Object.assign(db.rows('sendIntent')[0], { platform: 'tiktok', target: actor });
    Object.assign(db.rows('integration')[0], {
      providerIdentifier: 'tiktok', internalId: actor.id, identityNamespace: actor.idNamespace,
    });
    const node = {
      id: 'node', nodeId: 'node', organizationId: org.id, credentialVersion: 1,
      capabilities: { tiktok: { post: true, strictAccountVerification: true } },
    };
    db.seed('extensionNode', node);
    db.seed('extensionNodeSession', {
      extensionNodeId: node.id, organizationId: org.id, platform: 'tiktok', integrationId: 'account',
      verificationStatus: 'VERIFIED', sessionRevision: 1,
      accountIdentity: { id: actor.id, namespace: actor.idNamespace },
    });
    const executions = new SendExecutionService(db as any, { authenticateIn: vi.fn().mockResolvedValue(node) } as any, service);
    const controller = Object.create(PostsController.prototype) as PostsController;
    Object.assign(controller, {
      _sendExecutions: executions,
      _platformPacing: { getPlatformPacing: vi.fn().mockResolvedValue({}) },
    });
    const native = { authorizationMode: 'NATIVE_FLOW_V1' as const };
    const capable = { ...native, requestId: 'photo-capable-poll', tiktokPhotoPost: true as const };

    await expect(controller.getDuePublish(org, { ...native, requestId: 'legacy-poll' }, user, headers))
      .resolves.toMatchObject({ due: [], reason: 'TIKTOK_PHOTO_EXTENSION_REQUIRED' });
    expect(db.rows('sendExecution')).toHaveLength(0);
    expect(db.rows('post')[0].state).toBe('QUEUE');

    const claimed = await controller.getDuePublish(org, capable, user, headers);
    expect(claimed).toMatchObject({
      due: [{ platform: 'tiktok', segments: [{ mediaUrls: photos }] }],
    });
    await expect(controller.getDuePublish(org, capable, user, headers)).resolves.toEqual(claimed);
    expect(db.rows('sendExecution')).toHaveLength(1);
  });

  it('keeps old post due responses on the existing legacy service', async () => {
    const controller = Object.create(
      PostsController.prototype
    ) as PostsController;
    const posts = {
      getDuePublishPosts: vi.fn().mockResolvedValue({ due: ['legacy'] }),
    };
    Object.assign(controller, {
      _postsService: posts,
      _platformPacing: { getPlatformPacing: vi.fn().mockResolvedValue({}) },
    });
    expect(await controller.getDuePublish(org, { limit: 2 })).toEqual({
      due: ['legacy'],
      pacing: {},
    });
    expect(posts.getDuePublishPosts).toHaveBeenCalledWith('org', 2);
  });
  it.each(['POST', 'REPLY'] as const)(
    'routes authenticated V1 %s polling through the shared claim service',
    async (action) => {
      const claim = vi.fn().mockResolvedValue({ items: ['controlled'] });
      const legacy = vi.fn();
      const controller: any = Object.create(
        action === 'POST'
          ? PostsController.prototype
          : EngageController.prototype
      );
      Object.assign(controller, {
        _sendExecutions: { claim },
        _postsService: { getDuePublishPosts: legacy },
        _engageAutoReplyService: { getDueReplies: legacy },
        _platformPacing: { getPlatformPacing: vi.fn().mockResolvedValue({}) },
      });
      const result =
        action === 'POST'
          ? await controller.getDuePublish(
              org,
              { requestId: 'request' },
              user,
              headers
            )
          : await controller.getDueReplies(
              org,
              { requestId: 'request' },
              user,
              headers
            );
      expect(result).toMatchObject({
        due: ['controlled'],
        executionProtocol: 'ACCOUNT_BOUND_V1',
      });
      expect(claim).toHaveBeenCalledWith(
        { org: 'org', user: 'user', nodeId: 'node', token: 'node-token' },
        { requestId: 'request', action }
      );
      expect(legacy).not.toHaveBeenCalled();
    }
  );
  it('only admits complete V1 headers into the new branch when coordinated sending is enabled', () => {
    vi.stubEnv('ACCOUNT_BOUND_SENDING_ENABLED', 'true');
    const guard = new ExtensionExecutionReadyGuard();
    const context = (h: any) =>
      ({ switchToHttp: () => ({ getRequest: () => ({ headers: h }) }) } as any);
    expect(guard.canActivate(context(headers))).toBe(true);
    expect(() =>
      guard.canActivate(context({ 'x-extension-node-id': 'node' }))
    ).toThrow('ACCOUNT_BOUND_SEND_NOT_ENABLED');
    vi.stubEnv('ACCOUNT_BOUND_SENDING_ENABLED', 'false');
    expect(() => guard.canActivate(context(headers))).toThrow(
      'ACCOUNT_BOUND_SEND_NOT_ENABLED'
    );
  });
});

it('forwards an optional native authorization request on the existing segment start route', async () => {
 const start=vi.fn().mockResolvedValue({granted:true});
 const controller=new SendExecutionsController({start} as any);
 const body={authorizationMode:'NATIVE_FLOW_V1' as const};
 await controller.start(org,user,{...headers,'x-send-lease-token':'lease'},'execution',0,body);
 expect(start).toHaveBeenCalledWith({org:'org',user:'user',nodeId:'node',token:'node-token'},'execution',0,'lease',body);
});

it('validates native start opt-in while keeping an empty old-client request valid', () => {
 expect(validateSync(Object.assign(new StartSendDto(),{}))).toEqual([]);
 expect(validateSync(Object.assign(new StartSendDto(),{authorizationMode:'NATIVE_FLOW_V1'}))).toEqual([]);
 for(const authorizationMode of ['unknown',true,1]) expect(validateSync(Object.assign(new StartSendDto(),{authorizationMode}))).not.toEqual([]);
});


it.each(['POST', 'REPLY'] as const)('preserves the controlled %s empty-claim disposition without exposing credentials', async action => {
  const controller: any = Object.create(action === 'POST' ? PostsController.prototype : EngageController.prototype);
  Object.assign(controller, {
    _sendExecutions: { claim: vi.fn().mockResolvedValue({ items: [],
      reason: 'REPLAYED_EXECUTION_UNAVAILABLE', executionId: 'original-attempt', status: 'EXPIRED',
      leaseToken: 'private-lease', privateEvidence: 'private' }) },
    _engageAutoReplyService: { getDueReplies: vi.fn() },
    _platformPacing: { getPlatformPacing: vi.fn().mockResolvedValue({}) },
  });
  const result = action === 'POST'
    ? await controller.getDuePublish(org, { requestId: 'replayed-request' }, user, headers)
    : await controller.getDueReplies(org, { requestId: 'replayed-request' }, user, headers);
  expect(result).toEqual({ due: [], pacing: {}, executionProtocol: 'ACCOUNT_BOUND_V1',
    reason: 'REPLAYED_EXECUTION_UNAVAILABLE', executionId: 'original-attempt', status: 'EXPIRED' });
  expect(JSON.stringify(result)).not.toContain('private');
});
