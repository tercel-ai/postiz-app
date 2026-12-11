import { SocialAccountIdentityService, oauthSocialIdentity, tiktokOAuthGrantId } from '../../../extension/social-account-identity.service';
import { clearAccountSendBindings, sendHash, sendTransaction } from '../../../extension/send-coordination.utils';
import { PrismaService } from '../prisma.service';
import { PrismaRepository } from '@gitroom/nestjs-libraries/database/prisma/prisma.service';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import dayjs from 'dayjs';
import { Integration, Prisma } from '@prisma/client';
import { makeId } from '@gitroom/nestjs-libraries/services/make.is';
import { UploadFactory } from '@gitroom/nestjs-libraries/upload/upload.factory';
import { PlugDto } from '@gitroom/nestjs-libraries/dtos/plugs/plug.dto';
import { mergeAdditionalSettings, parseAdditionalSettings } from './additional-settings.utils';
import { mergeSessionHandleIntoMetadata, normalizeHandle } from './extension-session.utils';
import { hasIntegrationProfileConflict, isNewIntegrationProfileClaim } from './integration-profile.utils';

@Injectable()
export class IntegrationRepository {
  private storage = UploadFactory.createStorage();
  constructor(
    private _integration: PrismaRepository<'integration'>,
    private _posts: PrismaRepository<'post'>,
    private _plugs: PrismaRepository<'plugs'>,
    private _exisingPlugData: PrismaRepository<'exisingPlugData'>,
    private _customers: PrismaRepository<'customer'>,
    private _mentions: PrismaRepository<'mentions'>,
    private _integrationProject: PrismaRepository<'integrationProject'>
  ) { }

  async createExtensionAccount(org: string, platform: string, namespace: string, id: string,
    handle: string, name: string, picture: string | undefined, maxChannels: number | null | undefined) {
    if (maxChannels === undefined) throw new BadRequestException('ACCOUNT_CREATION_NOT_ALLOWED');
    const uploaded = picture ? await this.storage.uploadSimple(picture) : undefined;
    const db = this._integration.model as PrismaService;
    return sendTransaction(db, async tx => {
      const result = await new SocialAccountIdentityService(db).resolveIn(tx, org, platform, namespace, id, {
        source: 'EXTENSION', canCreate: true, maxChannels, handle, name,
      });
      if (!result.account) throw new BadRequestException(result.blockCode ?? 'ACCOUNT_IDENTITY_UNRESOLVED');
      if (uploaded && !result.account.picture) {
        return tx.integration.update({ where: { id: result.account.id, organizationId: org }, data: { picture: uploaded } });
      }
      return result.account;
    });
  }

  async toutiaoAccountNeedsPicture(org: string, integrationId: string, accountId: string): Promise<boolean> {
    const account = await this._integration.model.integration.findFirst({
      where: { id: integrationId, organizationId: org, providerIdentifier: 'toutiao', identityNamespace: 'toutiao.user_id', internalId: accountId, deletedAt: null, picture: null },
      select: { id: true },
    });
    return !!account;
  }

  async setToutiaoAccountPicture(org: string, integrationId: string, accountId: string, picture: string) {
    return this._integration.model.integration.updateMany({
      where: { id: integrationId, organizationId: org, providerIdentifier: 'toutiao', identityNamespace: 'toutiao.user_id', internalId: accountId, deletedAt: null, picture: null },
      data: { picture },
    });
  }

  getMentions(platform: string, q: string) {
    return this._mentions.model.mentions.findMany({
      where: {
        platform,
        OR: [
          {
            name: {
              contains: q,
              mode: 'insensitive',
            },
          },
          {
            username: {
              contains: q,
              mode: 'insensitive',
            },
          },
        ],
      },
      orderBy: {
        name: 'asc',
      },
      take: 100,
      select: {
        name: true,
        username: true,
        image: true,
      },
    });
  }

  insertMentions(
    platform: string,
    mentions: { name: string; username: string; image: string }[]
  ) {
    if (mentions.length === 0) {
      return [] as any[];
    }
    return this._mentions.model.mentions.createMany({
      data: mentions.map((mention) => ({
        platform,
        name: mention.name,
        username: mention.username,
        image: mention.image,
      })),
      skipDuplicates: true,
    });
  }

  async checkPreviousConnections(org: string, id: string) {
    const findIt = await this._integration.model.integration.findMany({
      where: {
        rootInternalId: id.split('_').pop(),
      },
      select: {
        organizationId: true,
        id: true,
      },
    });

    if (findIt.some((f) => f.organizationId === org)) {
      return false;
    }

    return findIt.length > 0;
  }

  async updateProviderSettings(org: string, id: string, incoming: string) {
    const current = await this._integration.model.integration.findUnique({
      where: { id, organizationId: org },
      select: { additionalSettings: true },
    });
    const merged = mergeAdditionalSettings(
      current?.additionalSettings,
      parseAdditionalSettings(incoming)
    );
    return this._integration.model.integration.update({
      where: { id, organizationId: org },
      data: { additionalSettings: merged },
    });
  }

