import { oauthCallbackOrigin } from './oauth-callback-context';
import { controlledSubmit, currentSendContext } from '../../extension/controlled-api-submit';
import { PrismaClient } from '@prisma/client';
import { ApiResponseError, TweetV2, TwitterApi, type IClientSettings } from 'twitter-api-v2';
import { weightedLength } from '@gitroom/helpers/utils/count.length';
import { X_FREE_MAX_WEIGHTED, X_OAUTH_VERIFIED_MAX_WEIGHTED } from '@gitroom/nestjs-libraries/integrations/x-account-ceiling';
import {
  AccountMetrics,
  AnalyticsData,
  AuthTokenDetails,
  BatchPostAnalyticsResult,
  PostDetails,
  PostResponse,
  SocialProvider,
} from '@gitroom/nestjs-libraries/integrations/social/social.integrations.interface';
import { lookup } from 'mime-types';
import sharp from 'sharp';
import { readOrFetch } from '@gitroom/helpers/utils/read.or.fetch';
import {
  ReferencePostSettingsContext,
  RefreshToken,
  SocialAbstract,
  type SocialUserLookupSuccess,
} from '@gitroom/nestjs-libraries/integrations/social.abstract';
import { Plug } from '@gitroom/helpers/decorators/plug.decorator';
import { Integration } from '@prisma/client';
import { timer } from '@gitroom/helpers/utils/timer';
import { PostPlug } from '@gitroom/helpers/decorators/post.plug';
import dayjs from 'dayjs';
import { uniqBy } from 'lodash';
import { stripHtmlValidation } from '@gitroom/helpers/utils/strip.html.validation';
import { XDto } from '@gitroom/nestjs-libraries/dtos/posts/providers-settings/x.dto';
import { Tool } from '@gitroom/nestjs-libraries/integrations/tool.decorator';
import { mergeAdditionalSettings, parseAdditionalSettings } from '@gitroom/nestjs-libraries/database/prisma/integrations/additional-settings.utils';
import { Rules } from '@gitroom/nestjs-libraries/chat/rules.description.decorator';
import {
  recordApiUsage,
  isXAppOwner,
  X_USAGE,
} from '@gitroom/nestjs-libraries/database/prisma/api-usage/api-usage.service';
import {
  ioRedis,
  notifyOncePerCooldown,
} from '@gitroom/nestjs-libraries/redis/redis.service';
import { HttpsProxyAgent } from 'https-proxy-agent';

// twitter-api-v2 issues its outbound calls through Node's native `https` module,
// which ignores the standard HTTPS_PROXY / HTTP_PROXY environment variables. On
// hosts that cannot reach api.twitter.com directly (verified: a direct connect
// times out while the configured proxy returns in <1s), the OAuth token exchange
// and every API call would otherwise hang until the caller times out. Set
// X_PROXY_URL (falls back to HTTPS_PROXY / HTTP_PROXY) and every TwitterApi
// client below routes through it via an explicit httpAgent. Resolved once and
// cached; returns {} when no proxy is configured so direct connections are
// unaffected on hosts that can reach X directly.
let _xProxyAgent: HttpsProxyAgent<string> | null | undefined;
const X_USERNAME_LOOKUP_TIMEOUT_MS = 15_000;
type UsernameLookupAppToken = {
  appKey: string;
  appSecret: string;
  bearer: Promise<string>;
};

function xClientSettings(signal?: AbortSignal): Partial<IClientSettings> {
  if (_xProxyAgent === undefined) {
    const proxyUrl =
      process.env.X_PROXY_URL ||
      process.env.HTTPS_PROXY ||
      process.env.https_proxy ||
      process.env.HTTP_PROXY ||
      process.env.http_proxy;
    _xProxyAgent = proxyUrl ? new HttpsProxyAgent(proxyUrl) : null;
  }
  return {
    ...(_xProxyAgent ? { httpAgent: _xProxyAgent } : {}),
    ...(signal
      ? {
          plugins: [
            {
              onBeforeRequest: ({ requestOptions }) => {
                requestOptions.signal = signal;
              },
            },
          ],
        }
      : {}),
  };
}

function xVerificationSetting(verified: boolean, verifiedType: string | null) {
  return {
    title: 'Verified',
    description: 'Is this a verified user? (Premium)',
    type: 'checkbox' as const,
    value: verified,
    verified_type: verifiedType,
  };
}

@Rules(
  'X can have maximum 4 pictures, or maximum one video, it can also be without attachments'
)
export class XProvider extends SocialAbstract implements SocialProvider {
  private static usernameLookupAppToken: UsernameLookupAppToken | undefined;
  private static _prismaInstance: PrismaClient | null = null;
  private static get _prisma(): PrismaClient {
    if (!XProvider._prismaInstance) {
      XProvider._prismaInstance = new PrismaClient();
    }
    return XProvider._prismaInstance;
  }

  identifier = 'x';
  name = 'X';
  isBetweenSteps = false;
  scopes = ['tweet.read', 'tweet.write', 'users.read', 'offline.access', 'media.write'];
  // OAuth 2.0 access tokens expire in ~2 hours; start the Temporal refresh workflow
  // so tokens are rotated proactively and never actually expire in practice.
  // OAuth 1.0a tokens are detected by isTokenPermanent() and bypassed entirely.
  refreshCron = true;
  override maxConcurrentJob = 1; // X has strict rate limits (300 posts per 3 hours)
  toolTip =
    'You will be logged in into your current account, if you would like a different account, change it first on X';

  editor = 'normal' as const;
  dto = XDto;

  override buildReferencePostSettings(
    _context: ReferencePostSettingsContext
  ): Record<string, unknown> {
    return { __type: this.identifier, who_can_reply_post: 'everyone' };
  }

  /**
   * Detect whether a stored access token is in OAuth 1.0a format ("accessToken:accessSecret").
   * OAuth 1.0a tokens are permanent and must never be sent to the OAuth 2.0 refresh endpoint.
   * OAuth 2.0 bearer tokens are long alphanumeric strings without an embedded colon.
   */
  static isOAuth1Token(token: string): boolean {
    if (!token) return false;
    const colonIdx = token.indexOf(':');
    return colonIdx > 0 && token.length > colonIdx + 1;
  }

  /**
   * OAuth 1.0a tokens never expire, so the generic expiry / refresh logic must be skipped.
   */
  isTokenPermanent(token: string): boolean {
    return XProvider.isOAuth1Token(token);
  }

  /**
   * Build the appropriate TwitterApi client for the given access token.
   * - OAuth 1.0a ("token:secret"): uses the server-level app key/secret pair.
   * - OAuth 2.0 (bearer token): passes the token directly as a user-context bearer.
   */
  private buildClient(accessToken: string, signal?: AbortSignal): TwitterApi {
    if (XProvider.isOAuth1Token(accessToken)) {
      const colonIdx = accessToken.indexOf(':');
      const tokenPart  = accessToken.substring(0, colonIdx);
      const secretPart = accessToken.substring(colonIdx + 1);
      return new TwitterApi({
        appKey: process.env.X_API_KEY!,
        appSecret: process.env.X_API_SECRET!,
        accessToken: tokenPart,
        accessSecret: secretPart,
      }, xClientSettings(signal));
    }
    return new TwitterApi(accessToken, xClientSettings(signal));
  }

  maxLength(isTwitterPremium: boolean) {
    return isTwitterPremium ? X_OAUTH_VERIFIED_MAX_WEIGHTED : X_FREE_MAX_WEIGHTED;
  }

