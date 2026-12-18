import { SendModeService } from '@gitroom/nestjs-libraries/extension/send-mode.service';
import { isAccountBoundSendingEnabled } from '@gitroom/nestjs-libraries/extension/account-bound-sending.config';
import { oauthSocialIdentity, tiktokOAuthGrantId } from '@gitroom/nestjs-libraries/extension/social-account-identity.service';
import {
  Body,
  Controller,
  Delete,
  Get,
  HttpException,
  BadGatewayException,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
  UseFilters,
  UseGuards,
  Logger,
  Headers,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Request } from 'express';
import { ApiResponseError } from 'twitter-api-v2';
import { XProvider } from '@gitroom/nestjs-libraries/integrations/social/x.provider';
import { ioRedis } from '@gitroom/nestjs-libraries/redis/redis.service';
import { ConnectIntegrationDto } from '@gitroom/nestjs-libraries/dtos/integrations/connect.integration.dto';
import { IntegrationManager } from '@gitroom/nestjs-libraries/integrations/integration.manager';
import {
  BIZ_USAGE,
  runWithBizUsage,
} from '@gitroom/nestjs-libraries/database/prisma/api-usage/api-usage.service';
import { IntegrationService } from '@gitroom/nestjs-libraries/database/prisma/integrations/integration.service';
import { GetOrgFromRequest } from '@gitroom/nestjs-libraries/user/org.from.request';
import { Organization, User } from '@prisma/client';
import { IntegrationFunctionDto } from '@gitroom/nestjs-libraries/dtos/integrations/integration.function.dto';
import { UserByUsernameDto } from '@gitroom/nestjs-libraries/dtos/integrations/user.by.username.dto';
import { CheckPolicies } from '@gitroom/backend/services/auth/permissions/permissions.ability';
import { pricing } from '@gitroom/nestjs-libraries/database/prisma/subscriptions/pricing';
import { ApiOkResponse, ApiTags } from '@nestjs/swagger';
import { GetUserFromRequest } from '@gitroom/nestjs-libraries/user/user.from.request';
import { NotEnoughScopesFilter } from '@gitroom/nestjs-libraries/integrations/integration.missing.scopes';
import { PostsService } from '@gitroom/nestjs-libraries/database/prisma/posts/posts.service';
import { DataTicksService } from '@gitroom/nestjs-libraries/database/prisma/data-ticks/data-ticks.service';
import { normalizePostingTimes } from '@gitroom/nestjs-libraries/dtos/integrations/posting-times.utils';
import { AuthService } from '@gitroom/helpers/auth/auth.service';
import { AuthTokenDetails } from '@gitroom/nestjs-libraries/integrations/social/social.integrations.interface';
import { PlugDto } from '@gitroom/nestjs-libraries/dtos/plugs/plug.dto';
import {
  NotEnoughScopes,
  RefreshToken,
} from '@gitroom/nestjs-libraries/integrations/social.abstract';
import { timer } from '@gitroom/helpers/utils/timer';
import { TelegramProvider } from '@gitroom/nestjs-libraries/integrations/social/telegram.provider';
import {
  AuthorizationActions,
  Sections,
  SubscriptionException,
} from '@gitroom/backend/services/auth/permissions/permission.exception.class';
import { uniqBy } from 'lodash';
import { RefreshIntegrationService } from '@gitroom/nestjs-libraries/integrations/refresh.integration.service';
import { AiseeCreditService } from '@gitroom/nestjs-libraries/database/prisma/ai-pricing/aisee-credit.service';
import { ExtensionSessionReportDto } from '@gitroom/nestjs-libraries/dtos/integrations/extension-session-report.dto';
import { PermissionsService } from '@gitroom/backend/services/auth/permissions/permissions.service';
// Shared with the extension-publisher attribution that reads the same two
// columns (resolveExtensionPublisher): one definition of "this reading is
// too old to act on", so diagnostics and attribution can never disagree.
import { isExtensionSessionStale } from '@gitroom/nestjs-libraries/database/prisma/integrations/extension-session.utils';
import { ExtensionNodeService } from '@gitroom/nestjs-libraries/extension/extension-node.service';
import { SettingsService } from '@gitroom/nestjs-libraries/database/prisma/settings/settings.service';
import { resolveUserProviderPolicy } from '@gitroom/nestjs-libraries/integrations/user-provider-policy';
import { withOAuthCallbackOrigin } from '@gitroom/nestjs-libraries/integrations/social/oauth-callback-context';
import { XUsernameLookupThrottleGuard } from './x-username-lookup-throttle.guard';

@ApiTags('Integrations')
@Controller('/integrations')
export class IntegrationsController {
  constructor(
    private _integrationManager: IntegrationManager,
    private _integrationService: IntegrationService,
    private _postService: PostsService,
    private _refreshIntegrationService: RefreshIntegrationService,
    private _dataTicksService: DataTicksService,
    private _aiseeClient: AiseeCreditService,
    private _permissionsService: PermissionsService,
    @Optional() private _extensionNodes?: ExtensionNodeService,
    @Optional() private _sendModes?: SendModeService,
    @Optional() private _settingsService?: SettingsService,
  ) {}

