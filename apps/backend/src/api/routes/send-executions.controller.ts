import { CONTROLLED_SEND_PLATFORMS } from '@gitroom/nestjs-libraries/extension/controlled-platforms';
import { ApiOperation } from '@nestjs/swagger';
import { SendModeService } from '@gitroom/nestjs-libraries/extension/send-mode.service';
import { PrismaService } from '@gitroom/nestjs-libraries/database/prisma/prisma.service';
import { SendCoordinatorService } from '@gitroom/nestjs-libraries/extension/send-coordinator.service';
import {
  Body,
  Controller,
  Get,
  Headers,
  Param,
  ParseIntPipe,
  ParseUUIDPipe,
  Post,
} from '@nestjs/common';
import { Organization, User } from '@prisma/client';
import { GetOrgFromRequest } from '@gitroom/nestjs-libraries/user/org.from.request';
import { GetUserFromRequest } from '@gitroom/nestjs-libraries/user/user.from.request';
import {
  SendExecutionService,
  NodeAuthentication,
} from '@gitroom/nestjs-libraries/extension/send-execution.service';
import {
  ClaimSendDto,
  ReleaseLocalVideosDto,
  ReleaseSelectedLocalVideosDto,
  QueueStoredReplyDto,
  SendOutcomeDto,
  EnqueueSendDto,
  StopSendDto,
  StartSendDto,
  ReconcileSendDto,
  ResumeXThreadDto,
  VerifySavedReplyDto,
  ReviewPostNotSentDto,
  RetryUnconfirmedPostDto,
  RetryUnconfirmedReplyDto,
} from '@gitroom/nestjs-libraries/extension/send-execution.dto';
import { PostsService } from '@gitroom/nestjs-libraries/database/prisma/posts/posts.service';

@Controller('/sending/intents')
export class SendIntentsController {
  constructor(private readonly posts: PostsService, private readonly coordinator: SendCoordinatorService) {}
  @Post('/reply')
  @ApiOperation({ summary: 'Enqueue the current saved reply using sentReplyId and optional integrationId; duplicates return the original task' })
  reply(@GetOrgFromRequest() org: Organization, @GetUserFromRequest() user: User, @Body() body: QueueStoredReplyDto) { return this.coordinator.enqueueSavedReply(org.id, user.id, body.sentReplyId, body); }
  @Post()
  enqueue(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
    @Body() body: EnqueueSendDto
  ) {
    return this.posts.queueStoredSend(org.id, body.rootPostId, user.id, body.publishMethod);
  }
}