  async refreshToken(refreshToken: string): Promise<AuthTokenDetails> {
    const client = new TwitterApi({
      clientId: process.env.X_CLIENT_ID!,
      clientSecret: process.env.X_CLIENT_SECRET!,
    }, xClientSettings());

    const {
      accessToken,
      refreshToken: newRefreshToken,
      expiresIn,
    } = await client.refreshOAuth2Token(refreshToken);

    if (!newRefreshToken) {
      throw new Error('Twitter did not return a new refresh token — offline.access scope may be missing');
    }

    // Do NOT call _getUserInfo here. The caller (refresh.integration.service.ts)
    // uses integration.name / integration.picture from the DB, not from this result.
    // Calling _getUserInfo after refreshOAuth2Token is dangerous: if it fails for
    // any reason (rate limit, transient 401, etc.) the refresh token is already
    // consumed by Twitter but the new tokens are never saved — permanently
    // breaking the integration.
    return {
      id: '',        // unused by refresh() — caller reads integration.internalId
      name: '',      // unused by refresh() — caller reads integration.name
      picture: '',   // unused by refresh() — caller reads integration.picture
      username: '',  // unused by refresh() — caller reads integration.profile
      accessToken,
      refreshToken: newRefreshToken,
      expiresIn,
    };
  }

  override handleErrors(body: string):
    | {
        type: 'refresh-token' | 'bad-body' | 'retry';
        value: string;
      }
    | undefined {
    if (body.includes('Unsupported Authentication') || body.includes('invalid_grant')) {
      return {
        type: 'refresh-token',
        value: 'X authentication has expired, please reconnect your account',
      };
    }

    // twitter-api-v2 throws ApiResponseError with code=401 when the access token
    // is expired or revoked. This path bypasses social.abstract.ts:fetch() (which
    // already handles HTTP 401), so we must handle it here explicitly.
    if (
      body.includes('"code":401') ||
      body.includes('Request failed with code 401')
    ) {
      return {
        type: 'refresh-token',
        value: 'X authentication has expired, please reconnect your account',
      };
    }

    if (body.includes('"code":503') || body.includes('Service Unavailable') || body.includes('ECONNRESET') || body.includes('ETIMEDOUT') || body.includes('TIMEOUT')) {
      return {
        type: 'retry',
        value: 'X API or network is temporarily unavailable, will retry',
      };
    }
    if (body.includes('"code":429') || body.includes('Too Many Requests')) {
      return {
        type: 'retry',
        value: 'X API rate limited (429), will retry',
      };
    }
    if (body.includes('"code":500') || body.includes('Internal Server Error')) {
      return {
        type: 'retry',
        value: 'X API internal error (500), will retry',
      };
    }
    if (body.includes('"status":403') || body.includes('You are not permitted to perform this action')) {
      // 403 covers many distinct X API sub-errors — give a more accurate message.
      if (body.includes('"code":453') || body.includes('access to a subset')) {
        return {
          type: 'bad-body',
          value: 'X API access level too low (error 453). Your X app is on the Free tier which has very limited posting quotas. Upgrade your X developer plan to post.',
        };
      }
      if (body.includes('"code":261') || body.includes('cannot perform write actions')) {
        return {
          type: 'bad-body',
          value: 'X app does not have write permission (error 261). Enable "Read and Write" access in your X developer portal app settings, then regenerate tokens.',
        };
      }
      if (body.includes('"code":326') || body.includes('temporarily locked')) {
        return {
          type: 'bad-body',
          value: 'This X account is temporarily locked by X\'s spam protection (error 326). Log into Twitter.com and follow the unlock steps.',
        };
      }
      if (body.includes('"code":220') || body.includes('credentials do not allow')) {
        return {
          type: 'refresh-token',
          value: 'X token does not have write permission. Please reconnect your X account with tweet.write scope.',
        };
      }
      if (
        body.includes('not allowed to create a reply') ||
        body.includes('not-authorized-for-resource') ||
        body.includes('have not been mentioned or otherwise engaged')
      ) {
        return {
          type: 'bad-body',
          // X returns "...not been mentioned or otherwise engaged by the author...",
          // but that wording is misleading: on limited / Pay-Per-Use X API access
          // tiers, replying to OTHER users' tweets is blocked regardless of follow or
          // engagement status (verified — mutual-follow + prior replies still 403).
          // Manual replies in the browser are unaffected. The only fix is upgrading
          // the X API plan (Basic/Pro); it cannot be bypassed in code.
          value: 'X rejected this reply (403). Your X API access tier (Free / Pay-Per-Use) blocks replying to other users\' tweets via API — following the author or having prior engagement does NOT lift this, and it cannot be bypassed in code. Manual replies in the browser still work. Upgrade the X API plan (Basic/Pro) to reply via API.',
        };
      }
      return {
        type: 'bad-body',
        value: 'X rejected this post (403 Forbidden). This may be a permission issue with your X account or app, or the content triggered X\'s spam filter.',
      };
    }
    if (body.includes('usage-capped')) {
      return {
        type: 'bad-body',
        value: 'Posting failed - capped reached. Please try again later',
      };
    }
    if (body.includes('duplicate-rules')) {
      return {
        type: 'bad-body',
        value:
          'You have already posted this post, please wait before posting again',
      };
    }
    if (body.includes('The Tweet contains an invalid URL.')) {
      return {
        type: 'bad-body',
        value: 'The Tweet contains a URL that is not allowed on X',
      };
    }
    if (
      body.includes(
        'This user is not allowed to post a video longer than 2 minutes'
      )
    ) {
      return {
        type: 'bad-body',
        value:
          'The video you are trying to post is longer than 2 minutes, which is not allowed for this account',
      };
    }
    return undefined;
  }

  @Plug({
    identifier: 'x-autoRepostPost',
    title: 'Auto Repost Posts',
    disabled: !!process.env.DISABLE_X_ANALYTICS,
    description:
      'When a post reached a certain number of likes, repost it to increase engagement (1 week old posts)',
    runEveryMilliseconds: 21600000,
    totalRuns: 3,
    fields: [
      {
        name: 'likesAmount',
        type: 'number',
        placeholder: 'Amount of likes',
        description: 'The amount of likes to trigger the repost',
        validation: /^\d+$/,
      },
    ],
  })
  async autoRepostPost(
    integration: Integration,
    id: string,
    fields: { likesAmount: string }
  ) {
    const client = this.buildClient(integration.token);

    const likedByRepost = await client.v2.tweetLikedBy(id);
    recordApiUsage(
      'x',
      X_USAGE.LIKE_READ,
      likedByRepost.meta?.result_count ?? 0
    );
    if (likedByRepost.meta.result_count >= +fields.likesAmount) {
      await timer(2000);
      await client.v2.retweet(integration.internalId, id);
      recordApiUsage('x', X_USAGE.USER_INTERACTION_CREATE, 1); // retweet write
      return true;
    }

    return false;
  }

  @PostPlug({
    identifier: 'x-repost-post-users',
    title: 'Add Re-posters',
    description: 'Add accounts to repost your post',
    pickIntegration: ['x'],
    fields: [],
  })
  async repostPostUsers(
    integration: Integration,
    originalIntegration: Integration,
    postId: string,
    information: any
  ) {
    const client = this.buildClient(integration.token);

    let userId: string;
    try {
      const { id } = await this._getUserInfo(client);
      userId = id;
    } catch {
      return;
    }

    try {
      await client.v2.retweet(userId, postId);
      recordApiUsage('x', X_USAGE.USER_INTERACTION_CREATE, 1); // retweet write
    } catch (err) {
      /** nothing **/
    }
  }

  @Plug({
    identifier: 'x-autoPlugPost',
    title: 'Auto plug post',
    disabled: !!process.env.DISABLE_X_ANALYTICS,
    description:
      'When a post reached a certain number of likes, add another post to it so you followers get a notification about your promotion',
    runEveryMilliseconds: 21600000,
    totalRuns: 3,
    fields: [
      {
        name: 'likesAmount',
        type: 'number',
        placeholder: 'Amount of likes',
        description: 'The amount of likes to trigger the repost',
        validation: /^\d+$/,
      },
      {
        name: 'post',
        type: 'richtext',
        placeholder: 'Post to plug',
        description: 'Message content to plug',
        validation: /^[\s\S]{3,}$/g,
      },
    ],
  })
  async autoPlugPost(
    integration: Integration,
    id: string,
    fields: { likesAmount: string; post: string }
  ) {
    const client = this.buildClient(integration.token);

    const likedByPlug = await client.v2.tweetLikedBy(id);
    recordApiUsage(
      'x',
      X_USAGE.LIKE_READ,
      likedByPlug.meta?.result_count ?? 0
    );
    if (likedByPlug.meta.result_count >= +fields.likesAmount) {
      await timer(2000);

      await client.v2.tweet({
        text: stripHtmlValidation('normal', fields.post, true),
        reply: { in_reply_to_tweet_id: id },
      });
      // Auto-plug reply: normal Post Create (URL-aware tier).
      recordApiUsage(
        'x',
        /https?:\/\//i.test(fields.post) ? X_USAGE.POST_CREATE_URL : X_USAGE.POST_CREATE,
        1
      );
      return true;
    }

    return false;
  }