  private async controlled(org: string) {
    return this._sendModes ? this._sendModes.isControlled(org) : isAccountBoundSendingEnabled();
  }

  /**
   * Provider methods the generic `/integrations/function` bridge may invoke.
   * `IntegrationFunctionDto.name` is only validated as a string, so without this
   * allowlist an authenticated user could dispatch internal provider methods
   * (`getClient`, `refreshToken`, `generateAuthUrl`, `autoRepostPost`, …) that
   * were never meant to be reachable from the browser. Add a name here only when
   * a frontend actually calls it, and only when the provider method is safe to
   * expose to the integration's owner.
   */
  private static readonly ALLOWED_INTEGRATION_FUNCTIONS = new Set([
    'boards',
    'channels',
    'companies',
    'company',
    'fetchTweet',
    'list',
    'organizations',
    'pages',
    'postTypes',
    'publications',
    'restrictions',
    'subreddits',
    'tags',
    'teams',
    'templates',
  ]);

  private async userProviderCatalog() {
    if (!this._settingsService) {
      throw new ServiceUnavailableException('USER_PROVIDER_POLICY_UNAVAILABLE');
    }
    return resolveUserProviderPolicy(
      this._settingsService,
      this._integrationManager.getAllowedSocialsIntegrations()
    );
  }

  private async assertUserProviderAllowed(provider: string) {
    if (!(await this.userProviderCatalog()).allowedProviderIds.includes(provider)) {
      throw new HttpException('USER_PROVIDER_NOT_ALLOWED', 403);
    }
  }

  private async extensionCreationPlatforms(): Promise<string[]> {
    try {
      return (await this.userProviderCatalog()).allowedProviderIds;
    } catch {
      // A catalog outage must stop new connections without stopping the
      // session and identity observations of channels already linked.
      return [];
    }
  }

  private resolveCallbackBaseUrl(origin?: string): string {
    const configuredFrontendUrl = process.env.FRONTEND_URL!;
    if (!origin) return configuredFrontendUrl;

    const allowedOrigins = [
      configuredFrontendUrl,
      'http://localhost:6274',
      'http://localhost:3000',
      'http://localhost:3001',
      'http://localhost:4200',
      process.env.MAIN_URL,
    ].filter((url): url is string => Boolean(url));

    const normalized = origin.replace(/\/$/, '');
    return allowedOrigins.find((url) => {
      try {
        return new URL(url).origin === normalized;
      } catch {
        return false;
      }
    })?.replace(/\/$/, '') ?? configuredFrontendUrl;
  }

  @Get('/')
  @ApiOkResponse({
    description: 'Returns all available social integrations',
  })
  async getIntegrations() {
    const { allowedProviderIds } = await this.userProviderCatalog();
    const result = await this._integrationManager.getAllIntegrations(allowedProviderIds);
    return { ...result, allowedProviderIds };
  }

  @Get('/:identifier/internal-plugs')
  getInternalPlugs(@Param('identifier') identifier: string) {
    return this._integrationManager.getInternalPlugs(identifier);
  }

  @Get('/customers')
  getCustomers(@GetOrgFromRequest() org: Organization) {
    return this._integrationService.customers(org.id);
  }

  @Put('/:id/group')
  async updateIntegrationGroup(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @Body() body: { group: string }
  ) {
    return this._integrationService.updateIntegrationGroup(
      org.id,
      id,
      body.group
    );
  }

  @Put('/:id/customer-name')
  async updateOnCustomerName(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @Body() body: { name: string }
  ) {
    return this._integrationService.updateOnCustomerName(org.id, id, body.name);
  }

  @Get('/list')
  @ApiOkResponse({
    description: 'Returns all connected integrations for the organization',
    schema: {
      type: 'object',
      properties: {
        integrations: { type: 'array', items: { type: 'object' } },
      },
    },
  })
  async getIntegrationList(@GetOrgFromRequest() org: Organization, @GetUserFromRequest() user?: User) {
    const integrations = await this._integrationService.getIntegrationsList(org.id);
    const controlled = await this.controlled(org.id);
    const views = user && controlled && this._extensionNodes
      ? await this._extensionNodes.accountViews(org.id, user.id, integrations)
      : undefined;

    // Fire-and-forget: sync account metrics in background
    for (const p of integrations) {
      this._dataTicksService.syncAccountMetricsById(p.id).catch(() => {});
    }

    return {
      integrations: await Promise.all(
        integrations.map(async (p) => {
          const findIntegration = this._integrationManager.getSocialIntegration(
            p.providerIdentifier
          );
          return {
            name: p.name,
            id: p.id,
            ...(views?.get(p.id) ?? {}),
            internalId: p.internalId,
            disabled: p.disabled,
            editor: findIntegration.editor,
            picture: p.picture || '/no-picture.jpg',
            identifier: p.providerIdentifier,
            inBetweenSteps: p.inBetweenSteps,
            refreshNeeded: p.refreshNeeded,
            activeSessionClient: p.activeSessionClient,
            extensionSessionCheckedAt: p.extensionSessionCheckedAt,
            extensionSessionStale: isExtensionSessionStale(p.extensionSessionCheckedAt),
            extensionSessionHandle:
              (p.metadata as { extensionSessionHandle?: string } | null)
                ?.extensionSessionHandle ?? null,
            isCustomFields: !!findIntegration.customFields,
            ...(findIntegration.customFields
              ? { customFields: await findIntegration.customFields() }
              : {}),
            display: p.profile,
            type: p.type,
            time: normalizePostingTimes(p.postingTimes),
            changeProfilePicture: !!findIntegration?.changeProfilePicture,
            changeNickName: !!findIntegration?.changeNickname,
            customer: p.customer,
            additionalSettings: p.additionalSettings || '[]',
          };
        })
      ),
    };
  }