  async setTimes(org: string, id: string, serializedTimes: string) {
    return this._integration.model.integration.update({
      select: {
        id: true,
      },
      where: {
        id,
        organizationId: org,
      },
      data: {
        postingTimes: serializedTimes,
      },
    });
  }

  getPlug(plugId: string) {
    return this._plugs.model.plugs.findFirst({
      where: {
        id: plugId,
      },
      include: {
        integration: true,
      },
    });
  }

  async getPlugs(orgId: string, integrationId: string) {
    return this._plugs.model.plugs.findMany({
      where: {
        integrationId,
        organizationId: orgId,
        activated: true,
      },
      include: {
        integration: {
          select: {
            id: true,
            providerIdentifier: true,
          },
        },
      },
    });
  }

  async updateIntegration(id: string, params: Partial<Integration>) {
    if (
      params.picture &&
      (params.picture.indexOf(process.env.CLOUDFLARE_BUCKET_URL!) === -1 ||
        params.picture.indexOf(process.env.FRONTEND_URL!) === -1)
    ) {
      params.picture = await this.storage.uploadSimple(params.picture);
    }

    const db = this._integration.model as PrismaService;
    const changesProfileScope = (['profile', 'organizationId', 'providerIdentifier', 'type', 'deletedAt'] as const)
      .some(key => params[key] !== undefined);
    const write = async (tx: Prisma.TransactionClient) => {
      if (changesProfileScope) {
        const current = await tx.integration.findUnique({ where: { id } });
        if (current) {
          const effective = {
            ...current,
            ...Object.fromEntries(Object.entries(params).filter(([, value]) => value !== undefined)),
          };
          if (isNewIntegrationProfileClaim(current, effective) &&
              await hasIntegrationProfileConflict(tx, effective.organizationId,
                effective.providerIdentifier, effective.profile, id)) {
            throw new ConflictException('ACCOUNT_PROFILE_CONFLICT');
          }
        }
      }
      return tx.integration.update({ where: { id }, data: { ...params } });
    };
    return changesProfileScope ? sendTransaction(db, write) : write(db);
  }

  disconnectChannel(org: string, id: string) {
    return this._integration.model.integration.update({
      where: {
        id,
        organizationId: org,
      },
      data: {
        refreshNeeded: true,
      },
    });
  }

  async verifyStableIdentity(org: string, user: string, id: string,
    probe: (account: Integration) => Promise<{id:string;idNamespace:string}>) {
    const db = this._integration.model as PrismaService;
    const member = async (tx: Prisma.TransactionClient) => {
      const row = await tx.userOrganization.findUnique({where:{userId_organizationId:{userId:user,organizationId:org}}});
      if (!row || row.disabled || !['ADMIN','SUPERADMIN'].includes(row.role))
        throw new ForbiddenException('ACCOUNT_IDENTITY_ADMIN_REQUIRED');
    };
    await member(db);
    const original = await db.integration.findFirst({where:{id,organizationId:org,deletedAt:null}});
    if (!original) throw new NotFoundException('ACCOUNT_NOT_FOUND');
    if (!['x','reddit','linkedin-page'].includes(original.providerIdentifier) || !original.token)
      throw new BadRequestException('ACCOUNT_IDENTITY_VERIFICATION_UNAVAILABLE');
    let observed: {id:string;idNamespace:string};
    try { observed = await probe(original); }
    catch { throw new BadRequestException('ACCOUNT_IDENTITY_VERIFICATION_FAILED'); }
    const identity = oauthSocialIdentity(original.providerIdentifier, observed.idNamespace, observed.id);
    const stored = oauthSocialIdentity(original.providerIdentifier, original.identityNamespace, original.internalId);
    if (!identity || !stored || identity.namespace !== stored.namespace || identity.id !== stored.id)
      throw new BadRequestException('ACCOUNT_IDENTITY_MISMATCH');
    const credentialHash = sendHash([original.token,original.refreshToken]);
    return sendTransaction(db, async tx => {
      await member(tx);
      const current = await tx.integration.findFirst({where:{id,organizationId:org,deletedAt:null}});
      if (!current || sendHash([current.token,current.refreshToken]) !== credentialHash ||
          current.internalId !== original.internalId || current.identityNamespace !== original.identityNamespace)
        throw new ConflictException('ACCOUNT_IDENTITY_CHANGED');
      const result = await new SocialAccountIdentityService(db).resolveIn(tx,org,identity.platform,identity.namespace,identity.id,{
        source:'OAUTH',canCreate:false,legacyProof:{integrationId:id,credentialHash,verifiedByUserId:user},
      });
      if (!result.account) throw new BadRequestException(result.blockCode ?? 'ACCOUNT_IDENTITY_UNRESOLVED');
      return {integrationId:result.account.id,platform:identity.platform,identityNamespace:identity.namespace,internalId:identity.id};
    });
  }