  async generateAuthUrl() {
    const client = new TwitterApi({
      clientId: process.env.X_CLIENT_ID!,
      clientSecret: process.env.X_CLIENT_SECRET!,
    }, xClientSettings());

    const { url, codeVerifier, state } = client.generateOAuth2AuthLink(
      (process.env.X_URL || oauthCallbackOrigin()) +
        `/integrations/social/x`,
      {
        scope: this.scopes as any,
      }
    );

    return {
      url,
      codeVerifier,
      state,
    };
  }

  async authenticate(params: { code: string; codeVerifier: string }) {
    const { code, codeVerifier } = params;

    const client = new TwitterApi({
      clientId: process.env.X_CLIENT_ID!,
      clientSecret: process.env.X_CLIENT_SECRET!,
    }, xClientSettings());

    let accessToken: string;
    let refreshToken: string;
    let expiresIn: number;
    try {
      const {
        accessToken: acc,
        refreshToken: ref,
        expiresIn: exp,
      } = await client.loginWithOAuth2({
        code,
        codeVerifier,
        redirectUri:
          (process.env.X_URL || oauthCallbackOrigin()) +
          `/integrations/social/x`,
      });
      accessToken = acc;
      expiresIn = exp;
      if (!ref) {
        return 'X did not return a refresh token. Ensure the offline.access scope is enabled in your X app settings.';
      }
      refreshToken = ref;
    } catch (err: any) {
      // twitter-api-v2 raises `ApiRequestError` (type='request') when the token
      // POST to api.twitter.com fails at the transport layer — no HTTP response
      // is ever received, so `code`/`status`/`data` are all empty and `message`
      // is the useless constant "Request failed.". The real cause (ETIMEDOUT /
      // ECONNRESET / ENETUNREACH / proxy not applied) lives on `err.requestError`.
      // `ApiResponseError` (type='response') instead carries X's HTTP status in
      // `code` and the parsed body in `data`. Log both shapes so we can tell a
      // network failure apart from a scope/credential rejection.
      const requestError = err?.requestError
        ? {
            message: err.requestError.message,
            code: err.requestError.code,
            errno: err.requestError.errno,
            syscall: err.requestError.syscall,
            address: err.requestError.address,
            port: err.requestError.port,
          }
        : undefined;
      console.error('[x] OAuth 2.0 login failed', {
        type: err?.type,
        code: err?.code,
        status: err?.status,
        message: err?.message,
        data: err?.data,
        requestError,
      });
      return `X authentication failed: ${
        err?.data?.detail ||
        err?.requestError?.message ||
        err?.message ||
        'Service temporarily unavailable. Please try again.'
      }`;
    }

    const newClient = new TwitterApi(accessToken, xClientSettings());
    const { username, verified, verified_type, profile_image_url, name, id } =
      await this._getUserInfo(newClient);

    return {
      id: String(id),
      accessToken,
      name,
      refreshToken,
      expiresIn,
      picture: profile_image_url || '',
      username,
      additionalSettings: [xVerificationSetting(verified, verified_type)],
    };
  }

  private async getClient(accessToken: string) {
    return this.buildClient(accessToken);
  }

  @Tool({
    description: 'Fetch tweet details by URL',
    dataSchema: [{ key: 'url', type: 'string', description: 'Tweet URL' }],
  })
  async fetchTweet(accessToken: string, data: { url: string }) {
    const tweetId = data.url?.split('/status/')?.pop()?.split('?')[0];
    if (!tweetId) {
      return null;
    }

    const client = await this.getClient(accessToken);
    try {
      const tweet = await client.v2.singleTweet(tweetId, {
        'tweet.fields': ['text', 'created_at', 'public_metrics', 'author_id', 'attachments'],
        expansions: ['author_id', 'attachments.media_keys'],
        'user.fields': ['name', 'username', 'profile_image_url'],
        'media.fields': ['url', 'preview_image_url', 'type'],
      });

      if (tweet?.data?.id) recordApiUsage('x', X_USAGE.POSTS_READ, 1);
      const author = tweet.includes?.users?.[0];
      const media = tweet.includes?.media?.map((m: any) => ({
        type: m.type,
        url: m.url || m.preview_image_url,
      })).filter((m: any) => m.url) || [];

      return {
        id: tweet.data.id,
        text: tweet.data.text,
        createdAt: tweet.data.created_at,
        metrics: tweet.data.public_metrics,
        author: author
          ? {
              name: author.name,
              username: author.username,
              profileImageUrl: author.profile_image_url,
            }
          : null,
        media,
      };
    } catch (err: any) {
      console.warn(`[x] fetchTweet failed for ${tweetId}:`, err?.message || err);
      return null;
    }
  }

  // v2.me() can be unstable; fallback to v1.1 verifyCredentials
  async getSendActor(integration: Integration, signal?: AbortSignal) {
    const client = this.buildClient(integration.token, signal);
    const actor = await this._getUserInfo(client);
    return { id: actor.id, idNamespace: 'x.rest_id' };
  }

  private async _getUserInfo(client: TwitterApi): Promise<{
    id: string;
    username: string;
    verified: boolean;
    verified_type: string | null;
    profile_image_url: string;
    name: string;
  }> {
    let result: Awaited<ReturnType<typeof client.v2.me>>;
    try {
      result = await client.v2.me({
        'user.fields': [
          'username',
          'verified',
          'verified_type',
          'profile_image_url',
          'name',
        ],
      });
    } catch (err: any) {
      const status = err?.code || err?.data?.status || err?.status;
      if (status === 403) {
        if (this._isUserSuspendedError(err)) {
          throw new Error(
            'This X account is suspended. Please restore the account on X before connecting.'
          );
        }
        throw new Error(
          'X API returned 403 when fetching user info. ' +
          'Please ensure your X app has "users.read" scope enabled and OAuth 2.0 User Authentication is configured in the X Developer Portal.'
        );
      }
      // CRITICAL: 401 means the access token is expired/revoked. We MUST throw
      // RefreshToken (not the raw ApiResponseError) so the workflow's reactive
      // refresh path triggers — otherwise the workflow retries the SAME expired
      // token 5 times then writes "Request failed with code 401" as a useless
      // Post.error message. Mirrors the pattern already in use at line ~1501
      // (lookupUser) and the runInConcurrent → handleErrors path (which catches
      // this via the "Request failed with code 401" string match).
      if (status === 401) {
        throw new RefreshToken(
          this.identifier,
          JSON.stringify({
            message: err?.message,
            code: err?.code,
            data: err?.data,
            errors: err?.errors,
          }),
          '',
          'X authentication has expired, please reconnect your account'
        );
      }
      throw err;
    }
    const { data } = result;
    const verifiedType = typeof data.verified_type === 'string' && data.verified_type
      ? data.verified_type : null;
    // GET /2/users/me is NOT an owned-read endpoint (owned reads are the
    // /2/users/{id}/* collection endpoints) → always a User read.
    recordApiUsage('x', X_USAGE.USER_READ, 1);
    return {
      id: data.id,
      username: data.username,
      verified: ['blue', 'business', 'government'].includes(verifiedType ?? '') || !!data.verified,
      verified_type: verifiedType,
      profile_image_url: data.profile_image_url!,
      name: data.name,
    };
  }