  /**
   * The browser extension's hourly session-maintenance job reports what it
   * already probed — which account (if any) this org's Chrome is currently
   * signed into, per platform. Feeds `activeSessionClient` above; never
   * touches `disabled`/`refreshNeeded` or the publish-due queue. Org-scoped,
   * idempotent (each report fully replaces the prior reading per platform).
   *
   * A report can also CREATE a channel, on the platforms whose connection is
   * just a handle (see createChannelFromExtensionSession). That is a channel
   * creation like any other, so it is checked against the org's channel
   * allowance here — but the check is resolved into a flag rather than being a
   * @CheckPolicies guard on the route: an org at its cap must go on having its
   * sessions recorded, and a 403 would silently stop that.
   */
  @Patch('/extension-session')
  async reportExtensionSession(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
    @Body() body: ExtensionSessionReportDto,
    @Headers('x-extension-node-id') nodeId?: string,
    @Headers('x-extension-node-token') nodeToken?: string,
    @Headers('x-extension-protocol-version') protocolVersion?: string
  ) {
    if (nodeId || nodeToken || protocolVersion || body.reportSequence !== undefined) {
      const controlled = await this.controlled(org.id);
      const state = !controlled && this._sendModes ? await this._sendModes.get(org.id, user.id) : null;
      if ((!controlled && !(state?.systemEnabled && state.controlledDrain?.remainingCount)) || !this._extensionNodes) throw new ServiceUnavailableException('EXTENSION_NODES_NOT_ENABLED');
      if (protocolVersion && protocolVersion !== 'ACCOUNT_BOUND_V1') throw new HttpException('EXTENSION_PROTOCOL_UNSUPPORTED', 400);
      let maxChannels: number | null | undefined;
      try {
        maxChannels = await this._permissionsService.channelCreationLimit(org.id, user.id, { failOnUnavailable: true });
      } catch {
        // Missing entitlement blocks new connections while existing actors can report.
      }
      const result = await this._extensionNodes.report(org.id, user.id, nodeId, nodeToken, body, {
        canCreateChannels: maxChannels !== undefined, maxChannels,
        ...(maxChannels === undefined ? { creationEntitlementUnavailable: true } : {}),
        allowedProviderIds: await this.extensionCreationPlatforms(),
      });
      const results = result && typeof result === 'object' && !Array.isArray(result) && 'results' in result && Array.isArray(result.results)
        ? result.results : [];
      if (body.platforms.some(entry => entry.platform === 'toutiao' && entry.picture)) {
        await this._integrationService.syncVerifiedToutiaoAvatar(org.id, body, results);
      }
      return result;
    }
    let canCreateChannels = false;
    let maxChannels: number | null | undefined;
    try {
      const ability = await this._permissionsService.check(
        org.id,
        org.createdAt,
        // @ts-ignore - `users` is loaded onto the org by the auth middleware,
        // exactly as PoliciesGuard reads it.
        org.users[0].role,
        [[AuthorizationActions.Create, Sections.CHANNEL]],
        user.id
      );
      canCreateChannels = ability.can(
        AuthorizationActions.Create,
        Sections.CHANNEL
      );
      if (canCreateChannels && body.platforms.some(entry => entry.platform === 'toutiao')) {
        maxChannels = await this._permissionsService.channelCreationLimit(org.id, user.id);
      }
    } catch (err) {
      // Recording sessions is what this endpoint is FOR; creating a channel is
      // the extra. An allowance that could not be resolved therefore costs the
      // extra and nothing else, rather than failing the whole report.
      console.warn(
        '[extension-session] channel allowance check failed:',
        (err as Error)?.message || err
      );
    }

    return this._integrationService.reportExtensionSession(org.id, body, {
      canCreateChannels,
      maxChannels,
      allowedProviderIds: canCreateChannels ? await this.extensionCreationPlatforms() : [],
    });
  }

  @Post('/extension-session')
  reportExtensionSessionPost(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
    @Body() body: ExtensionSessionReportDto,
    @Headers('x-extension-node-id') nodeId?: string,
    @Headers('x-extension-node-token') nodeToken?: string,
    @Headers('x-extension-protocol-version') protocolVersion?: string
  ) {
    return this.reportExtensionSession(org, user, body, nodeId, nodeToken, protocolVersion);
  }

  @Post('/:id/identity/verify')
  async verifyStableIdentity(@GetOrgFromRequest() org: Organization, @GetUserFromRequest() user: User, @Param('id') id: string) {
    if (!(await this.controlled(org.id))) throw new ServiceUnavailableException('ACCOUNT_BINDINGS_NOT_ENABLED');
    return this._integrationService.verifyStableIdentity(org.id,user.id,id);
  }