@Controller('/extension/send-attempts')
export class SendExecutionsController {
  constructor(private readonly sends: SendExecutionService) {}
  private auth(
    org: Organization,
    user: User,
    headers: Record<string, string>
  ): NodeAuthentication {
    return {
      org: org.id,
      user: user.id,
      nodeId: headers['x-extension-node-id'],
      token: headers['x-extension-node-token'],
    };
  }
  @Post('/claim')
  claim(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
    @Headers() headers: Record<string, string>,
    @Body() body: ClaimSendDto
  ) {
    return this.sends.claim(this.auth(org, user, headers), body);
  }
  @Post('/local-videos/release')
  releaseLocalVideos(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
    @Headers() headers: Record<string, string>,
    @Body() body: ReleaseLocalVideosDto,
  ) {
    return this.sends.releaseLocalVideos(this.auth(org, user, headers), body.assetIds);
  }
  @Post('/local-videos/release-selected')
  releaseSelectedLocalVideos(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
    @Headers() headers: Record<string, string>,
    @Body() body: ReleaseSelectedLocalVideosDto,
  ) {
    return this.sends.releaseLocalVideos(this.auth(org, user, headers), body.assetIds, new Set(body.postIds));
  }
  @Get('/local-videos/:assetId/posts')
  @ApiOperation({ summary: 'List YouTube Posts using a video from the authenticated browser' })
  localVideoPosts(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
    @Headers() headers: Record<string, string>,
    @Param('assetId', new ParseUUIDPipe({ version: '4' })) localAssetId: string,
  ) {
    return this.sends.localVideoPosts(this.auth(org, user, headers), localAssetId);
  }
  @Get('/:id/resume-thread')
  threadResumeEligibility(@GetOrgFromRequest() org: Organization, @GetUserFromRequest() user: User,
    @Headers() headers: Record<string, string>, @Param('id') id: string) {
    return this.sends.threadResume(this.auth(org, user, headers), id, headers['x-send-lease-token']);
  }
  @Post('/:id/resume-thread')
  resumeThread(@GetOrgFromRequest() org: Organization, @GetUserFromRequest() user: User,
    @Headers() headers: Record<string, string>, @Param('id') id: string, @Body() body: ResumeXThreadDto) {
    return this.sends.threadResume(this.auth(org, user, headers), id, headers['x-send-lease-token'], body.expectedResolutionRevision);
  }
  @Post('/:id/renew')
  renew(@GetOrgFromRequest() org: Organization, @GetUserFromRequest() user: User, @Headers() headers: Record<string, string>, @Param('id') id: string) {
    return this.sends.renew(this.auth(org, user, headers), id, headers['x-send-lease-token']);
  }
  @Post('/:id/segments/:index/draft-exposure')
  draftExposure(@GetOrgFromRequest() org: Organization, @GetUserFromRequest() user: User,
    @Headers() headers: Record<string, string>, @Param('id') id: string, @Param('index', ParseIntPipe) index: number) {
    return this.sends.draftExposure(this.auth(org, user, headers), id, index, headers['x-send-lease-token']);
  }
  @Post('/:id/segments/:index/preflight')
  preflight(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
    @Headers() headers: Record<string, string>,
    @Param('id') id: string,
    @Param('index', ParseIntPipe) index: number
  ) {
    return this.sends.preflight(
      this.auth(org, user, headers),
      id,
      index,
      headers['x-send-lease-token']
    );
  }
  @Post('/:id/segments/:index/start')
  start(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
    @Headers() headers: Record<string, string>,
    @Param('id') id: string,
    @Param('index', ParseIntPipe) index: number,
    @Body() body: StartSendDto = {}
  ) {
    return this.sends.start(
      this.auth(org, user, headers),
      id,
      index,
      headers['x-send-lease-token'],
      body
    );
  }
  @Post('/:id/segments/:index/outcome')
  outcome(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
    @Headers() headers: Record<string, string>,
    @Param('id') id: string,
    @Param('index', ParseIntPipe) index: number,
    @Body() body: SendOutcomeDto
  ) {
    return this.sends.outcome(
      this.auth(org, user, headers),
      id,
      index,
      headers['x-send-lease-token'],
      body
    );
  }
  @Post('/:id/segments/:index/stop-confirmation')
  stop(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
    @Headers() headers: Record<string, string>,
    @Param('id') id: string,
    @Param('index', ParseIntPipe) index: number,
    @Body() body: StopSendDto
  ) {
    return this.sends.stop(
      this.auth(org, user, headers),
      id,
      index,
      headers['x-send-lease-token'],
      body
    );
  }
  @Get('/:id')
  status(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
    @Headers() headers: Record<string, string>,
    @Param('id') id: string
  ) {
    return this.sends.status(
      this.auth(org, user, headers),
      id,
      headers['x-send-lease-token']
    );
  }
}