  /**
   * Search user's recent tweets (last 24h) for content matching the given text.
   * Used for idempotency: detect tweets that were posted successfully on X but
   * not recorded by Postiz (e.g. network timeout after X accepted the request).
   * Comparison strips t.co URLs since X auto-shortens all links.
   */
  private async _findExistingTweet(
    client: TwitterApi,
    userId: string,
    text: string
  ): Promise<{ id: string } | null> {
    try {
      const since = dayjs().subtract(24, 'hour').toISOString();
      const until = dayjs().toISOString();
      const tweets = await client.v2.userTimeline(userId, {
        'tweet.fields': ['id', 'text'],
        exclude: ['replies', 'retweets'],
        start_time: since,
        end_time: until,
        max_results: 20,
      });
      // Reading this account's own timeline → owned-read when it's the app owner.
      recordApiUsage(
        'x',
        isXAppOwner(userId) ? X_USAGE.OWNED_READ : X_USAGE.POSTS_READ,
        tweets.data?.data?.length ?? 0
      );
      if (!tweets.data?.data?.length) return null;

      const normalize = (s: string) =>
        s.replace(/https?:\/\/t\.co\/\S+/g, '').replace(/\s+/g, ' ').trim();
      const needle = normalize(text);
      if (!needle) return null;

      const match = tweets.data.data.find(
        (t) => normalize(t.text) === needle
      );
      return match ? { id: match.id } : null;
    } catch (err) {
      console.warn('[x] _findExistingTweet failed, skipping duplicate check:', (err as Error)?.message || err);
      return null;
    }
  }

  /**
   * Sync X's verification flag and type to the integration's additionalSettings.
   * Only updates the database when the value has actually changed.
   */
  private async _syncVerifiedStatus(
    integration: Integration,
    verified: boolean,
    verifiedType: string | null
  ): Promise<void> {
    // Read fresh from DB to avoid overwriting account:* entries written by
    // updateAccountMetrics (which runs on a separate schedule). Using the
    // in-memory integration object here would cause a last-write-wins race.
    const fresh = await XProvider._prisma.integration.findUnique({
      where: { id: integration.id },
      select: { additionalSettings: true },
    });
    if (!fresh) return;

    const current = parseAdditionalSettings(fresh.additionalSettings);
    const verifiedSetting = current.find((s) => s.title === 'Verified');
    const storedType = verifiedSetting && 'verified_type' in verifiedSetting
      ? verifiedSetting.verified_type : null;
    if (verifiedSetting?.value === verified && storedType === verifiedType) return;

    const newSettingsJson = mergeAdditionalSettings(fresh.additionalSettings, [
      xVerificationSetting(verified, verifiedType),
    ]);

    await XProvider._prisma.integration.update({
      where: { id: integration.id },
      data: { additionalSettings: newSettingsJson },
    });
  }

  private static readonly RATE_LIMIT_KEY = 'x:tweets:rate-limit-reset';

  private async _isRateLimited(): Promise<boolean> {
    const resetStr = await ioRedis.get(XProvider.RATE_LIMIT_KEY);
    if (!resetStr) return false;
    return Math.floor(Date.now() / 1000) < Number(resetStr);
  }

  private async _setRateLimited(resetEpoch: number): Promise<void> {
    const ttl = Math.max(resetEpoch - Math.floor(Date.now() / 1000), 60);
    await ioRedis.set(XProvider.RATE_LIMIT_KEY, String(resetEpoch), 'EX', ttl);
  }

  /**
   * Identify the X-side "this user account is suspended" 403 error. Tokens
   * remain valid in this state — when the platform reinstates the account, the
   * very next API call will start succeeding again with the same token. We
   * MUST NOT route this through `refreshNeeded`, which would force the user to
   * re-authenticate unnecessarily and freeze their scheduled queue.
   */
  // Extract only the useful fields from a twitter-api-v2 error so logs don't dump
  // axios/socket internals (which contain TLS cert bytes and circular refs).
  private formatTweetError(e: any) {
    return {
      code: e?.code,
      status: e?.data?.status ?? e?.status,
      title: e?.data?.title,
      detail: e?.data?.detail,
      type: e?.data?.type,
      errors: e?.data?.errors,
      message: e?.message,
      rateLimitRemaining: e?.rateLimit?.remaining,
      rateLimitReset: e?.rateLimit?.reset,
    };
  }

  private _isUserSuspendedError(err: any): boolean {
    if (!err || err.code !== 403) return false;
    const type =
      typeof err?.data?.type === 'string' ? err.data.type : '';
    if (type.includes('user-suspended') || type.includes('app-suspended')) {
      return true;
    }
    const detail =
      typeof err?.data?.detail === 'string' ? err.data.detail : '';
    if (detail.toLowerCase().includes('user used for authentication is suspended')) {
      return true;
    }
    return false;
  }

  /**
   * Notify the organisation that owns this integration that their X account has
   * been suspended by X. Deduped via Redis NX EX so cron retries do not spam the
   * inbox: at most one notification per cooldown window (default 24h, override
   * via X_SUSPENDED_NOTIFY_COOLDOWN_SECONDS).
   *
   * The Redis key auto-expires, so no manual clearing is required when the
   * platform reinstates the account — the next suspension event after the
   * cooldown elapses will simply notify again.
   *
   * Failures here must never break the caller (analytics / posting). Wrap and
   * swallow.
   */
  private async _notifyXSuspendedOnce(integrationId: string): Promise<void> {
    try {
      const cooldownSeconds = parseInt(
        process.env.X_SUSPENDED_NOTIFY_COOLDOWN_SECONDS || '86400',
        10
      );
      await notifyOncePerCooldown({
        provider: 'x',
        event: 'suspended',
        subjectId: integrationId,
        cooldownSeconds: Number.isFinite(cooldownSeconds)
          ? cooldownSeconds
          : 86400,
        notify: async () => {
          const integration = await XProvider._prisma.integration.findUnique({
            where: { id: integrationId },
            select: { id: true, name: true, organizationId: true },
          });
          if (!integration) return;

          const content =
            `Your X account "${integration.name}" has been suspended by X. ` +
            `Scheduled posts and analytics will keep failing until X reinstates the account. ` +
            `Please appeal at <a href="https://help.x.com/en/managing-your-account/suspended-x-accounts" target="_blank" rel="noopener noreferrer">help.x.com</a>. ` +
            `Postiz will resume automatically once your account is reinstated — no need to re-authorize.`;

          await XProvider._prisma.notifications.create({
            data: {
              organizationId: integration.organizationId,
              content,
            },
          });

          console.warn(
            `[x] Notified suspended account: integration=${integrationId} org=${integration.organizationId}`
          );
        },
      });
    } catch (err: any) {
      console.warn(
        `[x] Failed to send suspended notification for integration=${integrationId}: ${
          err?.message || err
        }`
      );
    }
  }

  /**
   * Synchronous wrapper around `_notifyXSuspendedOnce` that GUARANTEES no
   * exception ever escapes into the caller, regardless of failure mode:
   *   - Async rejections inside `_notifyXSuspendedOnce` → already caught by its
   *     own try/catch, but we add `.catch` here as an extra safety net.
   *   - Synchronous TypeError (e.g. method missing in some test/build edge
   *     case) → caught by the outer try/catch.
   *
   * Use this from every X API catch block. The notification fix MUST never
   * affect existing functionality, even in pathological failure modes.
   */
  private _safeFireSuspendedNotification(integrationId: string): void {
    try {
      this._notifyXSuspendedOnce(integrationId).catch((err: any) => {
        console.warn(
          `[x] suspended notification swallowed for integration=${integrationId}: ${
            err?.message || err
          }`
        );
      });
    } catch (err: any) {
      console.warn(
        `[x] suspended notification dispatcher failed for integration=${integrationId}: ${
          err?.message || err
        }`
      );
    }
  }