  @Post('/:id/settings')
  async updateProviderSettings(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @Body('additionalSettings') body: string
  ) {
    if (typeof body !== 'string') {
      throw new Error('Invalid body');
    }

    await this._integrationService.updateProviderSettings(org.id, id, body);
  }
  @Post('/:id/nickname')
  async setNickname(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @Body() body: { name: string; picture: string }
  ) {
    const integration = await this._integrationService.getIntegrationById(
      org.id,
      id
    );
    if (!integration) {
      throw new Error('Invalid integration');
    }

    const manager = this._integrationManager.getSocialIntegration(
      integration.providerIdentifier
    );
    if (!manager.changeProfilePicture && !manager.changeNickname) {
      throw new Error('Invalid integration');
    }

    const { url } = manager.changeProfilePicture
      ? await manager.changeProfilePicture(
          integration.internalId,
          integration.token,
          body.picture
        )
      : { url: '' };

    const { name } = manager.changeNickname
      ? await manager.changeNickname(
          integration.internalId,
          integration.token,
          body.name
        )
      : { name: '' };

    return this._integrationService.updateNameAndUrl(id, name, url);
  }

  @Get('/profile/:id')
  async getIntegrationProfile(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @GetUserFromRequest() user: User
  ) {
    const integration = await this._integrationService.getIntegrationById(
      org.id,
      id
    );
    if (!integration) {
      throw new Error('Integration not found');
    }

    const posts = await this._integrationService.getPostsForChannel(org.id, id);
    
    const stats: Record<string, number | null> = {
      followers: null,
      impressions: null,
      likes: null,
      replies: null,
      retweets: null,
      quotes: null,
      bookmarks: null,
    };

    try {
      const analytics = await this._integrationService.getPostsLevelAnalytics(org, id, 30);
      if (analytics && Array.isArray(analytics)) {
        analytics.forEach((item) => {
          const label = item.label.toLowerCase();
          const value = item.data?.length ? Number(item.data[item.data.length - 1].total) : 0;

          if (label.includes('impression')) stats.impressions = value;
          if (label.includes('like')) stats.likes = value;
          if (label.includes('reply')) stats.replies = value;
          if (label.includes('retweet')) stats.retweets = value;
          if (label.includes('quote')) stats.quotes = value;
          if (label.includes('bookmark')) stats.bookmarks = value;
          if (label.includes('follower') || label.includes('subscriber') || label.includes('karma')) stats.followers = value;
        });
      }
    } catch (err) {
      // ignore analytics errors
    }

    return {
      integration,
      postsCount: posts.length,
      stats,
      userEmail: user.email,
    };
  }

  @Get('/:id')
  getSingleIntegration(
    @Param('id') id: string,
    @Query('order') order: string,
    @GetUserFromRequest() user: User,
    @GetOrgFromRequest() org: Organization
  ) {
    return this._integrationService.getIntegrationForOrder(
      id,
      order,
      user.id,
      org.id
    );
  }

  @Get('/social/:integration')
  async getIntegrationUrl(
    @Req() req: Request,
    @GetOrgFromRequest() org: Organization,
    @Param('integration') integration: string,
    @Query('refresh') refresh: string,
    @Query('externalUrl') externalUrl: string,
    @Query('onboarding') onboarding: string,
    @GetUserFromRequest() user: User
  ) {
    await this.assertUnscopedChannelCreation(org, user, integration);
    const refreshTarget = refresh
      ? await this._integrationService.findOAuthRefreshTarget(org.id, integration, refresh)
      : null;
    if (refresh && !refreshTarget) throw new HttpException('INVALID_REFRESH_TARGET', 400);
    if (!refreshTarget) await this.assertUserProviderAllowed(integration);
    if (
      !this._integrationManager
        .getAllowedSocialsIntegrations()
        .includes(integration)
    ) {
      throw new Error('Integration not allowed');
    }

    const integrationProvider =
      this._integrationManager.getSocialIntegration(integration);

    if (integrationProvider.externalUrl && !externalUrl) {
      throw new Error('Missing external url');
    }

    try {
      const callbackBaseUrl = this.resolveCallbackBaseUrl(
        req.headers['origin'] as string | undefined
      );

      const { codeVerifier, state, url, getExternalUrl } = await withOAuthCallbackOrigin(
        callbackBaseUrl,
        async () => {
          const getExternalUrl = integrationProvider.externalUrl
            ? { ...(await integrationProvider.externalUrl(externalUrl)), instanceUrl: externalUrl }
            : undefined;
          return { ...(await integrationProvider.generateAuthUrl(getExternalUrl)), getExternalUrl };
        }
      );

      if (refreshTarget) {
        await ioRedis.set(`refresh:${state}`, JSON.stringify({
          org: org.id,
          provider: integration,
          id: refreshTarget.id,
          internalId: refreshTarget.internalId,
        }), 'EX', 300);
      }

      if (onboarding === 'true') {
        await ioRedis.set(`onboarding:${state}`, 'true', 'EX', 300);
      }

      await ioRedis.set(`login:${state}`, codeVerifier, 'EX', 300);
      await ioRedis.set(
        `external:${state}`,
        JSON.stringify(getExternalUrl),
        'EX',
        300
      );
      await ioRedis.set(`callbackUrl:${state}`, callbackBaseUrl, 'EX', 300);

      return { url };
    } catch (err) {
      if (err instanceof Error) {
        Logger.error(
          `Error generating integration url for ${integration}: ${err.message}`,
          err.stack
        );
      } else {
        Logger.error(
          `Error generating integration url for ${integration}: ${JSON.stringify(err)}`,
          ''
        );
      }
      return { err: true };
    }
  }

