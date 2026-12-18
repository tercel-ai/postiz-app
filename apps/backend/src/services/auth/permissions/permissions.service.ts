import { Ability, AbilityBuilder, AbilityClass } from '@casl/ability';
import { Injectable } from '@nestjs/common';
import { pricing } from '@gitroom/nestjs-libraries/database/prisma/subscriptions/pricing';
import { SubscriptionService } from '@gitroom/nestjs-libraries/database/prisma/subscriptions/subscription.service';
import { PostsService } from '@gitroom/nestjs-libraries/database/prisma/posts/posts.service';
import { IntegrationService } from '@gitroom/nestjs-libraries/database/prisma/integrations/integration.service';
import { UsersService } from '@gitroom/nestjs-libraries/database/prisma/users/users.service';
import dayjs from 'dayjs';
import { WebhooksService } from '@gitroom/nestjs-libraries/database/prisma/webhooks/webhooks.service';
import { AuthorizationActions, Sections } from './permission.exception.class';

export type AppAbility = Ability<[AuthorizationActions, Sections]>;

@Injectable()
export class PermissionsService {
  constructor(
    private _subscriptionService: SubscriptionService,
    private _postsService: PostsService,
    private _integrationService: IntegrationService,
    private _webhooksService: WebhooksService,
    private _usersService: UsersService
  ) {}
  async getPackageOptions(orgId: string) {
    const subscription =
      await this._subscriptionService.getSubscriptionByOrganizationId(orgId);

    const tier =
      subscription?.subscriptionTier ||
      (!process.env.STRIPE_PUBLISHABLE_KEY ? 'PRO' : 'FREE');

    const { channel, ...all } = pricing[tier];
    return {
      subscription,
      options: {
        ...all,
        ...{ channel: tier === 'FREE' ? channel : -10 },
      },
    };
  }

  async channelCreationLimit(orgId: string, userId: string, lookup?: { failOnUnavailable?: boolean }): Promise<number | null> {
    const limits = await this._usersService.getUserLimits(userId, lookup);
    if (limits && (limits.postChannelLimit !== null || 'periodEnd' in limits))
      return limits.postChannelLimit;
    if (!process.env.STRIPE_PUBLISHABLE_KEY) return null;
    const { subscription, options } = await this.getPackageOptions(orgId);
    return Math.max(0, options.channel ?? 0, subscription?.totalChannels ?? 0);
  }