  private async uploadMedia(
    client: TwitterApi,
    postDetails: PostDetails<any>[]
  ) {
    return (
      await Promise.all(
        postDetails.flatMap((p) =>
          p?.media?.flatMap(async (m) => {
            return {
              id: await this.runInConcurrent(
                async () => {
                  const mediaBuffer = Buffer.from(await readOrFetch(m.path));
                  const mimeType = lookup(m.path) || 'image/jpeg';
                  const isVideo = m.path.toLowerCase().endsWith('.mp4') || mimeType === 'video/mp4';

                  if (isVideo) {
                    return client.v2.uploadMedia(mediaBuffer, {
                      media_type: 'video/mp4',
                      media_category: 'tweet_video' as any,
                    });
                  }

                  const isGif = mimeType === 'image/gif';
                  const sharped = sharp(mediaBuffer, { animated: isGif })
                    .resize({ width: 1000, withoutEnlargement: true });

                  let outputBuffer: Buffer;
                  let category: any = 'tweet_image';
                  let finalMimeType: any = mimeType;

                  if (isGif) {
                    outputBuffer = await sharped.gif().toBuffer();
                    category = 'tweet_gif';
                  } else if (mimeType === 'image/png') {
                    outputBuffer = await sharped.png().toBuffer();
                  } else {
                    outputBuffer = await sharped.jpeg().toBuffer();
                    finalMimeType = 'image/jpeg';
                  }

                  return client.v2.uploadMedia(outputBuffer, {
                    media_type: finalMimeType,
                    media_category: category,
                  });
                },
                true
              ),
              postId: p.id,
            };
          })
        )
      )
    ).reduce((acc, val) => {
      if (!val?.id || (typeof val.id === 'object' && (val.id as any).err)) {
        return acc;
      }

      acc[val.postId] = acc[val.postId] || [];
      acc[val.postId].push(val.id);

      return acc;
    }, {} as Record<string, string[]>);
  }

  async post(
    id: string,
    accessToken: string,
    postDetails: PostDetails<{
      active_thread_finisher: boolean;
      thread_finisher: string;
      community?: string;
      quote_tweet_url?: string;
      reply_to_tweet_id?: string;
      who_can_reply_post:
        | 'everyone'
        | 'following'
        | 'mentionedUsers'
        | 'subscribers'
        | 'verified';
    }>[],
    integration: Integration
  ): Promise<PostResponse[]> {
    const client = await this.getClient(accessToken);
    const { id: userId, username, verified, verified_type } = await this._getUserInfo(client);

    const limit = this.maxLength(verified);
    const [firstPost] = postDetails;

    const currentWeight = weightedLength(firstPost.message);
    if (currentWeight > limit) {
      throw new Error(
        `X_CHARACTER_LIMIT_EXCEEDED: Your post is ${currentWeight} weighted characters, but the limit is ${limit}.`
      );
    }

    // Best-effort sync — do not block posting if this fails
    this._syncVerifiedStatus(integration, verified, verified_type).catch((err) =>
      console.warn('[x] Failed to sync verified status:', err?.message || err)
    );

    // upload media for the first post
    const uploadAll = await this.uploadMedia(client, [firstPost]);

    const media_ids = (uploadAll[firstPost.id] || []).filter((f) => f);

    // Quote tweet handling. Two modes, controlled by env var X_QUOTE_TWEET_APPEND_URL:
    //   - Default (native): pass quote_tweet_id to v2.tweet — produces a real native quote
    //     tweet (counts toward quote_count, appears in the quote timeline). May return 403
    //     on restricted API tiers (e.g. Pay Per Use).
    //   - Fallback (X_QUOTE_TWEET_APPEND_URL=true): append the quote URL to the message text
    //     and let X auto-render it as a quote card. Works on all tiers but is not a true
    //     native quote (does not increment the source tweet's quote_count).
    //
    // Hard constraint from X's OpenAPI spec (TweetCreateRequest schema): `quote_tweet_id` is
    // **mutually exclusive** with `media`, `poll`, and `card_uri`. So when the post has any
    // attached media we MUST skip native mode and fall back to URL append, otherwise the
    // request will be rejected with 400.
    //
    // Query params (e.g. ?s=20) are stripped because they prevent X from rendering the card
    // in URL-append mode and are irrelevant to the parsed tweet id in native mode.
    const rawQuoteUrl = firstPost?.settings?.quote_tweet_url?.split('?')[0];
    const appendQuoteUrlMode =
      String(process.env.X_QUOTE_TWEET_APPEND_URL || '').toLowerCase() === 'true';
    const hasMedia = media_ids.length > 0;
    // Capture the original message *before* any mutation, so messageWithQuoteUrl below is
    // always derivable from the unmodified text regardless of which branch ran.
    const originalMessage = firstPost.message;
    let quoteTweetId: string | undefined;
    if (rawQuoteUrl) {
      const forceUrlAppend = appendQuoteUrlMode || hasMedia;
      if (forceUrlAppend) {
        firstPost.message = originalMessage
          ? `${originalMessage}\n${rawQuoteUrl}`
          : rawQuoteUrl;
      } else {
        const match = rawQuoteUrl.match(/\/status\/(\d+)/);
        if (match) {
          quoteTweetId = match[1];
        } else {
          // Could not parse a tweet id — degrade to URL append so the user still gets a card.
          console.warn(
            `[x] Could not parse tweet id from quote_tweet_url "${rawQuoteUrl}", falling back to URL append`
          );
          firstPost.message = originalMessage
            ? `${originalMessage}\n${rawQuoteUrl}`
            : rawQuoteUrl;
        }
      }
      // Observability: log which quote-tweet mode was selected for this post. This is the
      // *initial* mode decision; if v2 native fails it may still degrade via the fallback
      // chain below (those failures are logged separately as warns).
      const reason = hasMedia
        ? ' [forced url-append: post has media (mutually exclusive with quote_tweet_id)]'
        : appendQuoteUrlMode
        ? ' [forced url-append: X_QUOTE_TWEET_APPEND_URL=true]'
        : '';
      console.log(
        `[x] Quote tweet mode for post ${firstPost.id}: ${
          quoteTweetId
            ? `native (quote_tweet_id=${quoteTweetId})`
            : 'url-append'
        }${reason}`
      );
    }

    // Common v2.tweet params shared by every attempt below. Text and quote_tweet_id are
    // applied per-attempt so we can degrade gracefully if a native quote is rejected.
    const commonV2Params = {
      ...(!firstPost?.settings?.who_can_reply_post ||
      firstPost?.settings?.who_can_reply_post === 'everyone'
        ? {}
        : {
            reply_settings: firstPost?.settings?.who_can_reply_post,
          }),
      ...(firstPost?.settings?.community
        ? {
            share_with_followers: true,
            community_id:
              firstPost?.settings?.community?.split('/').pop() || '',
          }
        : {}),
      ...(media_ids.length ? { media: { media_ids } } : {}),
      // Engage replies: attach reply context when replying to a specific tweet
      ...(firstPost?.settings?.reply_to_tweet_id
        ? { reply: { in_reply_to_tweet_id: firstPost.settings.reply_to_tweet_id } }
        : {}),
    };
    // Derived from originalMessage (not firstPost.message) so it stays correct even if a
    // branch above already mutated firstPost.message in URL-append mode.
    const messageWithQuoteUrl =
      rawQuoteUrl
        ? originalMessage
          ? `${originalMessage}\n${rawQuoteUrl}`
          : rawQuoteUrl
        : originalMessage;

    let tweetId: string;
    // Cost tier: X bills "Post: Create with URL" higher than a plain create. By
    // return time firstPost.message already reflects URL-append mode (mutated
    // above); the native-quote path keeps the original text (no URL entity).
    let postedHadUrl = /https?:\/\//i.test(firstPost.message);
    try {
      // @ts-ignore
      const { data }: { data: { id: string } } = await this.runInConcurrent(
        async () => {
          try {
            // @ts-ignore
            return await controlledSubmit(() => client.v2.tweet({
              ...commonV2Params,
              text: firstPost.message,
              ...(quoteTweetId ? { quote_tweet_id: quoteTweetId } : {}),
            }));
          } catch (tweetErr: any) {
            // Log the original twitter-api-v2 error here before runInConcurrent wraps it,
            // because formatTweetError in the outer catch receives an ApplicationFailure
            // (not the raw API error object) and loses the structured fields.
            console.error(
              `[x] v2.tweet raw error for post ${firstPost.id}:`,
              this.formatTweetError(tweetErr)
            );
            // --- 403 idempotency fallback: check if the tweet already exists on X ---
            const is403 = tweetErr?.code === 403 || tweetErr?.data?.status === 403
              || String(tweetErr?.message || '').includes('403');
            if (is403 && !currentSendContext()) {
              const existing = await this._findExistingTweet(client, userId, firstPost.message);
              if (existing) {
                console.log(`[x] 403 on v2.tweet but found existing tweet ${existing.id} — treating as success`);
                return { data: { id: existing.id } };
              }
            }
            throw tweetErr;
          }
        }
      );
      tweetId = data.id;
    } catch (err: any) {
      // Intermediate fallback: if we attempted a native quote (quote_tweet_id) and v2 failed,
      // retry v2 *without* quote_tweet_id and append the URL to the text instead. This keeps
      // community_id / reply_settings intact for restricted-tier users (e.g. Pay Per Use).
      if (quoteTweetId && rawQuoteUrl && !currentSendContext()) {
        console.warn(
          `[x] v2.tweet with quote_tweet_id=${quoteTweetId} failed for post ${firstPost.id}, retrying v2 with URL-append fallback. Original error:`,
          this.formatTweetError(err)
        );
        try {
          // @ts-ignore
          const { data }: { data: { id: string } } = await client.v2.tweet({
            ...commonV2Params,
            text: messageWithQuoteUrl,
          });
          tweetId = data.id;
          postedHadUrl = true; // URL-append fallback always carries the quote URL
        } catch (retryErr: any) {
          console.error(
            `[x] v2 URL-append retry also failed for post ${firstPost.id}. Error:`,
            this.formatTweetError(retryErr)
          );
          if (this._isUserSuspendedError(err) || this._isUserSuspendedError(retryErr)) {
            this._safeFireSuspendedNotification(integration.id);
          }
          throw retryErr;
        }
      } else {
        console.error(
          `[x] v2.tweet failed for post ${firstPost.id}. Error:`,
          this.formatTweetError(err)
        );
        if (this._isUserSuspendedError(err)) {
          this._safeFireSuspendedNotification(integration.id);
        }
        throw err;
      }
    }

    // Write cost telemetry: one Create request (per-request billing).
    recordApiUsage(
      'x',
      postedHadUrl ? X_USAGE.POST_CREATE_URL : X_USAGE.POST_CREATE,
      1
    );

    return [
      {
        postId: tweetId,
        id: firstPost.id,
        releaseURL: `https://twitter.com/${username}/status/${tweetId}`,
        status: 'posted',
      },
    ];
  }