@Controller('/sending/executions')
export class SendReconciliationController {
  constructor(private readonly sends: SendCoordinatorService) {}
  @Post('/:id/replies/:sentReplyId/verify')
  verifyReply(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
    @Param('id') id: string,
    @Param('sentReplyId') sentReplyId: string,
    @Body() body: VerifySavedReplyDto
  ) {
    return this.sends.verifySavedReply(org.id, user.id, id, sentReplyId, body);
  }
  @Post('/:id/replies/:sentReplyId/retry')
  retryUnconfirmedReply(@GetOrgFromRequest() org: Organization, @GetUserFromRequest() user: User,
    @Param('id') id: string, @Param('sentReplyId') sentReplyId: string, @Body() body: RetryUnconfirmedReplyDto) {
    return this.sends.retryUnconfirmedReply(org.id, user.id, id, sentReplyId, body);
  }
  @Get('/:id/posts/:rootPostId/review')
  postReview(@GetOrgFromRequest() org: Organization, @GetUserFromRequest() user: User,
    @Param('id') id: string, @Param('rootPostId') rootPostId: string) {
    return this.sends.postReview(org.id, user.id, id, rootPostId);
  }
  @Post('/:id/posts/:rootPostId/retry')
  retryUnconfirmedPost(@GetOrgFromRequest() org: Organization, @GetUserFromRequest() user: User,
    @Param('id') id: string, @Param('rootPostId') rootPostId: string, @Body() body: RetryUnconfirmedPostDto) {
    return this.sends.retryUnconfirmedPost(org.id, user.id, id, rootPostId, body);
  }
  @Post('/:id/posts/:rootPostId/review-not-sent')
  reviewPostNotSent(@GetOrgFromRequest() org: Organization, @GetUserFromRequest() user: User,
    @Param('id') id: string, @Param('rootPostId') rootPostId: string, @Body() body: ReviewPostNotSentDto) {
    return this.sends.reviewPostNotSent(org.id, user.id, id, rootPostId, body);
  }
  @Get('/:id')
  get(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
    @Param('id') id: string
  ) {
    return this.sends.reconciliationView(org.id, user.id, id);
  }
  @Post('/:id/segments/:index/reconcile')
  reconcile(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
    @Param('id') id: string,
    @Param('index', ParseIntPipe) index: number,
    @Body() body: ReconcileSendDto
  ) {
    const { expectedResolutionRevision, ...outcome } = body;
    return this.sends.reconcile(
      org.id,
      user.id,
      id,
      index,
      expectedResolutionRevision,
      outcome
    );
  }
}

@Controller('/extension/send-protocol')
export class SendProtocolController {
  constructor(private readonly modes: SendModeService) {}
  @Get()
  async get(@GetOrgFromRequest() org: Organization, @GetUserFromRequest() user: User) {
    const state = await this.modes.get(org.id, user.id);
    const controlled = state.mode === 'CONTROLLED';
    return { protocol: controlled ? 'ACCOUNT_BOUND_V1' : 'LEGACY',
      sendingMode: state.mode, modeRevision: state.revision,
      autonomousAllowed: state.autonomousAllowed,
      controlledDrain: Boolean(state.controlledDrain?.remainingCount),
      redditCapabilityScope: true, redditFlairPreflightStop: true,
      cachedActorPreflight: true, sessionBoundActors: true,
      sessionBoundPlatforms: CONTROLLED_SEND_PLATFORMS.filter(platform => platform !== 'youtube' && platform !== 'tiktok' && platform !== 'douyin' && platform !== 'xiaohongshu'),
      tiktokLocalVideo: controlled,
      tiktokPhotoPost: controlled,
      xiaohongshuMedia: controlled,
      xiaohongshuArticle: controlled,
      douyinLocalVideo: controlled,
      douyinPhotoPost: controlled,
      xLocalVideo: controlled,
      xLocalVideoMissingStop: controlled,
      localVideoPublishing: controlled,
      youtubePreSaveStop: true,
      tiktokPrePublishStop: true,
      douyinPrePublishStop: true,
      coordinationRequired: state.mode !== 'AUTONOMOUS', nodesEnabled: controlled,
      userId: user.id, organizationId: org.id, serverNow: new Date().toISOString() };
  }
}