  @Post('/:id/time')
  async setTime(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @Body() body: any
  ) {
    return this._integrationService.setTimes(org.id, id, body);
  }

  // Bind a channel to a project, or update an existing binding. Partial-merge:
  // only the fields present (`postingTimes` and/or `disabled`) are changed, so a
  // toggle never wipes the schedule. Idempotent per (integrationId, projectId).
  @Post('/integration-project')
  async upsertIntegrationProject(
    @GetOrgFromRequest() org: Organization,
    @Body()
    body: {
      integrationId: string;
      projectId: string;
      postingTimes?: any;
      disabled?: boolean;
    }
  ) {
    if (!body?.integrationId || !body?.projectId) {
      throw new HttpException(
        'integrationId and projectId are required',
        400
      );
    }
    return this._integrationService.upsertIntegrationProject(
      org.id,
      body.integrationId,
      body.projectId,
      { postingTimes: body.postingTimes, disabled: body.disabled }
    );
  }

  // Unbind a channel from a project (hard delete). Keys go in the query string,
  // not a body, since DELETE bodies are unreliable across proxies/clients.
  @Delete('/integration-project')
  async removeIntegrationProject(
    @GetOrgFromRequest() org: Organization,
    @Query('integrationId') integrationId: string,
    @Query('projectId') projectId: string
  ) {
    if (!integrationId || !projectId) {
      throw new HttpException(
        'integrationId and projectId are required',
        400
      );
    }
    await this._integrationService.removeIntegrationProject(
      org.id,
      integrationId,
      projectId
    );
    return { success: true };
  }

  // All channels bound to a project (enabled + disabled bindings), each with the
  // project's own posting times. Shape mirrors the org-level `/list` endpoint so
  // the frontend channel list can reuse it. Path is 2-segment so it is never
  // shadowed by the earlier `@Get('/:id')` route.
  @Get('/integration-project/list')
  async listProjectIntegrations(
    @GetOrgFromRequest() org: Organization,
    @Query('projectId') projectId: string,
    @GetUserFromRequest() user?: User,
    @Query('action') action: 'POST' | 'REPLY' = 'POST'
  ) {
    if (!projectId) {
      throw new HttpException('projectId is required', 400);
    }
    if (!['POST', 'REPLY'].includes(action)) throw new HttpException('SEND_ACTION_INVALID', 400);
    const rows = await this._integrationService.listProjectIntegrations(
      org.id,
      projectId
    );
    const controlled = await this.controlled(org.id);
    const views = user && controlled && this._extensionNodes
      ? await this._extensionNodes.accountViews(org.id, user.id, rows.map(row => ({ id: row.integration.id, disabled: row.integration.disabled || row.disabled || (action === 'REPLY' && !row.engageEnabled) })), action === 'REPLY' ? 'reply' : 'post')
      : undefined;
    return {
      integrations: rows.map((row) => {
        const p = row.integration;
        const findIntegration = this._integrationManager.getSocialIntegration(
          p.providerIdentifier
        );
        const blockCode = row.disabled ? 'ACCOUNT_NOT_ASSIGNED'
          : p.disabled || p.inBetweenSteps ? 'ACCOUNT_DISABLED'
          : action === 'REPLY' && !row.engageEnabled ? 'REPLY_ACCOUNT_DISABLED'
          : !p.internalId || !p.identityNamespace || p.identityNamespace === 'legacy' ? 'ACCOUNT_IDENTITY_UNRESOLVED' : null;
        return {
          name: p.name,
          id: p.id,
          internalId: p.internalId,
          disabled: p.disabled,
          projectDisabled: row.disabled,
          engageEnabled: row.engageEnabled,
          projectAssigned: true,
          identityNamespace: p.identityNamespace,
          ...(views?.get(p.id) ?? {}),
          ...(controlled ? { action, blockCode, ...(blockCode ? { sendAvailability: blockCode } : {}) } : {}),
          editor: findIntegration.editor,
          picture: p.picture || '/no-picture.jpg',
          identifier: p.providerIdentifier,
          inBetweenSteps: p.inBetweenSteps,
          refreshNeeded: p.refreshNeeded,
          display: p.profile,
          type: p.type,
          time: normalizePostingTimes(row.postingTimes),
          customer: p.customer,
          additionalSettings: p.additionalSettings || '[]',
        };
      }),
    };
  }