  async comment(
    id: string,
    postId: string,
    lastCommentId: string | undefined,
    accessToken: string,
    postDetails: PostDetails<{
      active_thread_finisher: boolean;
      thread_finisher: string;
    }>[],
    integration: Integration
  ): Promise<PostResponse[]> {
    const client = await this.getClient(accessToken);
    const { username, verified, verified_type } = await this._getUserInfo(client);

    const limit = this.maxLength(verified);
    const [commentPost] = postDetails;

    const currentWeight = weightedLength(commentPost.message);
    if (currentWeight > limit) {
      throw new Error(
        `X_CHARACTER_LIMIT_EXCEEDED: Your comment is ${currentWeight} weighted characters, but the limit is ${limit}.`
      );
    }

    // Best-effort sync — do not block posting if this fails
    this._syncVerifiedStatus(integration, verified, verified_type).catch((err) =>
      console.warn('[x] Failed to sync verified status:', err?.message || err)
    );

    // upload media for the comment
    const uploadAll = await this.uploadMedia(client, [commentPost]);

    const media_ids = (uploadAll[commentPost.id] || []).filter((f) => f);

    const replyToId = lastCommentId || postId;

    let tweetId: string;
    try {
      // @ts-ignore
      const { data }: { data: { id: string } } = await this.runInConcurrent(
        async () =>
          // @ts-ignore
          controlledSubmit(() => client.v2.tweet({
            text: commentPost.message,
            ...(media_ids.length ? { media: { media_ids } } : {}),
            reply: { in_reply_to_tweet_id: replyToId },
          }))
      );
      tweetId = data.id;
    } catch (err: any) {
      console.error('[x] v2.tweet (comment) failed:', this.formatTweetError(err));
      throw err;
    }

    // Write cost telemetry: a reply is a normal Post Create (not "summoned");
    // a link in the text bumps it to the higher with-URL tier.
    recordApiUsage(
      'x',
      /https?:\/\//i.test(commentPost.message)
        ? X_USAGE.POST_CREATE_URL
        : X_USAGE.POST_CREATE,
      1
    );

    return [
      {
        postId: tweetId,
        id: commentPost.id,
        releaseURL: `https://twitter.com/${username}/status/${tweetId}`,
        status: 'posted',
      },
    ];
  }

  private loadAllTweets = async (
    client: TwitterApi,
    id: string,
    until: string,
    since: string,
    token = ''
  ): Promise<TweetV2[]> => {
    const tweets = await client.v2.userTimeline(id, {
      'tweet.fields': ['id'],
      'user.fields': [],
      'poll.fields': [],
      'place.fields': [],
      'media.fields': [],
      exclude: ['replies', 'retweets'],
      start_time: since,
      end_time: until,
      max_results: 100,
      ...(token ? { pagination_token: token } : {}),
    });
    // Own-timeline read → owned-read when `id` is the app owner.
    recordApiUsage(
      'x',
      isXAppOwner(id) ? X_USAGE.OWNED_READ : X_USAGE.POSTS_READ,
      tweets.data?.data?.length ?? 0
    );

    return [
      ...tweets.data.data,
      ...(tweets.data.data.length === 100
        ? await this.loadAllTweets(
            client,
            id,
            until,
            since,
            tweets.meta.next_token
          )
        : []),
    ];
  };

  async analytics(
    id: string,
    accessToken: string,
    date: number
  ): Promise<AnalyticsData[]> {
    if (process.env.DISABLE_X_ANALYTICS) {
      return [];
    }

    if (await this._isRateLimited()) {
      return [];
    }

    const until = dayjs().endOf('day');
    const since = dayjs().subtract(date, 'day');

    const client = this.buildClient(accessToken);

    try {
      const tweets = uniqBy(
        await this.loadAllTweets(
          client,
          id,
          until.format('YYYY-MM-DDTHH:mm:ssZ'),
          since.format('YYYY-MM-DDTHH:mm:ssZ')
        ),
        (p) => p.id
      );

      if (tweets.length === 0) {
        return [];
      }

      const data = await client.v2.tweets(
        tweets.map((p) => p.id),
        {
          'tweet.fields': ['public_metrics'],
        }
      );
      // GET /2/tweets is not an owned-read endpoint → always Posts read.
      recordApiUsage('x', X_USAGE.POSTS_READ, data.data?.length ?? 0);

      const metrics = data.data.reduce(
        (all, current) => {
          all.impression_count =
            (all.impression_count || 0) +
            +current.public_metrics.impression_count;
          all.bookmark_count =
            (all.bookmark_count || 0) + +current.public_metrics.bookmark_count;
          all.like_count =
            (all.like_count || 0) + +current.public_metrics.like_count;
          all.quote_count =
            (all.quote_count || 0) + +current.public_metrics.quote_count;
          all.reply_count =
            (all.reply_count || 0) + +current.public_metrics.reply_count;
          all.retweet_count =
            (all.retweet_count || 0) + +current.public_metrics.retweet_count;

          return all;
        },
        {
          impression_count: 0,
          bookmark_count: 0,
          like_count: 0,
          quote_count: 0,
          reply_count: 0,
          retweet_count: 0,
        }
      );

      return Object.entries(metrics).map(([key, value]) => ({
        label: key.replace('_count', '').replace('_', ' ').toUpperCase(),
        percentageChange: 5,
        data: [
          {
            total: String(0),
            date: since.format('YYYY-MM-DD'),
          },
          {
            total: String(value),
            date: until.format('YYYY-MM-DD'),
          },
        ],
      }));
    } catch (err: any) {
      if (err?.code === 429 || err?.rateLimit) {
        if (err?.rateLimit?.reset) {
          await this._setRateLimited(err.rateLimit.reset);
        }
        console.warn(
          `X API rate limited for analytics, reset at ${err?.rateLimit?.reset || 'unknown'}`
        );
      } else {
        console.error('[x] analytics() error:', this.formatTweetError(err));
      }
    }
    return [];
  }