  private async findTikTokBrowserAccountForOAuth(
    tx: Prisma.TransactionClient,
    org: string,
    openId: string,
    username: string | undefined,
    existingIntegrationId: string | undefined
  ): Promise<Integration | null> {
    const scope = { organizationId: org, providerIdentifier: 'tiktok', identityNamespace: 'tiktok.user_id',
      type: 'social', deletedAt: null, ...(existingIntegrationId ? { id: existingIntegrationId } : {}) };
    const linked = (await tx.integration.findMany({ where: { ...scope, rootInternalId: openId }, take: 2 }))
      .filter(account => tiktokOAuthGrantId(account) === openId);
    if (linked.length > 1) throw new ConflictException('ACCOUNT_IDENTITY_CONFLICT');
    if (linked.length === 1) return linked[0];

    const handle = normalizeHandle(username ?? '');
    if (!handle) return null;
    const matching = (await tx.integration.findMany({ where: { ...scope, disabled: false, token: '' } }))
      .filter(account => !tiktokOAuthGrantId(account) && normalizeHandle(account.profile ?? '') === handle);
    if (matching.length !== 1) return null;
    const [account] = matching;
    // The OAuth provider supplies the username. Match it to a current, live
    // page observation for this exact registered numeric actor.
    const now = new Date();
    const sessions = await tx.extensionNodeSession.findMany({
      where: {
        organizationId: org, platform: 'tiktok', integrationId: account.id,
        verificationStatus: 'VERIFIED', verificationExpiresAt: { gt: now },
        evidenceKind: 'LIVE_PAGE_ACTOR',
        identityObservedAt: { gte: new Date(now.getTime() - 5 * 60_000), lte: now },
        extensionNode: { status: 'ACTIVE' },
      },
      select: { accountIdentity: true },
    });
    return sessions.some(session => {
      const observed = session.accountIdentity as { id?: string; namespace?: string; handle?: string } | null;
      return observed?.id === account.internalId && observed.namespace === account.identityNamespace &&
        normalizeHandle(observed.handle ?? '') === handle;
    }) ? account : null;
  }