  @Post('/mentions')
  async mentions(
    @GetOrgFromRequest() org: Organization,
    @Body() body: IntegrationFunctionDto
  ) {
    const getIntegration = await this._integrationService.getIntegrationById(
      org.id,
      body.id
    );
    if (!getIntegration) {
      throw new Error('Invalid integration');
    }

    let newList: any[] | { none: true } = [];
    try {
      newList =
        (await runWithBizUsage(
          { organizationId: org.id, bizCategory: BIZ_USAGE.MENTION_SCAN },
          () => this.functionIntegration(org, body)
        )) || [];
    } catch (err) {
      console.log(err);
    }

    if (!Array.isArray(newList) && newList?.none) {
      return newList;
    }

    const list = await this._integrationService.getMentions(
      getIntegration.providerIdentifier,
      body?.data?.query
    );

    if (Array.isArray(newList) && newList.length) {
      await this._integrationService.insertMentions(
        getIntegration.providerIdentifier,
        newList
          .map((p: any) => ({
            name: p.label || '',
            username: p.id || '',
            image: p.image || '',
            doNotCache: p.doNotCache || false,
          }))
          .filter((f: any) => f.name && !f.doNotCache)
      );
    }

    return uniqBy(
      [
        ...list.map((p) => ({
          id: p.username,
          image: p.image,
          label: p.name,
        })),
        ...(newList as any[]),
      ],
      (p) => p.id
    ).filter((f) => f.label && f.id);
  }

  @Post('/user-by-username')
  @UseGuards(XUsernameLookupThrottleGuard)
  async fetchUserByUsername(
    @GetOrgFromRequest() org: Organization,
    @Body() body: UserByUsernameDto
  ) {
    const provider = body.provider ?? 'x';
    if (provider !== 'x') {
      if (!this._integrationManager.getAllowedSocialsIntegrations().includes(provider)) {
        throw new HttpException('Invalid provider', 400);
      }
      throw new HttpException(
        { error: 'unsupported', message: `${provider} does not support username lookup` },
        501
      );
    }

    const result = await runWithBizUsage(
      { organizationId: org.id, bizCategory: BIZ_USAGE.USER_LOOKUP },
      () => XProvider.fetchPublicUserByUsername(body.username)
    ).catch((error: unknown) => {
      const status = error instanceof ApiResponseError ? error.code : undefined;
      Logger.warn(
        `X public username lookup failed (${status ?? 'transport error'})`,
        IntegrationsController.name
      );
      if (status === 429) {
        throw new HttpException({ error: 'rate_limited', message: 'X username lookup rate limited' }, 429);
      }
      throw new BadGatewayException({ error: 'x_lookup_failed', message: 'X username lookup failed' });
    });

    if ('missingCredentials' in result) {
      throw new ServiceUnavailableException({
        error: 'x_lookup_not_configured',
        message: 'X application credentials are not configured',
      });
    }
    if ('notFound' in result) {
      throw new HttpException({ error: 'not_found', message: 'User not found' }, 404);
    }
    return result;
  }

  @Post('/function')
  async functionIntegration(
    @GetOrgFromRequest() org: Organization,
    @Body() body: IntegrationFunctionDto
  ): Promise<any> {
    return this.runIntegrationFunction(org, body, 0);
  }

  private async runIntegrationFunction(
    org: Organization,
    body: IntegrationFunctionDto,
    depth: number
  ): Promise<any> {
    // The refresh path re-invokes this method after rotating the token. Bound it
    // so a provider that keeps raising RefreshToken cannot recurse forever.
    if (depth > 2) {
      throw new Error('Function refresh retry limit exceeded');
    }
    if (!IntegrationsController.ALLOWED_INTEGRATION_FUNCTIONS.has(body.name)) {
      throw new Error('Function not allowed');
    }
    const getIntegration = await this._integrationService.getIntegrationById(
      org.id,
      body.id
    );
    if (!getIntegration) {
      throw new Error('Invalid integration');
    }

    const integrationProvider = this._integrationManager.getSocialIntegration(
      getIntegration.providerIdentifier
    );
    if (!integrationProvider) {
      throw new Error('Invalid provider');
    }

    // @ts-ignore
    if (integrationProvider[body.name]) {
      try {
        // @ts-ignore
        const load = await integrationProvider[body.name](
          getIntegration.token,
          body.data,
          getIntegration.internalId,
          getIntegration
        );

        return load;
      } catch (err) {
        if (err instanceof RefreshToken) {
          const data = await this._refreshIntegrationService.refresh(
            getIntegration
          );

          if (!data) {
            return;
          }

          const { accessToken } = data;

          if (accessToken) {
            if (integrationProvider.refreshWait) {
              await timer(10000);
            }
            return this.runIntegrationFunction(org, body, depth + 1);
          }

          return false;
        }

        return false;
      }
    }
    throw new Error('Function not found');
  }