  async check(
    orgId: string,
    created_at: Date,
    permission: 'USER' | 'ADMIN' | 'SUPERADMIN',
    requestedPermission: Array<[AuthorizationActions, Sections]>,
    userId?: string
  ) {
    const { can, build } = new AbilityBuilder<
      Ability<[AuthorizationActions, Sections]>
    >(Ability as AbilityClass<AppAbility>);

    if (
      requestedPermission.length === 0 ||
      !process.env.STRIPE_PUBLISHABLE_KEY
    ) {
      // Even without Stripe, enforce per-user limits if set
      const needsUserLimits = userId && requestedPermission.some(
        ([, s]) => s === Sections.CHANNEL || s === Sections.POSTS_PER_MONTH
      );
      if (needsUserLimits) {
        const userLimits = (await this._usersService.getUserLimits(userId)) || {
          postChannelLimit: null as number | null,
          postSendLimit: null as number | null,
        };
        for (const [action, section] of requestedPermission) {
          if (section === Sections.CHANNEL) {
            const totalChannels = (
              await this._integrationService.getIntegrationsList(orgId)
            ).filter((f) => !f.refreshNeeded).length;
            if (
              userLimits.postChannelLimit === null ||
              totalChannels < userLimits.postChannelLimit
            ) {
              can(action, section);
            }
            continue;
          }
          if (section === Sections.POSTS_PER_MONTH) {
            // Block only on the explicit no-active-subscription marker. The
            // number itself never gates posting: postSendLimit=0 on an active
            // plan means "zero free posts — allow, every post is charged as
            // overage post-creation".
            if (!('noActiveSubscription' in userLimits)) {
              can(action, section);
            }
            continue;
          }
          can(action, section);
        }
      } else {
        for (const [action, section] of requestedPermission) {
          can(action, section);
        }
      }
      return build({
        detectSubjectType: (item) =>
          // eslint-disable-next-line @typescript-eslint/ban-ts-comment
          // @ts-ignore
          item.constructor,
      });
    }

    // Get per-user limits only when checking channel or post sections
    const needsUserLimitsCheck = userId && requestedPermission.some(
      ([, s]) => s === Sections.CHANNEL || s === Sections.POSTS_PER_MONTH
    );
    const userLimits = (needsUserLimitsCheck
      ? await this._usersService.getUserLimits(userId)
      : null) || {
      postChannelLimit: null as number | null,
      postSendLimit: null as number | null,
    };

    const { subscription, options } = await this.getPackageOptions(orgId);
    for (const [action, section] of requestedPermission) {
      // check for the amount of channels
      if (section === Sections.CHANNEL) {
        const totalChannels = (
          await this._integrationService.getIntegrationsList(orgId)
        ).filter((f) => !f.refreshNeeded).length;

        // Per-user channel limit takes priority. An active package with
        // postChannelLimit=null means "no limit" (post_plan_limits) — allow
        // without falling back to the Stripe tier caps below.
        if (userLimits.postChannelLimit !== null || 'periodEnd' in userLimits) {
          if (
            userLimits.postChannelLimit === null ||
            totalChannels < userLimits.postChannelLimit
          ) {
            can(action, section);
          }
          continue;
        }

        if (
          (options.channel && options.channel > totalChannels) ||
          (subscription?.totalChannels || 0) > totalChannels
        ) {
          can(action, section);
          continue;
        }
      }

      if (section === Sections.WEBHOOKS) {
        const totalWebhooks = await this._webhooksService.getTotal(orgId);
        if (totalWebhooks < options.webhooks) {
          can(AuthorizationActions.Create, section);
          continue;
        }
      }

      // check for posts per month
      if (section === Sections.POSTS_PER_MONTH) {
        const createdAt =
          (await this._subscriptionService.getSubscription(orgId))?.createdAt ||
          created_at;
        const totalMonthPast = Math.abs(
          dayjs(createdAt).diff(dayjs(), 'month')
        );
        const checkFrom = dayjs(createdAt).add(totalMonthPast, 'month');
        const count = await this._postsService.countPostsFromDay(
          orgId,
          checkFrom.toDate()
        );

        // Per-user posts limit takes priority. Block only on the explicit
        // no-active-subscription marker — postSendLimit=0 on an active plan
        // means "zero free posts" (allowed, all overage) and null means "no
        // limit"; neither falls back to the Stripe tier caps below.
        if (userLimits.postSendLimit !== null || 'periodEnd' in userLimits) {
          if (!('noActiveSubscription' in userLimits)) {
            can(action, section);
          }
          continue;
        }

        if (count < options.posts_per_month) {
          can(action, section);
          continue;
        }
      }

      if (section === Sections.TEAM_MEMBERS && options.team_members) {
        can(action, section);
        continue;
      }

      if (
        section === Sections.ADMIN &&
        ['ADMIN', 'SUPERADMIN'].includes(permission)
      ) {
        can(action, section);
        continue;
      }

      if (
        section === Sections.COMMUNITY_FEATURES &&
        options.community_features
      ) {
        can(action, section);
        continue;
      }

      if (
        section === Sections.FEATURED_BY_GITROOM &&
        options.featured_by_gitroom
      ) {
        can(action, section);
        continue;
      }

      if (section === Sections.AI && options.ai) {
        can(action, section);
        continue;
      }

      if (
        section === Sections.IMPORT_FROM_CHANNELS &&
        options.import_from_channels
      ) {
        can(action, section);
      }
    }

    return build({
      detectSubjectType: (item) =>
        // eslint-disable-next-line @typescript-eslint/ban-ts-comment
        // @ts-ignore
        item.constructor,
    });
  }
}