  async createOrUpdateIntegration(
    additionalSettings:
      | {
        title: string;
        description: string;
        type: 'checkbox' | 'text' | 'textarea';
        value: any;
        regex?: string;
      }[]
      | undefined,
    oneTimeToken: boolean,
    org: string,
    name: string,
    picture: string | undefined,
    type: 'article' | 'social',
    internalId: string,
    provider: string,
    token: string,
    refreshToken = '',
    expiresIn = 999999999,
    username?: string,
    isBetweenSteps = false,
    refresh?: string,
    timezone?: number,
    customInstanceDetails?: string,
    identityNamespace = 'legacy',
    creation?: { maxChannels: number | null },
    existingIntegrationId?: string
  ) {
    const stable = provider === 'tiktok' || (provider === 'linkedin-page' && isBetweenSteps)
      ? null : oauthSocialIdentity(provider, identityNamespace, internalId);
    // Default-off deployments keep the legacy upsert. Previously normalized
    // identities still use the shared resolver so disabling cannot create aliases.
    const known = stable && identityNamespace === 'legacy'
      ? await this._integration.model.integration.findFirst({where:{organizationId:org,providerIdentifier:provider,identityNamespace:stable.namespace,internalId:stable.id}})
      : null;
    const coordinatedIdentity = creation !== undefined || identityNamespace !== 'legacy' || !!known;
    if (coordinatedIdentity && ['x', 'reddit'].includes(provider) && !stable)
      throw new BadRequestException('ACCOUNT_IDENTITY_UNRESOLVED');
    if (stable && coordinatedIdentity) {
      const db = this._integration.model as PrismaService;
      return sendTransaction(db, async tx => {
        const resolved = await new SocialAccountIdentityService(db).resolveIn(tx, org, provider, stable.namespace, stable.id, {
          source: 'OAUTH', canCreate: !existingIntegrationId && creation !== undefined, maxChannels: creation?.maxChannels,
          handle: username, name,
        });
        if (!resolved.account) throw new BadRequestException(resolved.blockCode ?? 'ACCOUNT_IDENTITY_UNRESOLVED');
        const account = resolved.account;
        if (existingIntegrationId && account.id !== existingIntegrationId)
          throw new BadRequestException('INVALID_REFRESH_TARGET');
        const metadata = account.metadata && typeof account.metadata === 'object' && !Array.isArray(account.metadata) ? account.metadata : {};
        return tx.integration.update({where:{id:account.id,organizationId:org,deletedAt:null},data:{
          token, refreshToken, refreshNeeded:false,
          ...(expiresIn ? {tokenExpiration:new Date(Date.now()+expiresIn*1000)} : {}),
          ...(picture ? {picture} : {}),
          ...(!refresh ? {inBetweenSteps:isBetweenSteps} : {}),
          ...(additionalSettings ? {additionalSettings:mergeAdditionalSettings(account.additionalSettings,additionalSettings)} : {}),
          ...(customInstanceDetails ? {customInstanceDetails} : {}),
          metadata:{...metadata,credentialSource:'OAUTH'},
        }});
      });
    }
    const db = this._integration.model as PrismaService;
    const writeLegacy = async (tx: Prisma.TransactionClient) => {
      // Reconnect can restore a deleted row while retaining its profile even when
      // the provider does not return a username. Check the effective profile.
      const existing = type === 'social' || additionalSettings
        ? await tx.integration.findFirst({
          where: { internalId, organizationId: org, providerIdentifier: provider, identityNamespace,
            ...(existingIntegrationId ? { id: existingIntegrationId, deletedAt: null } : {}),
          },
        })
        : null;
      const refreshingTikTokBrowser = provider === 'tiktok' && identityNamespace === 'tiktok.user_id';
      if (refreshingTikTokBrowser && (!existing || existing.deletedAt || !tiktokOAuthGrantId(existing)))
        throw new BadRequestException('INVALID_REFRESH_TARGET');
      const tiktokBrowser = provider === 'tiktok' && type === 'social' && !refreshingTikTokBrowser
        ? await this.findTikTokBrowserAccountForOAuth(tx, org, internalId, username, existingIntegrationId) : null;
      if (tiktokBrowser && existing && tiktokBrowser.id !== existing.id)
        throw new ConflictException('ACCOUNT_IDENTITY_CONFLICT');
      const current = tiktokBrowser ?? existing;
      if (existingIntegrationId && !current) throw new BadRequestException('INVALID_REFRESH_TARGET');
      const effectiveProfile = username === undefined ? current?.profile : username;
      if (isNewIntegrationProfileClaim(current, {
        organizationId: org, providerIdentifier: provider, type,
        profile: effectiveProfile, deletedAt: null,
      }) && await hasIntegrationProfileConflict(
        tx, org, provider, effectiveProfile, current?.id
      )) {
        throw new ConflictException('ACCOUNT_PROFILE_CONFLICT');
      }
      let mergedAdditionalSettings: string | undefined;
      if (additionalSettings) {
        mergedAdditionalSettings = mergeAdditionalSettings(
          current?.additionalSettings,
          additionalSettings
        );
      }

      const identity = { internalId, organizationId: org, providerIdentifier: provider, identityNamespace };
      const upsertArgs: Prisma.IntegrationUpsertArgs = {
        where: { organizationId_providerIdentifier_identityNamespace_internalId: identity },
        create: {
          type: type as any,
          name,
          providerIdentifier: provider,
          identityNamespace,
          token,
          profile: username,
          ...(picture ? { picture } : {}),
          inBetweenSteps: isBetweenSteps,
          refreshToken,
          ...(expiresIn
            ? { tokenExpiration: new Date(Date.now() + expiresIn * 1000) }
            : {}),
          internalId,
          organizationId: org,
          refreshNeeded: false,
          rootInternalId: provider === 'tiktok' ? internalId : internalId.split('_').pop(),
          ...(customInstanceDetails ? { customInstanceDetails } : {}),
          additionalSettings: additionalSettings
            ? JSON.stringify(additionalSettings)
            : '[]',
        },
        update: {
          ...(mergedAdditionalSettings ? { additionalSettings: mergedAdditionalSettings } : {}),
          ...(customInstanceDetails ? { customInstanceDetails } : {}),
          type: type as any,
          ...(!refresh
            ? {
              inBetweenSteps: isBetweenSteps,
            }
            : {}),
          ...(picture ? { picture } : {}),
          profile: username,
          providerIdentifier: provider,
          token,
          refreshToken,
          ...(expiresIn
            ? { tokenExpiration: new Date(Date.now() + expiresIn * 1000) }
            : {}),
          internalId,
          organizationId: org,
          deletedAt: null,
          refreshNeeded: false,
        },
      };
      const currentMetadata = tiktokBrowser?.metadata;
      const upsert = tiktokBrowser
        ? await tx.integration.update({
            where: { id: tiktokBrowser.id, organizationId: org, deletedAt: null },
            data: {
              ...upsertArgs.update,
              internalId: tiktokBrowser.internalId,
              rootInternalId: internalId,
              metadata: { ...(currentMetadata && typeof currentMetadata === 'object' && !Array.isArray(currentMetadata)
                ? currentMetadata : {}), credentialSource: 'OAUTH' },
            },
          })
        : existingIntegrationId || refreshingTikTokBrowser ? await tx.integration.update({
            where: { id: existingIntegrationId ?? existing!.id, deletedAt: null, ...identity },
            data: upsertArgs.update,
          })
        : await tx.integration.upsert(upsertArgs);

      if (oneTimeToken) {
        const rootId =
          (
            await tx.integration.findFirst({
              where: {
                organizationId: org,
                internalId: internalId,
                providerIdentifier: provider,
                identityNamespace,
              },
            })
          )?.rootInternalId || internalId.split('_').pop()!;

        await tx.integration.updateMany({
          where: {
            id: {
              not: upsert.id,
            },
            organizationId: org,
            rootInternalId: rootId,
            // Legacy LinkedIn member/page rows share a verified OAuth grant root.
            // Do not extend this compatibility family to unknown identity namespaces.
            providerIdentifier: identityNamespace === 'legacy' && ['linkedin', 'linkedin-page'].includes(provider)
              ? { in: ['linkedin', 'linkedin-page'] }
              : provider,
            identityNamespace,
          },
          data: {
            token,
            refreshToken,
            refreshNeeded: false,
            ...(expiresIn
              ? { tokenExpiration: new Date(Date.now() + expiresIn * 1000) }
              : {}),
          },
        });
      }

      return upsert;
    };
    return type === 'social' ? sendTransaction(db, writeLegacy) : writeLegacy(db);
  }