  @Post('/social/:integration/connect')
  @UseFilters(new NotEnoughScopesFilter())
  async connectSocialMedia(
    @GetOrgFromRequest() org: Organization,
    @Param('integration') integration: string,
    @Body() body: ConnectIntegrationDto,
    @GetUserFromRequest() user: User
  ) {
    await this.assertUnscopedChannelCreation(org, user, integration);
    if (
      !this._integrationManager
        .getAllowedSocialsIntegrations()
        .includes(integration)
    ) {
      throw new Error('Integration not allowed');
    }

    const integrationProvider =
      this._integrationManager.getSocialIntegration(integration);

    const getCodeVerifier = integrationProvider.customFields
      ? 'none'
      : await ioRedis.get(`login:${body.state}`);
    if (!getCodeVerifier) {
      throw new Error('Invalid state');
    }

    if (!integrationProvider.customFields && !(await ioRedis.del(`login:${body.state}`))) {
      throw new HttpException('Invalid state', 400);
    }

    const details = integrationProvider.externalUrl
      ? await ioRedis.get(`external:${body.state}`)
      : undefined;

    if (details) {
      await ioRedis.del(`external:${body.state}`);
    }

    const refreshState = await ioRedis.get(`refresh:${body.state}`);
    let refreshTarget: Awaited<ReturnType<IntegrationService['getIntegrationById']>> = null;
    if (refreshState) {
      await ioRedis.del(`refresh:${body.state}`);
      let saved: { org?: string; provider?: string; id?: string; internalId?: string } | null;
      try {
        saved = JSON.parse(refreshState);
      } catch {
        saved = null;
      }
      if (saved?.org !== org.id || saved.provider !== integration || typeof saved.id !== 'string') {
        throw new HttpException('INVALID_REFRESH_TARGET', 400);
      }
      const current = await this._integrationService.getIntegrationById(org.id, saved.id);
      if (!current || current.deletedAt || current.inBetweenSteps || current.providerIdentifier !== integration || current.internalId !== saved.internalId) {
        throw new HttpException('INVALID_REFRESH_TARGET', 400);
      }
      refreshTarget = current;
    } else {
      await this.assertUserProviderAllowed(integration);
    }
    const refresh = refreshTarget && integration === 'tiktok'
      ? tiktokOAuthGrantId(refreshTarget) : refreshTarget?.internalId;
    if (refreshTarget && integration === 'tiktok' && !refresh)
      throw new HttpException('INVALID_REFRESH_TARGET', 400);

    const onboarding = await ioRedis.get(`onboarding:${body.state}`);
    if (onboarding) {
      await ioRedis.del(`onboarding:${body.state}`);
    }

    const callbackBaseUrl = await ioRedis.get(`callbackUrl:${body.state}`);
    if (callbackBaseUrl) {
      await ioRedis.del(`callbackUrl:${body.state}`);
    }

    const {
      error,
      accessToken,
      expiresIn,
      refreshToken,
      id,
      name,
      picture,
      username,
      additionalSettings,
    } = await withOAuthCallbackOrigin(
      callbackBaseUrl || process.env.FRONTEND_URL!,
      async (): Promise<AuthTokenDetails> => {
        try {
          const auth = await integrationProvider.authenticate(
            {
              code: body.code,
              codeVerifier: getCodeVerifier,
              refresh: body.refresh,
            },
            details ? JSON.parse(details) : undefined
          );

          if (typeof auth !== 'string') {
            if (refresh && integrationProvider.reConnect) {
              const newAuth = await integrationProvider.reConnect(auth.id, refresh, auth.accessToken);
              return { ...newAuth, refreshToken: auth.refreshToken, expiresIn: auth.expiresIn };
            }
            return auth;
          }
          return { error: auth, accessToken: '', id: '', name: '', picture: '', username: '', additionalSettings: [] };
        } catch (err: unknown) {
          return {
            error: err instanceof Error ? err.message : 'Authentication failed',
            accessToken: '', id: '', name: '', picture: '', username: '',
          };
        }
      }
    );

    if (error) {
      throw new NotEnoughScopes(error);
    }

    if (!id) {
      throw new NotEnoughScopes('Invalid API key');
    }

    if (refresh && (oauthSocialIdentity(integration, 'legacy', String(id))?.id ?? String(id)) !==
      (oauthSocialIdentity(integration, 'legacy', String(refresh))?.id ?? String(refresh))) {
      throw new NotEnoughScopes(
        'Please refresh the channel that needs to be refreshed'
      );
    }

    let validName = name;
    if (!validName) {
      if (username) {
        validName = username.split('.')[0] ?? username;
      } else {
        validName = `Channel_${String(id).slice(0, 8)}`;
      }
    }

    if (
      process.env.STRIPE_PUBLISHABLE_KEY &&
      org.isTrailing &&
      (await this._integrationService.checkPreviousConnections(
        org.id,
        String(id)
      ))
    ) {
      throw new HttpException('', 412);
    }

    const createUpdate =
      await this._integrationService.createOrUpdateIntegration(
        additionalSettings,
        !!integrationProvider.oneTimeToken,
        org.id,
        validName.trim(),
        picture,
        'social',
        integration === 'tiktok' ? String(id) : refreshTarget?.internalId ?? String(id),
        integration,
        accessToken,
        refreshToken,
        expiresIn,
        username,
        refresh ? false : integrationProvider.isBetweenSteps,
        refresh,
        +body.timezone,
        details
          ? AuthService.fixedEncryption(details)
          : integrationProvider.customFields
          ? AuthService.fixedEncryption(
              Buffer.from(body.code, 'base64').toString()
            )
          : undefined,
        integration === 'tiktok' ? 'legacy' : refreshTarget?.identityNamespace ?? 'legacy',
        !refreshTarget && (await this.controlled(org.id)) ? { maxChannels: await this._permissionsService.channelCreationLimit(org.id, user.id) } : undefined,
        refreshTarget?.id
      );

    this._refreshIntegrationService
      .startRefreshWorkflow(org.id, createUpdate.id, integrationProvider)
      .catch((err) => {
        console.log(err);
      });

    // Immediately sync account-level metrics so the first `/integrations/list`
    // response after connect / re-auth already contains up-to-date values
    // (followers, posts, etc.). `skipCooldown=true` bypasses the 1-hour Redis
    // lock that otherwise throttles background syncs. Providers without an
    // `accountMetrics()` implementation return `null` and cost nothing.
    //
    // The call is capped at 5 s so a stalled provider API cannot hold the
    // OAuth connect response. If the timeout fires, the next
    // `/integrations/list` call or the daily cron will backfill.
    try {
      await Promise.race([
        this._dataTicksService.syncAccountMetricsById(createUpdate.id, true),
        new Promise((_, reject) =>
          setTimeout(
            () => reject(new Error('account-metrics-sync-timeout-5s')),
            5000
          )
        ),
      ]);
    } catch (err) {
      console.warn(
        `[integrations.connect] immediate account metrics sync failed for ${createUpdate.id}:`,
        (err as Error)?.message || err
      );
    }

    this._aiseeClient.syncIntegration(org.id, createUpdate.id, { deletedAt: createUpdate.deletedAt?.toISOString() ?? null });
    return {
      ...createUpdate,
      onboarding: onboarding === 'true',
    };
  }