  async postAnalytics(
    integrationId: string,
    accessToken: string,
    postId: string,
    date: number
  ): Promise<AnalyticsData[]> {
    // Three distinct reasons postAnalytics returns an empty result — logged so
    // callers (e.g. engage-sync-metrics) can tell "empty" apart from a silent
    // disable/rate-limit short-circuit without reading code.
    if (process.env.DISABLE_X_ANALYTICS) {
      console.log(`[x] postAnalytics ${postId} empty: DISABLE_X_ANALYTICS is set`);
      return [];
    }

    if (await this._isRateLimited()) {
      const resetStr = await ioRedis.get(XProvider.RATE_LIMIT_KEY);
      console.warn(
        `[x] postAnalytics ${postId} empty: rate-limited short-circuit ` +
          `(reset epoch ${resetStr ?? 'unknown'})`
      );
      return [];
    }

    const today = dayjs().format('YYYY-MM-DD');

    const client = await this.getClient(accessToken);

    try {
      // Fetch the specific tweet with public metrics
      const tweet = await client.v2.singleTweet(postId, {
        'tweet.fields': ['public_metrics', 'created_at'],
      });
      // GET /2/tweets/{id} is not an owned-read endpoint → always Posts read.
      if (tweet?.data?.id) recordApiUsage('x', X_USAGE.POSTS_READ, 1);

      if (!tweet?.data?.public_metrics) {
        console.warn(
          `[x] postAnalytics ${postId} empty: API returned no public_metrics ` +
            `(deleted / restricted visibility / tier block). ` +
            `errors=${JSON.stringify(tweet?.errors ?? null)}`
        );
        return [];
      }

      return this._buildPublicMetricsAnalytics(tweet.data.public_metrics, today);
    } catch (err: any) {
      if (err?.code === 429 || err?.rateLimit) {
        if (err?.rateLimit?.reset) {
          await this._setRateLimited(err.rateLimit.reset);
        }
        console.log(
          `X API rate limited for post ${postId}, reset at ${err?.rateLimit?.reset || 'unknown'}`
        );
        throw err;
      }
      if (this._isUserSuspendedError(err)) {
        console.warn(
          `[x] post analytics skipped: integration=${integrationId} post=${postId} suspended by platform`
        );
        this._safeFireSuspendedNotification(integrationId);
        return [];
      }
      console.warn(
        `[x] postAnalytics ${postId} empty: unexpected error —`,
        err?.message || err
      );
    }

    return [];
  }

  /**
   * Map an X `public_metrics` object to our AnalyticsData[] shape. All six metrics
   * are emitted unconditionally so no downstream field is ever missing; a metric
   * the API omits defaults to 0 (presence guard — never an estimate). Shared by
   * the user-token `postAnalytics` and the app-only `postAnalyticsAppOnly` paths.
   *
   * Note: impression_count and bookmark_count are part of `public_metrics` and are
   * returned by ANY valid token (including app-only) — they are NOT owner-only.
   */
  private _buildPublicMetricsAnalytics(
    metrics: {
      impression_count?: number;
      like_count?: number;
      retweet_count?: number;
      reply_count?: number;
      quote_count?: number;
      bookmark_count?: number;
    },
    today: string
  ): AnalyticsData[] {
    const num = (v: number | undefined): string => String(v ?? 0);
    return [
      { label: 'Impressions', percentageChange: 0, data: [{ total: num(metrics.impression_count), date: today }] },
      { label: 'Likes',       percentageChange: 0, data: [{ total: num(metrics.like_count),       date: today }] },
      { label: 'Retweets',    percentageChange: 0, data: [{ total: num(metrics.retweet_count),    date: today }] },
      { label: 'Replies',     percentageChange: 0, data: [{ total: num(metrics.reply_count),      date: today }] },
      { label: 'Quotes',      percentageChange: 0, data: [{ total: num(metrics.quote_count),      date: today }] },
      { label: 'Bookmarks',   percentageChange: 0, data: [{ total: num(metrics.bookmark_count),   date: today }] },
    ];
  }

  /**
   * App-only analytics fallback: read a tweet's `public_metrics` with an app-only
   * bearer minted at runtime from X_API_KEY/X_API_SECRET (client_credentials via
   * appLogin) — NO user token required. Used by the engage sync when the reply's
   * own integration token is dead/expired/refreshNeeded. Returns the full metric
   * set (impression + bookmark included; they are public, not owner-only) or [].
   *
   * Caveat: app-only reads share the app's API-tier quota and are subject to the
   * same global rate-limit short-circuit as the user-token path.
   */
  async postAnalyticsAppOnly(postId: string, date: number): Promise<AnalyticsData[]> {
    if (process.env.DISABLE_X_ANALYTICS) {
      console.log(`[x] postAnalyticsAppOnly ${postId} empty: DISABLE_X_ANALYTICS is set`);
      return [];
    }
    if (await this._isRateLimited()) {
      console.warn(`[x] postAnalyticsAppOnly ${postId} empty: rate-limited short-circuit`);
      return [];
    }
    const appKey = process.env.X_API_KEY;
    const appSecret = process.env.X_API_SECRET;
    if (!appKey || !appSecret) {
      console.warn(
        `[x] postAnalyticsAppOnly ${postId} empty: X_API_KEY/X_API_SECRET not configured`
      );
      return [];
    }

    const today = dayjs().format('YYYY-MM-DD');
    try {
      const appClient = await new TwitterApi({ appKey, appSecret }, xClientSettings()).appLogin();
      const tweet = await appClient.v2.singleTweet(postId, {
        'tweet.fields': ['public_metrics', 'created_at'],
      });
      if (tweet?.data?.id) recordApiUsage('x', X_USAGE.POSTS_READ, 1);
      if (!tweet?.data?.public_metrics) {
        console.warn(
          `[x] postAnalyticsAppOnly ${postId} empty: API returned no public_metrics ` +
            `(deleted / restricted / tier block). errors=${JSON.stringify(tweet?.errors ?? null)}`
        );
        return [];
      }
      return this._buildPublicMetricsAnalytics(tweet.data.public_metrics, today);
    } catch (err: any) {
      if (err?.code === 429 || err?.rateLimit) {
        if (err?.rateLimit?.reset) {
          await this._setRateLimited(err.rateLimit.reset);
        }
        console.log(
          `[x] postAnalyticsAppOnly ${postId} rate limited, reset at ${err?.rateLimit?.reset || 'unknown'}`
        );
        return [];
      }
      console.warn(
        `[x] postAnalyticsAppOnly ${postId} empty: unexpected error —`,
        err?.message || err
      );
      return [];
    }
  }