  needsToBeRefreshed() {
    return this._integration.model.integration.findMany({
      where: {
        tokenExpiration: {
          lte: dayjs().add(1, 'day').toDate(),
        },
        inBetweenSteps: false,
        deletedAt: null,
        refreshNeeded: false,
      },
    });
  }

  /**
   * Return all OAuth 2.0 integrations (tokenExpiration is set) that are active
   * and not already flagged for reconnection. Used by the refresh workflow
   * recovery cron to restart any workflows that silently died.
   */
  getIntegrationsWithTokenExpiration() {
    return this._integration.model.integration.findMany({
      where: {
        tokenExpiration: { not: null },
        inBetweenSteps: false,
        deletedAt: null,
        refreshNeeded: false,
        disabled: false,
      },
      select: {
        id: true,
        organizationId: true,
        providerIdentifier: true,
      },
    });
  }

  async setBetweenRefreshSteps(id: string) {
    return this._integration.model.integration.update({
      where: {
        id,
      },
      data: {
        inBetweenSteps: true,
      },
    });
  }
  refreshNeeded(org: string, id: string) {
    return this._integration.model.integration.update({
      where: {
        id,
        organizationId: org,
      },
      data: {
        refreshNeeded: true,
      },
    });
  }

  updateNameAndUrl(id: string, name: string, url: string) {
    return this._integration.model.integration.update({
      where: {
        id,
      },
      data: {
        ...(name ? { name } : {}),
        ...(url ? { picture: url } : {}),
      },
    });
  }

  async findOAuthRefreshTarget(org: string, provider: string, id: string) {
    const integration = this._integration.model.integration;
    const scope: Prisma.IntegrationWhereInput = { organizationId: org, providerIdentifier: provider, deletedAt: null, inBetweenSteps: false };
    const byId = await integration.findFirst({ where: { ...scope, id } });
    if (byId) return provider !== 'tiktok' || tiktokOAuthGrantId(byId) ? byId : null;
    const matches = await integration.findMany({ where: {
      ...scope,
      ...(provider === 'tiktok' ? { OR: [
        { identityNamespace: 'legacy', internalId: id },
        { identityNamespace: 'tiktok.user_id', rootInternalId: id },
      ] } : { internalId: id }),
    }, take: 2 });
    return matches.length === 1 && (provider !== 'tiktok' || tiktokOAuthGrantId(matches[0]) === id) ? matches[0] : null;
  }

  getIntegrationById(org: string, id: string) {
    return this._integration.model.integration.findFirst({
      where: {
        organizationId: org,
        id,
      },
    });
  }

  async getIntegrationForOrder(
    id: string,
    order: string,
    user: string,
    org: string
  ) {
    const integration = await this._posts.model.post.findFirst({
      where: {
        integrationId: id,
        submittedForOrder: {
          id: order,
          messageGroup: {
            OR: [
              { sellerId: user },
              { buyerId: user },
              { buyerOrganizationId: org },
            ],
          },
        },
      },
      select: {
        integration: {
          select: {
            id: true,
            name: true,
            picture: true,
            inBetweenSteps: true,
            providerIdentifier: true,
          },
        },
      },
    });

    return integration?.integration;
  }

  async updateOnCustomerName(org: string, id: string, name: string) {
    const customer = !name
      ? undefined
      : (await this._customers.model.customer.findFirst({
        where: {
          orgId: org,
          name,
        },
      })) ||
      (await this._customers.model.customer.create({
        data: {
          name,
          orgId: org,
        },
      }));

    return this._integration.model.integration.update({
      where: {
        id,
        organizationId: org,
      },
      data: {
        customer: !customer
          ? { disconnect: true }
          : {
            connect: {
              id: customer.id,
            },
          },
      },
    });
  }

  updateIntegrationGroup(org: string, id: string, group: string) {
    return this._integration.model.integration.update({
      where: {
        id,
        organizationId: org,
      },
      data: !group
        ? {
          customer: {
            disconnect: true,
          },
        }
        : {
          customer: {
            connect: {
              id: group,
            },
          },
        },
    });
  }

  customers(orgId: string) {
    return this._customers.model.customer.findMany({
      where: {
        orgId,
        deletedAt: null,
      },
    });
  }