  private async assertUnscopedChannelCreation(org: Organization, user: User, provider: string) {
    // Stable actors are counted only after identity resolution, inside the creation transaction.
    if ((await this.controlled(org.id)) && ['x', 'reddit'].includes(provider)) return;
    const ability = await this._permissionsService.check(org.id, org.createdAt,
      (org as any).users[0].role, [[AuthorizationActions.Create, Sections.CHANNEL]], user.id);
    if (!ability.can(AuthorizationActions.Create, Sections.CHANNEL))
      throw new SubscriptionException({section:Sections.CHANNEL,action:AuthorizationActions.Create});
  }

  @Post('/disable')
  async disableChannel(
    @GetOrgFromRequest() org: Organization,
    @Body('id') id: string
  ) {
    const result = await this._integrationService.disableChannel(org.id, id);
    this._aiseeClient.syncIntegration(org.id, id, { disabled: true });
    return result;
  }

  @Post('/provider/:id/connect')
  async saveProviderPage(
    @Param('id') id: string,
    @Body() body: any,
    @GetOrgFromRequest() org: Organization
  ) {
    const pending = await this._integrationService.getIntegrationById(org.id, id);
    if (pending?.inBetweenSteps && !pending.deletedAt) {
      await this.assertUserProviderAllowed(pending.providerIdentifier);
    }
    return this._integrationService.saveProviderPage(org.id, id, body);
  }

  @Post('/enable')
  async enableChannel(
    @GetOrgFromRequest() org: Organization,
    @Body('id') id: string
  ) {
    const result = await this._integrationService.enableChannel(
      org.id,
      // @ts-ignore
      org?.subscription?.totalChannels || pricing.FREE.channel,
      id
    );
    this._aiseeClient.syncIntegration(org.id, id, { disabled: false });
    return result;
  }

  @Delete('/')
  async deleteChannel(
    @GetOrgFromRequest() org: Organization,
    @Body('id') id: string
  ) {
    // Soft-delete only this integration's unpublished posts.
    // Published posts are preserved so history survives if the user
    // re-adds the same account later.
    // We delete by integrationId (not by group) to avoid accidentally
    // removing posts from other integrations in multi-channel groups.
    await this._integrationService.softDeleteUnpublishedPostsForChannel(
      org.id,
      id
    );

    const result = await this._integrationService.deleteChannel(org.id, id);
    this._aiseeClient.syncIntegration(org.id, id, { deletedAt: result.deletedAt?.toISOString() ?? null });
    return result;
  }

  @Get('/plug/list')
  async getPlugList() {
    return { plugs: this._integrationManager.getAllPlugs() };
  }

  @Get('/:id/plugs')
  async getPlugsByIntegrationId(
    @Param('id') id: string,
    @GetOrgFromRequest() org: Organization
  ) {
    return this._integrationService.getPlugsByIntegrationId(org.id, id);
  }

  @Post('/:id/plugs')
  async postPlugsByIntegrationId(
    @Param('id') id: string,
    @GetOrgFromRequest() org: Organization,
    @Body() body: PlugDto
  ) {
    return this._integrationService.createOrUpdatePlug(org.id, id, body);
  }

  @Put('/plugs/:id/activate')
  async changePlugActivation(
    @Param('id') id: string,
    @GetOrgFromRequest() org: Organization,
    @Body('status') status: boolean
  ) {
    return this._integrationService.changePlugActivation(org.id, id, status);
  }

  @Get('/telegram/updates')
  async getUpdates(@Query() query: { word: string; id?: number }) {
    return new TelegramProvider().getBotId(query);
  }
}