  async accountMetrics(
    integrationId: string,
    accessToken: string
  ): Promise<AccountMetrics | null> {
    if (process.env.DISABLE_X_ANALYTICS) {
      return null;
    }

    if (await this._isRateLimited()) {
      return null;
    }

    const client = await this.getClient(accessToken);

    try {
      const { data } = await client.v2.me({
        'user.fields': ['public_metrics'],
      });
      // GET /2/users/me — User read (not an owned-read endpoint).
      recordApiUsage('x', X_USAGE.USER_READ, 1);

      const metrics = data.public_metrics;
      if (!metrics) {
        return null;
      }

      const result: AccountMetrics = {};
      if (metrics.followers_count !== undefined) result.followers = metrics.followers_count;
      if (metrics.following_count !== undefined) result.following = metrics.following_count;
      if (metrics.tweet_count !== undefined) result.posts = metrics.tweet_count;
      if (metrics.listed_count !== undefined) result.listed = metrics.listed_count;
      return result;
    } catch (err: any) {
      if (err?.code === 429 || err?.rateLimit) {
        if (err?.rateLimit?.reset) {
          await this._setRateLimited(err.rateLimit.reset);
        }
      }
      if (this._isUserSuspendedError(err)) {
        console.warn(
          `[x] account metrics skipped: integration=${integrationId} suspended by platform`
        );
        // fire-and-forget; safe wrapper guarantees no exception escapes
        this._safeFireSuspendedNotification(integrationId);
        return null;
      }
      // 401 = the stored access token is dead (revoked / invalidated), not a
      // transient API error — and `tokenExpiration` can still be in the future,
      // so the caller's proactive refresh never fired and every sweep would keep
      // dumping the same stack. Surface it as RefreshToken (same as
      // `_getUserInfo` above and `fetchUserByUsername` below) so the caller can
      // refresh reactively and, if that fails, flag the integration for
      // reconnect. The status is read the same three ways as those two: missing
      // a 401 here silently reverts to the old behaviour.
      const status = err?.code || err?.data?.status || err?.status;
      if (status === 401) {
        throw new RefreshToken(
          this.identifier,
          JSON.stringify(err?.data || {}),
          '',
          'X token expired'
        );
      }
      console.error('Error fetching X account metrics:', err);
      return null;
    }
  }

  async batchPostAnalytics(
    integrationId: string,
    accessToken: string,
    postIds: string[],
    date: number
  ): Promise<BatchPostAnalyticsResult> {
    if (process.env.DISABLE_X_ANALYTICS || postIds.length === 0) {
      return {};
    }

    if (await this._isRateLimited()) {
      return {};
    }

    const today = dayjs().format('YYYY-MM-DD');

    const client = await this.getClient(accessToken);

    const result: BatchPostAnalyticsResult = {};

    try {
      // X API v2.tweets accepts max 100 IDs per request
      for (let i = 0; i < postIds.length; i += 100) {
        const chunk = postIds.slice(i, i + 100);
        const data = await client.v2.tweets(chunk, {
          'tweet.fields': ['public_metrics'],
        });
        // GET /2/tweets is not an owned-read endpoint → always Posts read.
        recordApiUsage('x', X_USAGE.POSTS_READ, data?.data?.length ?? 0);

        if (!data?.data?.length) continue;
        for (const tweet of data.data) {
          const metrics = tweet.public_metrics;
          if (!metrics) continue;

          const analytics: AnalyticsData[] = [];

          if (metrics.impression_count !== undefined) {
            analytics.push({
              label: 'Impressions',
              percentageChange: 0,
              data: [{ total: String(metrics.impression_count), date: today }],
            });
          }
          if (metrics.like_count !== undefined) {
            analytics.push({
              label: 'Likes',
              percentageChange: 0,
              data: [{ total: String(metrics.like_count), date: today }],
            });
          }
          if (metrics.retweet_count !== undefined) {
            analytics.push({
              label: 'Retweets',
              percentageChange: 0,
              data: [{ total: String(metrics.retweet_count), date: today }],
            });
          }
          if (metrics.reply_count !== undefined) {
            analytics.push({
              label: 'Replies',
              percentageChange: 0,
              data: [{ total: String(metrics.reply_count), date: today }],
            });
          }
          if (metrics.quote_count !== undefined) {
            analytics.push({
              label: 'Quotes',
              percentageChange: 0,
              data: [{ total: String(metrics.quote_count), date: today }],
            });
          }
          if (metrics.bookmark_count !== undefined) {
            analytics.push({
              label: 'Bookmarks',
              percentageChange: 0,
              data: [{ total: String(metrics.bookmark_count), date: today }],
            });
          }

          result[tweet.id] = analytics;
        }
      }
    } catch (err: any) {
      if (err?.code === 429 || err?.rateLimit) {
        if (err?.rateLimit?.reset) {
          await this._setRateLimited(err.rateLimit.reset);
        }
        console.log(
          `X API rate limited for batch post analytics, reset at ${err?.rateLimit?.reset || 'unknown'}`
        );
        throw err;
      }
      if (this._isUserSuspendedError(err)) {
        console.warn(
          `[x] batch post analytics skipped: integration=${integrationId} suspended by platform`
        );
        this._safeFireSuspendedNotification(integrationId);
        return result;
      }
      console.log('Error fetching X batch post analytics:', err);
    }

    return result;
  }

  override async mention(token: string, d: { query: string }) {
    const client = this.buildClient(token);

    try {
      const data = await client.v2.userByUsername(d.query, {
        'user.fields': ['username', 'name', 'profile_image_url'],
      });
      if (data?.data?.id || data?.data?.username)
        recordApiUsage('x', X_USAGE.USER_READ, 1);

      if (!data?.data?.username) {
        return [];
      }

      return [
        {
          id: data.data.username,
          image: data.data.profile_image_url,
          label: data.data.name,
        },
      ];
    } catch (err) {
      console.log(err);
    }
    return [];
  }

  private static exchangeUsernameLookupAppToken(appKey: string, appSecret: string) {
    const cached = this.usernameLookupAppToken;
    if (cached?.appKey === appKey && cached.appSecret === appSecret) return cached;

    const client = new TwitterApi({ appKey, appSecret },
      xClientSettings(AbortSignal.timeout(X_USERNAME_LOOKUP_TIMEOUT_MS)));
    const exchange: UsernameLookupAppToken = {
      appKey,
      appSecret,
      bearer: client.appLogin().then(appClient => {
        const tokens = appClient.getActiveTokens();
        if (tokens.type !== 'oauth2' || !tokens.bearerToken) {
          throw new Error('X returned no application bearer token');
        }
        return tokens.bearerToken;
      }).catch(error => {
        if (this.usernameLookupAppToken === exchange) this.usernameLookupAppToken = undefined;
        throw error;
      }),
    };
    this.usernameLookupAppToken = exchange;
    return exchange;
  }

  static async fetchPublicUserByUsername(username: string): Promise<
    SocialUserLookupSuccess | { notFound: true } | { missingCredentials: true }
  > {
    const handle = username.trim().replace(/^@+/, '');
    if (!/^[a-z0-9_]{1,15}$/i.test(handle)) return { notFound: true };

    const signal = AbortSignal.timeout(X_USERNAME_LOOKUP_TIMEOUT_MS);
    let bearer = process.env.X_BEARER_TOKEN?.trim();
    let exchange: UsernameLookupAppToken | undefined;
    if (!bearer) {
      const appKey = process.env.X_API_KEY?.trim();
      const appSecret = process.env.X_API_SECRET?.trim();
      if (!appKey || !appSecret) return { missingCredentials: true };
      exchange = this.exchangeUsernameLookupAppToken(appKey, appSecret);
      bearer = await exchange.bearer;
    }
    const client = new TwitterApi(bearer, xClientSettings(signal));

    try {
      const result = await client.v2.userByUsername(handle, {
        'user.fields': [
          'id',
          'name',
          'username',
          'description',
          'profile_image_url',
          'verified',
          'verified_type',
          'url',
          'public_metrics',
          'created_at',
          'location',
        ],
      });

      const user = result?.data;
      if (user?.id || user?.username)
        recordApiUsage('x', X_USAGE.USER_READ, 1);
      if (!user?.username) {
        return { notFound: true as const };
      }

      const verifiedType = (user as any).verified_type as string | undefined;
      return {
        id: user.id,
        username: user.username,
        name: user.name,
        image: user.profile_image_url,
        description: user.description,
        url: `https://twitter.com/${user.username}`,
        verified:
          ['blue', 'business', 'government'].includes(verifiedType as any) ||
          !!user.verified,
        followers: user.public_metrics?.followers_count,
        following: user.public_metrics?.following_count,
        raw: user,
      };
    } catch (error) {
      if (error instanceof ApiResponseError) {
        if (error.code === 404) return { notFound: true };
        if (error.code === 401 && exchange && this.usernameLookupAppToken === exchange) {
          this.usernameLookupAppToken = undefined;
        }
      }
      throw error;
    }
  }

  mentionFormat(idOrHandle: string, name: string) {
    return `@${idOrHandle}`;
  }
}