  getByIdForAdmin(id: string) {
    return this._integration.model.integration.findFirst({
      where: { id, deletedAt: null },
      select: {
        id: true,
        name: true,
        providerIdentifier: true,
        picture: true,
        type: true,
        disabled: true,
        refreshNeeded: true,
        inBetweenSteps: true,
        tokenExpiration: true,
        profile: true,
        organizationId: true,
        customInstanceDetails: true,
        createdAt: true,
        updatedAt: true,
        organization: {
          select: { id: true, name: true },
        },
        _count: {
          select: { posts: true },
        },
      },
    });
  }

  async paginate(options: {
    page: number;
    pageSize: number;
    keyword?: string;
    organizationId?: string | string[];
    providerIdentifier?: string;
    disabled?: boolean;
    refreshNeeded?: boolean;
    sortBy?: string;
    sortOrder?: 'asc' | 'desc';
  }) {
    const { page, pageSize, keyword, organizationId, providerIdentifier, disabled, refreshNeeded, sortBy = 'createdAt', sortOrder = 'desc' } = options;
    const where: Prisma.IntegrationWhereInput = {
      deletedAt: null,
    };

    if (keyword) {
      where.OR = [
        { name: { contains: keyword, mode: 'insensitive' } },
        { providerIdentifier: { contains: keyword, mode: 'insensitive' } },
      ];
    }
    if (organizationId) where.organizationId = Array.isArray(organizationId) ? { in: organizationId } : organizationId;
    if (providerIdentifier) where.providerIdentifier = providerIdentifier;
    if (disabled !== undefined) where.disabled = disabled;
    if (refreshNeeded !== undefined) where.refreshNeeded = refreshNeeded;

    const [items, total] = await Promise.all([
      this._integration.model.integration.findMany({
        where,
        orderBy: { [sortBy]: sortOrder },
        skip: (page - 1) * pageSize,
        take: pageSize,
        select: {
          id: true,
          name: true,
          profile: true,
          providerIdentifier: true,
          picture: true,
          type: true,
          disabled: true,
          refreshNeeded: true,
          tokenExpiration: true,
          organizationId: true,
          createdAt: true,
          updatedAt: true,
          organization: {
            select: {
              id: true,
              name: true,
              users: {
                where: { role: { in: ['SUPERADMIN', 'ADMIN'] }, disabled: false },
                orderBy: { role: 'asc' },
                take: 1,
                select: { userId: true },
              },
            },
          },
        },
      }),
      this._integration.model.integration.count({ where }),
    ]);

    return {
      items: items.map(({ organization, ...item }) => ({
        ...item,
        organization: {
          id: organization.id,
          name: organization.name,
        },
        userId: organization.users[0]?.userId ?? null,
      })),
      total,
      page,
      pageSize,
      totalPages: Math.ceil(total / pageSize),
    };
  }

  getIntegrationsList(org: string) {
    return this._integration.model.integration.findMany({
      where: {
        organizationId: org,
        deletedAt: null,
      },
      include: {
        customer: true,
      },
    });
  }

  /**
   * All of an org's integrations for one platform, for extension-session
   * matching — both consuming a report (reportExtensionSession) and reading the
   * result back to attribute an extension send (resolveExtensionPublisher).
   *
   * NOT filtered on `disabled`: the session columns describe which account the
   * browser is signed into, which stays true of a channel the user has switched
   * off, and attribution has to be able to name it — a post that went out under
   * a disabled channel still went out under it.
   */
  getIntegrationsForPlatform(org: string, platform: string) {
    return this._integration.model.integration.findMany({
      where: {
        organizationId: org,
        providerIdentifier: platform,
        deletedAt: null,
      },
      select: {
        id: true,
        internalId: true,
        profile: true,
        metadata: true,
        // Both feed planExtensionSessionSync: `picture` decides whether this
        // row still needs one, `name` is read by callers that log what changed.
        name: true,
        picture: true,
        // The reading a prior report left behind. Written by
        // recordExtensionSession below; read back by resolveExtensionPublisher
        // to answer "which account did the browser publish this as?".
        activeSessionClient: true,
        extensionSessionCheckedAt: true,
      },
    });
  }

  /**
   * Write one platform's extension-session report across the rows it covers:
   * the matched row becomes EXTENSION, its siblings on that platform go back
   * to API, and all of them get `checkedAt` plus the diagnostic handle ("the
   * browser is signed into @X" is worth recording even on rows that aren't @X).
   *
   * Row-at-a-time rather than `updateMany`, for two reasons: `metadata` is a
   * shared bucket that has to be merged key-wise instead of replaced, which
   * `updateMany` cannot express; and settling each row's client in the same
   * statement removes the window where the matched row briefly read as API.
   * An org holds a handful of integrations per platform, so the extra
   * statements cost nothing at this size.
   *
   * `matchedUpdates` carries the display corrections the caller decided this
   * report is entitled to make (see planExtensionSessionSync). They apply to
   * the MATCHED row only — the siblings are, by definition, accounts this
   * browser is not signed into, so the report says nothing about their handle
   * or picture.
   */
  async recordExtensionSession(
    rows: ReadonlyArray<{ id: string; metadata: Prisma.JsonValue }>,
    matchedId: string | null,
    handle: string | null,
    checkedAt: Date,
    matchedUpdates: { profile?: string; picture?: string } = {}
  ) {
    const db = this._integration.model as PrismaService;
    const write = async (tx: Prisma.TransactionClient) => {
      if (matchedId && matchedUpdates.profile !== undefined) {
        const matched = await tx.integration.findUnique({ where: { id: matchedId } });
        if (matched && isNewIntegrationProfileClaim(matched, { ...matched, profile: matchedUpdates.profile }) &&
            await hasIntegrationProfileConflict(tx, matched.organizationId,
              matched.providerIdentifier, matchedUpdates.profile, matchedId)) {
          throw new ConflictException('ACCOUNT_PROFILE_CONFLICT');
        }
      }
      for (const row of rows) {
        const merged = mergeSessionHandleIntoMetadata(row.metadata, handle);
        const isMatched = row.id === matchedId;

        await tx.integration.update({
          where: { id: row.id },
          data: {
            activeSessionClient: isMatched ? 'EXTENSION' : 'API',
            extensionSessionCheckedAt: checkedAt,
            // DbNull (not JsonNull): an empty bucket should clear the column to
            // SQL NULL, not store the JSON literal `null` as its value.
            metadata: merged ? (merged as Prisma.InputJsonValue) : Prisma.DbNull,
            ...(isMatched ? matchedUpdates : {}),
          },
        });
      }
    };
    return matchedUpdates.profile !== undefined ? sendTransaction(db, write) : write(db);
  }

  async disableChannel(org: string, id: string) {
    await this._integration.model.integration.update({
      where: {
        id,
        organizationId: org,
      },
      data: {
        disabled: true,
      },
    });
  }

  async enableChannel(org: string, id: string) {
    await this._integration.model.integration.update({
      where: {
        id,
        organizationId: org,
      },
      data: {
        disabled: false,
      },
    });
  }

  getPostsForChannel(org: string, id: string) {
    return this._posts.model.post.groupBy({
      by: ['group'],
      where: {
        organizationId: org,
        integrationId: id,
        deletedAt: null,
      },
    });
  }

  getUnpublishedPostsForChannel(org: string, id: string) {
    return this._posts.model.post.groupBy({
      by: ['group'],
      where: {
        organizationId: org,
        integrationId: id,
        deletedAt: null,
        state: { notIn: ['PUBLISHED', 'ERROR'] },
      },
    });
  }

  softDeleteUnpublishedPostsByIntegration(org: string, integrationId: string) {
    return this._posts.model.post.updateMany({
      where: {
        organizationId: org,
        integrationId,
        deletedAt: null,
        state: { in: ['QUEUE', 'DRAFT'] },
      },
      data: { deletedAt: new Date() },
    });
  }

  getPublishedPostsWithReleaseForIntegration(org: string, integrationId: string, sinceDays: number) {
    return this._posts.model.post.findMany({
      where: {
        organizationId: org,
        integrationId,
        deletedAt: null,
        parentPostId: null,
        state: 'PUBLISHED',
        releaseId: { not: null },
        // Exclude Engage reply posts — they are tracked separately via EngageDataTicks
        source: { notIn: ['engage'] },
        publishDate: {
          gte: dayjs().subtract(sinceDays, 'day').toDate(),
        },
      },
      select: {
        id: true,
        releaseId: true,
      },
      orderBy: { publishDate: 'desc' },
    });
  }

  deleteChannel(org: string, id: string) {
    const db = this._integration.model as PrismaService;
    return sendTransaction(db, async (tx) => {
      const account = await tx.integration.update({
        where: { id, organizationId: org },
        data: { deletedAt: new Date() },
      });
      await clearAccountSendBindings(tx, org, id);
      return account;
    });
  }

  async findIntegrationByInternalId(
    org: string, internalId: string, providerIdentifier: string, identityNamespace: string
  ) {
    return this._integration.model.integration.findFirst({
      where: {
        organizationId: org,
        internalId,
        providerIdentifier,
        identityNamespace,
      },
    });
  }

  async hardDeleteIntegration(id: string) {
    return this._integration.model.integration.delete({
      where: { id },
    });
  }

  async disableIntegrations(org: string, totalChannels: number) {
    const getChannels = await this._integration.model.integration.findMany({
      where: {
        organizationId: org,
        disabled: false,
        deletedAt: null,
      },
      take: totalChannels,
      select: {
        id: true,
      },
    });

    for (const channel of getChannels) {
      await this._integration.model.integration.update({
        where: {
          id: channel.id,
        },
        data: {
          disabled: true,
        },
      });
    }
  }

  getPlugsByIntegrationId(org: string, id: string) {
    return this._plugs.model.plugs.findMany({
      where: {
        organizationId: org,
        integrationId: id,
      },
    });
  }

  createOrUpdatePlug(org: string, integrationId: string, body: PlugDto) {
    return this._plugs.model.plugs.upsert({
      where: {
        organizationId: org,
        plugFunction_integrationId: {
          integrationId,
          plugFunction: body.func,
        },
      },
      create: {
        integrationId,
        organizationId: org,
        plugFunction: body.func,
        data: JSON.stringify(body.fields),
        activated: true,
      },
      update: {
        data: JSON.stringify(body.fields),
      },
      select: {
        activated: true,
      },
    });
  }

  changePlugActivation(orgId: string, plugId: string, status: boolean) {
    return this._plugs.model.plugs.update({
      where: {
        organizationId: orgId,
        id: plugId,
      },
      data: {
        activated: !!status,
      },
    });
  }

  async loadExisingData(
    methodName: string,
    integrationId: string,
    id: string[]
  ) {
    return this._exisingPlugData.model.exisingPlugData.findMany({
      where: {
        integrationId,
        methodName,
        value: {
          in: id,
        },
      },
    });
  }

  async saveExisingData(
    methodName: string,
    integrationId: string,
    value: string[]
  ) {
    return this._exisingPlugData.model.exisingPlugData.createMany({
      data: value.map((p) => ({
        integrationId,
        methodName,
        value: p,
      })),
    });
  }

  async getPostingTimes(orgId: string, integrationsId?: string) {
    return this._integration.model.integration.findMany({
      where: {
        ...(integrationsId ? { id: integrationsId } : {}),
        organizationId: orgId,
        disabled: false,
        deletedAt: null,
      },
      select: {
        postingTimes: true,
      },
    });
  }

  /**
   * Project-scoped posting times, read ONLY from the IntegrationProject binding
   * (no fallback to Integration.postingTimes). A pair with empty postingTimes
   * therefore contributes no schedule. Both the channel and the binding must be
   * enabled (Integration.disabled OR IntegrationProject.disabled == not posting).
   */
  async getProjectPostingTimes(
    orgId: string,
    projectId: string,
    integrationsId?: string
  ) {
    return this._integrationProject.model.integrationProject.findMany({
      where: {
        projectId,
        organizationId: orgId,
        disabled: false,
        ...(integrationsId ? { integrationId: integrationsId } : {}),
        integration: {
          disabled: false,
          deletedAt: null,
        },
      },
      select: {
        postingTimes: true,
      },
    });
  }

  /**
   * Bind a channel to a project, or update an existing binding. Only the fields
   * present in `data` are changed (partial-merge / PATCH semantics), so toggling
   * `disabled` never wipes `postingTimes` and vice versa. Idempotent via the
   * (integrationId, projectId) unique key.
   */
  upsertIntegrationProject(
    orgId: string,
    integrationId: string,
    projectId: string,
    data: { postingTimes?: string; disabled?: boolean }
  ) {
    return this._integrationProject.model.integrationProject.upsert({
      where: {
        integrationId_projectId: { integrationId, projectId },
      },
      create: {
        integrationId,
        projectId,
        organizationId: orgId,
        ...(data.postingTimes !== undefined
          ? { postingTimes: data.postingTimes }
          : {}),
        ...(data.disabled !== undefined ? { disabled: data.disabled } : {}),
      },
      update: {
        ...(data.postingTimes !== undefined
          ? { postingTimes: data.postingTimes }
          : {}),
        ...(data.disabled !== undefined ? { disabled: data.disabled } : {}),
      },
    });
  }

  /**
   * Unbind a channel from a project (hard delete). Scoped by organizationId so a
   * caller cannot delete another org's binding. Returns the deletion count.
   */
  removeIntegrationProject(
    orgId: string,
    integrationId: string,
    projectId: string
  ) {
    return this._integrationProject.model.integrationProject.deleteMany({
      where: {
        integrationId,
        projectId,
        organizationId: orgId,
      },
    });
  }

  /**
   * All channels bound to a project (enabled bindings only, live channels only).
   * Returns the joined Integration plus this project's per-pair posting times and
   * disabled flag.
   */
  async listProjectIntegrations(orgId: string, projectId: string) {
    return this._integrationProject.model.integrationProject.findMany({
      where: {
        projectId,
        organizationId: orgId,
        integration: {
          deletedAt: null,
        },
      },
      select: {
        postingTimes: true,
        disabled: true,
        engageEnabled: true,
        integration: {
          include: {
            customer: true,
          },
        },
      },
      orderBy: {
        createdAt: 'asc',
      },
    });
  }

  /**
   * Find integrations that need attention (refresh, stuck, or disabled).
   */
  findUnhealthyIntegrations() {
    return this._integration.model.integration.findMany({
      where: {
        deletedAt: null,
        OR: [
          { refreshNeeded: true },
          { inBetweenSteps: true },
          { disabled: true },
        ],
      },
      select: {
        id: true,
        name: true,
        providerIdentifier: true,
        organizationId: true,
        refreshNeeded: true,
        inBetweenSteps: true,
        disabled: true,
      },
    });
  }
}
