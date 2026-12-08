import { oauthCallbackOrigin } from './oauth-callback-context';
import {
  AccountMetrics,
  AnalyticsData,
  AuthTokenDetails,
  PostDetails,
  PostResponse,
  SocialProvider,
} from '@gitroom/nestjs-libraries/integrations/social/social.integrations.interface';
import { makeId } from '@gitroom/nestjs-libraries/services/make.is';
import dayjs from 'dayjs';
import sharp from 'sharp';
import { lookup } from 'mime-types';
import { readOrFetch } from '@gitroom/helpers/utils/read.or.fetch';
import { SocialAbstract } from '@gitroom/nestjs-libraries/integrations/social.abstract';
import { Integration } from '@prisma/client';
import { PostPlug } from '@gitroom/helpers/decorators/post.plug';
import { LinkedinDto } from '@gitroom/nestjs-libraries/dtos/posts/providers-settings/linkedin.dto';
import imageToPDF from 'image-to-pdf';
import { Readable } from 'stream';
import { Rules } from '@gitroom/nestjs-libraries/chat/rules.description.decorator';
import { string } from 'yup';

// LinkedIn returns 403 ACCESS_DENIED for every personal post-analytics
// endpoint under Postiz's current OAuth scopes (see
// docs/account-profile-module.md §7.1.6). Detecting this specific failure
// mode lets us skip guaranteed-failure fallbacks and silence repetitive
// error logs without hiding real errors (rate limits, transient 5xx, etc.)
function isLinkedInAccessDenied(err: any): boolean {
  if (!err) return false;
  if (err.status === 403) return true;
  if (typeof err.message === 'string' && err.message.includes('403')) return true;
  const details = Array.isArray(err.details) ? err.details : [];
  for (const d of details) {
    const json = d?.json;
    if (
      typeof json === 'string' &&
      (json.includes('"status":403') || json.includes('"code":"ACCESS_DENIED"'))
    ) {
      return true;
    }
  }
  return false;
}

@Rules(
  'LinkedIn can have maximum one attachment when selecting video, when choosing a carousel on LinkedIn minimum amount of attachment must be two, and only pictures, if uploading a video, LinkedIn can have only one attachment'
)
export class LinkedinProvider extends SocialAbstract implements SocialProvider {
  identifier = 'linkedin';
  name = 'LinkedIn';
  oneTimeToken = true;

  isBetweenSteps = false;
  scopes = [
    'openid',
    'profile',
    'w_member_social',
    'email',
  ];
  override maxConcurrentJob = 2; // LinkedIn has professional posting limits
  refreshWait = true;
  editor = 'normal' as const;
  maxLength() {
    return 3000;
  }

  override handleErrors(
    body: string
  ):
    | { type: 'refresh-token' | 'bad-body' | 'retry'; value: string }
    | undefined {
    if (body.indexOf('Unable to obtain activity') > -1) {
      return {
        type: 'retry',
        value: 'Unable to obtain activity',
      };
    }

    return undefined;
  }

  async refreshToken(refresh_token: string): Promise<AuthTokenDetails> {
    const {
      access_token: accessToken,
      refresh_token: refreshToken,
      expires_in,
    } = await (
      await fetch('https://www.linkedin.com/oauth/v2/accessToken', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token,
          client_id: process.env.LINKEDIN_CLIENT_ID!,
          client_secret: process.env.LINKEDIN_CLIENT_SECRET!,
        }),
      })
    ).json();

    const { vanityName } = await (
      await fetch('https://api.linkedin.com/v2/me', {
        headers: {
          Authorization: `Bearer ${accessToken}`,
        },
      })
    ).json();

    const {
      name,
      sub: id,
      picture,
    } = await (
      await fetch('https://api.linkedin.com/v2/userinfo', {
        headers: {
          Authorization: `Bearer ${accessToken}`,
        },
      })
    ).json();

    return {
      id,
      accessToken,
      refreshToken,
      expiresIn: expires_in,
      name,
      picture: picture || '',
      username: vanityName,
    };
  }

  async generateAuthUrl() {
    const state = makeId(6);
    const codeVerifier = makeId(30);
    const url = `https://www.linkedin.com/oauth/v2/authorization?response_type=code&client_id=${process.env.LINKEDIN_CLIENT_ID
      }&redirect_uri=${encodeURIComponent(
        `${oauthCallbackOrigin()}/integrations/social/linkedin`
      )}&state=${state}&scope=${encodeURIComponent(this.scopes.join(' '))}`;
    return {
      url,
      codeVerifier,
      state,
    };
  }

  async authenticate(params: {
    code: string;
    codeVerifier: string;
    refresh?: string;
  }) {
    const body = new URLSearchParams();
    body.append('grant_type', 'authorization_code');
    body.append('code', params.code);
    body.append(
      'redirect_uri',
      `${oauthCallbackOrigin()}/integrations/social/linkedin`
    );
    body.append('client_id', process.env.LINKEDIN_CLIENT_ID!);
    body.append('client_secret', process.env.LINKEDIN_CLIENT_SECRET!);

    const {
      access_token: accessToken,
      expires_in: expiresIn,
      refresh_token: refreshToken,
      scope,
    } = await (
      await fetch('https://www.linkedin.com/oauth/v2/accessToken', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body,
      })
    ).json();

    this.checkScopes(this.scopes, scope);

    const {
      name,
      sub: id,
      picture,
    } = await (
      await fetch('https://api.linkedin.com/v2/userinfo', {
        headers: {
          Authorization: `Bearer ${accessToken}`,
        },
      })
    ).json();

    const { vanityName } = await (
      await fetch('https://api.linkedin.com/v2/me', {
        headers: {
          Authorization: `Bearer ${accessToken}`,
        },
      })
    ).json();

    return {
      id,
      accessToken,
      refreshToken,
      expiresIn,
      name,
      picture,
      username: vanityName,
    };
  }

  async company(token: string, data: { url: string }) {
    const { url } = data;
    const getCompanyVanity = url.match(
      /^https?:\/\/(?:www\.)?linkedin\.com\/company\/([^/]+)\/?$/
    );
    if (!getCompanyVanity || !getCompanyVanity?.length) {
      throw new Error('Invalid LinkedIn company URL');
    }

    const { elements } = await (
      await fetch(
        `https://api.linkedin.com/v2/organizations?q=vanityName&vanityName=${getCompanyVanity[1]}`,
        {
          method: 'GET',
          headers: {
            'Content-Type': 'application/json',
            'X-Restli-Protocol-Version': '2.0.0',
            'LinkedIn-Version': '202511',
            Authorization: `Bearer ${token}`,
          },
        }
      )
    ).json();

    return {
      options: elements.map((e: { localizedName: string; id: string }) => ({
        label: e.localizedName,
        value: `@[${e.localizedName}](urn:li:organization:${e.id})`,
      }))?.[0],
    };
  }

  protected async uploadPicture(
    fileName: string,
    accessToken: string,
    personId: string,
    picture: any,
    type = 'personal' as 'company' | 'personal'
  ) {
    // Determine the appropriate endpoint based on file type
    const isVideo = fileName.indexOf('mp4') > -1;
    const isPdf = fileName.toLowerCase().indexOf('pdf') > -1;

    let endpoint: string;
    if (isVideo) {
      endpoint = 'videos';
    } else if (isPdf) {
      endpoint = 'documents';
    } else {
      endpoint = 'images';
    }

    const {
      value: { uploadUrl, image, video, document, uploadInstructions, ...all },
    } = await (
      await this.fetch(
        `https://api.linkedin.com/rest/${endpoint}?action=initializeUpload`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Restli-Protocol-Version': '2.0.0',
            'LinkedIn-Version': '202511',
            Authorization: `Bearer ${accessToken}`,
          },
          body: JSON.stringify({
            initializeUploadRequest: {
              owner:
                type === 'personal'
                  ? `urn:li:person:${personId}`
                  : `urn:li:organization:${personId}`,
              ...(isVideo
                ? {
                  fileSizeBytes: picture.length,
                  uploadCaptions: false,
                  uploadThumbnail: false,
                }
                : {}),
            },
          }),
        }
      )
    ).json();

    const finalOutput = video || image || document;
    const etags = [];

    if (isVideo && uploadInstructions?.length) {
      // Multi-part video upload: each instruction has its own uploadUrl and byte range.
      // Must use instruction.uploadUrl per part — LinkedIn rejects ETags from wrong URLs.
      for (const instruction of uploadInstructions) {
        const chunk = picture.slice(instruction.firstByte, instruction.lastByte + 1);
        const upload = await this.fetch(
          instruction.uploadUrl,
          {
            method: 'PUT',
            headers: {
              'X-Restli-Protocol-Version': '2.0.0',
              'LinkedIn-Version': '202511',
              Authorization: `Bearer ${accessToken}`,
              'Content-Type': 'application/octet-stream',
            },
            body: chunk,
          },
          'linkedin',
          0,
          true
        );
        etags.push(upload.headers.get('etag'));
      }
    } else {
      // Single PUT for images and documents.
      await this.fetch(
        uploadUrl,
        {
          method: 'PUT',
          headers: {
            'X-Restli-Protocol-Version': '2.0.0',
            'LinkedIn-Version': '202511',
            Authorization: `Bearer ${accessToken}`,
            ...(isPdf ? { 'Content-Type': 'application/pdf' } : {}),
          },
          body: picture,
        },
        'linkedin',
        0,
        true
      );
    }

    if (isVideo) {
      await this.fetch(
        'https://api.linkedin.com/rest/videos?action=finalizeUpload',
        {
          method: 'POST',
          body: JSON.stringify({
            finalizeUploadRequest: {
              video,
              uploadToken: '',
              uploadedPartIds: etags,
            },
          }),
          headers: {
            'X-Restli-Protocol-Version': '2.0.0',
            'LinkedIn-Version': '202511',
            'Content-Type': 'application/json',
            Authorization: `Bearer ${accessToken}`,
          },
        }
      );
    }

    return finalOutput;
  }

  protected fixText(text: string) {
    const pattern = /@\[.+?]\(urn:li:organization.+?\)/g;
    const matches = text.match(pattern) || [];
    const splitAll = text.split(pattern);
    const splitTextReformat = splitAll.map((p) => {
      return p
        .replace(/\\/g, '\\\\')
        .replace(/</g, '\\<')
        .replace(/>/g, '\\>')
        .replace(/#/g, '\\#')
        .replace(/~/g, '\\~')
        .replace(/_/g, '\\_')
        .replace(/\|/g, '\\|')
        .replace(/\[/g, '\\[')
        .replace(/]/g, '\\]')
        .replace(/\*/g, '\\*')
        .replace(/\(/g, '\\(')
        .replace(/\)/g, '\\)')
        .replace(/\{/g, '\\{')
        .replace(/}/g, '\\}')
        .replace(/@/g, '\\@');
    });

    const connectAll = splitTextReformat.reduce((all, current) => {
      const match = matches.shift();
      all.push(current);
      if (match) {
        all.push(match);
      }
      return all;
    }, [] as string[]);

    return connectAll.join('');
  }

  private async convertImagesToPdfCarousel(
    postDetails: PostDetails<LinkedinDto>[],
    firstPost: PostDetails<LinkedinDto>
  ): Promise<PostDetails<LinkedinDto>[]> {
    // Collect all images from all posts
    const allImages = postDetails.flatMap(
      (post) =>
        post.media?.filter(
          (media) =>
            media.path.toLowerCase().includes('.jpg') ||
            media.path.toLowerCase().includes('.jpeg') ||
            media.path.toLowerCase().includes('.png')
        ) || []
    );

    if (allImages.length === 0) {
      return postDetails;
    }

    // Convert images to buffers and get dimensions
    const imageData = await Promise.all(
      allImages.map(async (media) => {
        const buffer = await readOrFetch(media.path);
        const image = sharp(buffer, {
          animated: lookup(media.path) === 'image/gif',
        });
        const metadata = await image.metadata();

        return {
          buffer,
          width: metadata.width || 0,
          height: metadata.height || 0,
        };
      })
    );

    // Use the dimensions of the first image for the PDF page size
    // You could also use the largest dimensions if you prefer
    const firstImageDimensions = imageData[0];
    const pageSize = [firstImageDimensions.width, firstImageDimensions.height];

    // Convert images to PDF with exact image dimensions
    const pdfStream = imageToPDF(
      imageData.map((data) => data.buffer),
      pageSize
    );

    // Convert stream to buffer
    const pdfBuffer = await this.streamToBuffer(pdfStream);

    // Create a temporary file-like object for the PDF
    const pdfMedia = {
      path: 'carousel.pdf',
      buffer: pdfBuffer,
    };

    // Return modified post details with PDF instead of images
    const modifiedFirstPost = {
      ...firstPost,
      media: [pdfMedia] as any[],
    };

    // Remove media from other posts since we're combining everything into one PDF
    const modifiedRestPosts = postDetails.slice(1).map((post) => ({
      ...post,
      media: [] as any[],
    }));

    return [modifiedFirstPost, ...modifiedRestPosts];
  }

  private async streamToBuffer(stream: Readable): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      stream.on('data', (chunk) => chunks.push(chunk));
      stream.on('end', () => resolve(Buffer.concat(chunks)));
      stream.on('error', reject);
    });
  }

  private async processMediaForPosts(
    postDetails: PostDetails<LinkedinDto>[],
    accessToken: string,
    personId: string,
    type: 'company' | 'personal'
  ): Promise<Record<string, string[]>> {
    const mediaUploads = await Promise.all(
      postDetails.flatMap(
        (post) =>
          post.media?.map(async (media) => {
            let mediaBuffer: Buffer;

            // Check if media has a buffer (from PDF conversion)
            if (
              media &&
              typeof media === 'object' &&
              'buffer' in media &&
              Buffer.isBuffer(media.buffer)
            ) {
              mediaBuffer = (media as any).buffer;
            } else {
              mediaBuffer = await this.prepareMediaBuffer(media.path);
            }

            const uploadedMediaId = await this.uploadPicture(
              media.path,
              accessToken,
              personId,
              mediaBuffer,
              type
            );

            return {
              id: uploadedMediaId,
              postId: post.id,
            };
          }) || []
      )
    );

    return mediaUploads.reduce((acc, upload) => {
      if (!upload?.id) return acc;

      acc[upload.postId] = acc[upload.postId] || [];
      acc[upload.postId].push(upload.id);
      return acc;
    }, {} as Record<string, string[]>);
  }

  private async prepareMediaBuffer(mediaUrl: string): Promise<Buffer> {
    const isVideo = mediaUrl.indexOf('mp4') > -1;

    if (isVideo) {
      return Buffer.from(await readOrFetch(mediaUrl));
    }

    return await sharp(await readOrFetch(mediaUrl), {
      animated: lookup(mediaUrl) === 'image/gif',
    })
      .toFormat('jpeg')
      .resize({ width: 1000 })
      .toBuffer();
  }

  private buildPostContent(isPdf: boolean, mediaIds: string[]) {
    if (mediaIds.length === 0) {
      return {};
    }

    if (mediaIds.length === 1) {
      return {
        content: {
          media: {
            ...(isPdf ? { title: 'slides.pdf' } : {}),
            id: mediaIds[0],
          },
        },
      };
    }

    return {
      content: {
        multiImage: {
          images: mediaIds.map((id) => ({ id })),
        },
      },
    };
  }

  private createLinkedInPostPayload(
    id: string,
    type: 'company' | 'personal',
    message: string,
    mediaIds: string[],
    isPdf: boolean,
    visibility: 'PUBLIC' | 'CONNECTIONS' | 'LOGGED_IN' = 'PUBLIC',
    reshareUrl?: string
  ) {
    const author =
      type === 'personal' ? `urn:li:person:${id}` : `urn:li:organization:${id}`;

    // Extract activity ID from LinkedIn post URL for reshare
    const reshareActivityUrn = reshareUrl
      ? this.extractLinkedInActivityUrn(reshareUrl)
      : undefined;
    if (reshareUrl && !reshareActivityUrn) {
      console.warn(`[linkedin] Could not extract activity URN from reshare URL: ${reshareUrl}`);
    }

    return {
      author,
      commentary: this.fixText(message),
      visibility,
      distribution: {
        feedDistribution: 'MAIN_FEED',
        targetEntities: [] as string[],
        thirdPartyDistributionChannels: [] as string[],
      },
      ...this.buildPostContent(isPdf, mediaIds),
      lifecycleState: 'PUBLISHED',
      isReshareDisabledByAuthor: false,
      ...(reshareActivityUrn
        ? { reshareContext: { parent: reshareActivityUrn } }
        : {}),
    };
  }

  private extractLinkedInActivityUrn(url: string): string | undefined {
    // Format: https://www.linkedin.com/feed/update/urn:li:activity:1234567890/
    const feedMatch = url.match(/urn:li:activity:(\d+)/);
    if (feedMatch) {
      return `urn:li:activity:${feedMatch[1]}`;
    }
    // Format: https://www.linkedin.com/posts/username_activity-1234567890-xxxx
    const postsMatch = url.match(/activity-(\d+)/);
    if (postsMatch) {
      return `urn:li:activity:${postsMatch[1]}`;
    }
    return undefined;
  }

  /**
   * Enable or disable comments on a post via the Social Metadata API.
   * This is the only official way — the Posts API does not support comment control at creation time.
   * Uses native fetch because LinkedIn returns 202 Accepted, which SocialAbstract.fetch rejects (only accepts 200/201).
   * See: https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/social-metadata-api
   */
  private async _setCommentsState(
    postUrn: string,
    accessToken: string,
    actorId: string,
    type: 'company' | 'personal',
    state: 'OPEN' | 'CLOSED'
  ): Promise<void> {
    const actor =
      type === 'personal'
        ? `urn:li:person:${actorId}`
        : `urn:li:organization:${actorId}`;

    const response = await fetch(
      `https://api.linkedin.com/rest/socialMetadata/${encodeURIComponent(postUrn)}?actor=${encodeURIComponent(actor)}`,
      {
        method: 'POST',
        headers: {
          'LinkedIn-Version': '202511',
          'X-Restli-Protocol-Version': '2.0.0',
          'Content-Type': 'application/json',
          Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({
          patch: { $set: { commentsState: state } },
        }),
      }
    );

    if (!response.ok) {
      const body = await response.text().catch(() => '');
      throw new Error(`LinkedIn socialMetadata returned ${response.status}: ${body}`);
    }
  }

  private async createMainPost(
    id: string,
    accessToken: string,
    firstPost: PostDetails,
    mediaIds: string[],
    type: 'company' | 'personal',
    isPdf: boolean,
    visibility: 'PUBLIC' | 'CONNECTIONS' | 'LOGGED_IN' = 'PUBLIC',
    reshareUrl?: string
  ): Promise<string> {
    const postPayload = this.createLinkedInPostPayload(
      id,
      type,
      firstPost.message,
      mediaIds,
      isPdf,
      visibility,
      reshareUrl
    );

    const response = await this.fetch(`https://api.linkedin.com/rest/posts`, {
      method: 'POST',
      headers: {
        'LinkedIn-Version': '202511',
        'X-Restli-Protocol-Version': '2.0.0',
        'Content-Type': 'application/json',
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify(postPayload),
    });

    const postId = response.headers.get('x-restli-id');
    if (!postId) {
      const body = await response.text().catch(() => '');
      throw new Error(`LinkedIn did not return a post ID (x-restli-id missing). Body: ${body}`);
    }

    return postId;
  }

  private async createCommentPost(
    id: string,
    accessToken: string,
    post: PostDetails,
    parentPostId: string,
    type: 'company' | 'personal'
  ): Promise<string> {
    const actor =
      type === 'personal' ? `urn:li:person:${id}` : `urn:li:organization:${id}`;

    const response = await this.fetch(
      `https://api.linkedin.com/v2/socialActions/${encodeURIComponent(
        parentPostId
      )}/comments`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({
          actor,
          object: parentPostId,
          message: {
            text: this.fixText(post.message),
          },
        }),
      }
    );

    const commentId = response.headers.get('x-restli-id');
    if (!commentId) {
      const body = await response.text().catch(() => '');
      throw new Error(`LinkedIn did not return a comment ID (x-restli-id missing). Body: ${body}`);
    }
    return commentId;
  }

  private createPostResponse(
    postId: string,
    originalPostId: string,
    isMainPost: boolean = false
  ): PostResponse {
    const baseUrl = isMainPost
      ? 'https://www.linkedin.com/feed/update/'
      : 'https://www.linkedin.com/embed/feed/update/';

    return {
      status: 'posted',
      postId,
      id: originalPostId,
      releaseURL: `${baseUrl}${postId}`,
    };
  }

  async post(
    id: string,
    accessToken: string,
    postDetails: PostDetails<LinkedinDto>[],
    integration: Integration,
    type = 'personal' as 'company' | 'personal'
  ): Promise<PostResponse[]> {
    let processedPostDetails = postDetails;
    const [firstPost] = postDetails;

    // Check if we should convert images to PDF carousel
    if (firstPost.settings?.post_as_images_carousel) {
      processedPostDetails = await this.convertImagesToPdfCarousel(
        postDetails,
        firstPost
      );
    }

    const [processedFirstPost] = processedPostDetails;

    // Process and upload media for the first post only
    const uploadedMedia = await this.processMediaForPosts(
      [processedFirstPost],
      accessToken,
      id,
      type
    );

    // Get media IDs for the main post
    const mainPostMediaIds = (
      uploadedMedia[processedFirstPost.id] || []
    ).filter(Boolean);

    // Create the main LinkedIn post
    const mainPostId = await this.createMainPost(
      id,
      accessToken,
      processedFirstPost,
      mainPostMediaIds,
      type,
      !!firstPost.settings?.post_as_images_carousel,
      firstPost.settings?.visibility || 'PUBLIC',
      firstPost.settings?.reshare_url
    );

    // Disable comments if requested — must be a separate call after post creation.
    // Non-critical: post is already live if this fails, so catch and log.
    if (firstPost.settings?.disable_comments) {
      try {
        await this._setCommentsState(mainPostId, accessToken, id, type, 'CLOSED');
      } catch (e) {
        console.error('LinkedIn: failed to disable comments on post', mainPostId, e);
      }
    }

    // Return response for main post only
    return [this.createPostResponse(mainPostId, processedFirstPost.id, true)];
  }

  async comment(
    id: string,
    postId: string,
    lastCommentId: string | undefined,
    accessToken: string,
    postDetails: PostDetails<LinkedinDto>[],
    integration: Integration,
    type = 'personal' as 'company' | 'personal'
  ): Promise<PostResponse[]> {
    const [commentPost] = postDetails;

    const commentPostId = await this.createCommentPost(
      id,
      accessToken,
      commentPost,
      postId,
      type
    );

    return [this.createPostResponse(commentPostId, commentPost.id, false)];
  }

  @PostPlug({
    identifier: 'linkedin-add-comment',
    title: 'Add comments by a different account',
    description: 'Add accounts to comment on your post',
    pickIntegration: ['linkedin', 'linkedin-page'],
    fields: [
      {
        name: 'comment',
        description: 'The comment to add to the post',
        type: 'textarea',
        placeholder: 'Enter your comment here',
      },
    ],
  })
  async addComment(
    integration: Integration,
    originalIntegration: Integration,
    postId: string,
    information: any,
    isPersonal = true
  ) {
    return this.comment(
      integration.internalId,
      postId,
      undefined,
      integration.token,
      [
        {
          id: makeId(10),
          message: information.comment,
          media: [],
          settings: {
            post_as_images_carousel: false,
          },
        },
      ],
      integration,
      isPersonal ? 'personal' : 'company'
    );
  }

  @PostPlug({
    identifier: 'linkedin-repost-post-users',
    title: 'Add Re-posters',
    description: 'Add accounts to repost your post',
    pickIntegration: ['linkedin', 'linkedin-page'],
    fields: [],
  })
  async repostPostUsers(
    integration: Integration,
    originalIntegration: Integration,
    postId: string,
    information: any,
    isPersonal = true
  ) {
    await this.fetch(`https://api.linkedin.com/rest/posts`, {
      body: JSON.stringify({
        author:
          (isPersonal ? 'urn:li:person:' : `urn:li:organization:`) +
          `${integration.internalId}`,
        commentary: '',
        visibility: 'PUBLIC',
        distribution: {
          feedDistribution: 'MAIN_FEED',
          targetEntities: [],
          thirdPartyDistributionChannels: [],
        },
        lifecycleState: 'PUBLISHED',
        isReshareDisabledByAuthor: false,
        reshareContext: {
          parent: postId,
        },
      }),
      method: 'POST',
      headers: {
        'X-Restli-Protocol-Version': '2.0.0',
        'Content-Type': 'application/json',
        'LinkedIn-Version': '202511',
        Authorization: `Bearer ${integration.token}`,
      },
    });
  }

  async postAnalytics(
    integrationId: string,
    accessToken: string,
    postId: string,
    date: number
  ): Promise<AnalyticsData[]> {
    const today = dayjs().format('YYYY-MM-DD');

    // Try the newer memberCreatorPostAnalytics API first (requires r_member_postAnalytics scope)
    try {
      return await this._fetchMemberPostAnalytics(accessToken, postId, today);
    } catch (err: any) {
      if (isLinkedInAccessDenied(err)) {
        // Both memberCreatorPostAnalytics (r_member_post_analytics) and the
        // legacy /v2/socialActions fallback (r_member_social) require scopes
        // Postiz does not request. Calling the fallback would trigger another
        // guaranteed 403 and duplicate the error log. Return empty silently
        // — this is a permanent OAuth-scope gap, not a runtime failure.
        return [];
      }
      console.error('Error fetching LinkedIn member post analytics:', err);
    }

    // Fallback: legacy socialActions API (likes + comments only)
    return this._fetchSocialActionsAnalytics(accessToken, postId, today);
  }

  private async _fetchMemberPostAnalytics(
    accessToken: string,
    postId: string,
    today: string
  ): Promise<AnalyticsData[]> {
    // Build RestLi 2.0 entity parameter: entity=(entityType:urn-encoded)
    // postId is a full URN like "urn:li:share:123" or "urn:li:ugcPost:123"
    const entityType = postId.includes(':ugcPost:') ? 'ugcPost' : 'share';
    const encodedUrn = encodeURIComponent(postId);
    const entityParam = `(${entityType}:${encodedUrn})`;

    const metrics = [
      { queryType: 'IMPRESSION', label: 'Impressions' },
      { queryType: 'REACTION', label: 'Likes' },
      { queryType: 'COMMENT', label: 'Comments' },
      { queryType: 'RESHARE', label: 'Shares' },
      { queryType: 'MEMBERS_REACHED', label: 'Reach' },
    ] as const;

    const headers = {
      Authorization: `Bearer ${accessToken}`,
      'LinkedIn-Version': '202511',
      'X-Restli-Protocol-Version': '2.0.0',
    };

    const results = await Promise.allSettled(
      metrics.map(async ({ queryType, label }) => {
        const url =
          `https://api.linkedin.com/rest/memberCreatorPostAnalytics` +
          `?q=entity&entity=${entityParam}` +
          `&queryType=${queryType}&aggregation=TOTAL`;

        const response = await fetch(url, { headers });

        if (response.status === 403) {
          const error: any = new Error('Scope not granted');
          error.status = 403;
          throw error;
        }

        if (!response.ok) {
          return null;
        }

        const data = await response.json();
        const elements = data?.elements || [];
        let total = 0;
        for (const el of elements) {
          total += el?.metricValue ?? 0;
        }

        return {
          label,
          percentageChange: 0,
          data: [{ total: String(total), date: today }],
        } as AnalyticsData;
      })
    );

    // If any request got 403, propagate it so we fall back
    for (const r of results) {
      if (r.status === 'rejected' && r.reason?.status === 403) {
        throw r.reason;
      }
    }

    return results
      .filter(
        (r): r is PromiseFulfilledResult<AnalyticsData | null> =>
          r.status === 'fulfilled' && r.value !== null
      )
      .map((r) => r.value!);
  }

  private async _fetchSocialActionsAnalytics(
    accessToken: string,
    postId: string,
    today: string
  ): Promise<AnalyticsData[]> {
    try {
      const socialActionsUrl = `https://api.linkedin.com/v2/socialActions/${encodeURIComponent(
        postId
      )}`;
      const socialActions = await (
        await this.fetch(socialActionsUrl, {
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'LinkedIn-Version': '202511',
            'X-Restli-Protocol-Version': '2.0.0',
          },
        })
      ).json();

      const result: AnalyticsData[] = [];

      if (socialActions?.likesSummary?.totalLikes !== undefined) {
        result.push({
          label: 'Likes',
          percentageChange: 0,
          data: [{ total: String(socialActions.likesSummary.totalLikes), date: today }],
        });
      }

      if (socialActions?.commentsSummary?.totalFirstLevelComments !== undefined) {
        result.push({
          label: 'Comments',
          percentageChange: 0,
          data: [
            {
              total: String(socialActions.commentsSummary.totalFirstLevelComments),
              date: today,
            },
          ],
        });
      }

      return result;
    } catch (err) {
      if (isLinkedInAccessDenied(err)) {
        // See comment in postAnalytics — 403 on /v2/socialActions is the
        // expected permanent state for personal LinkedIn under current scopes.
        return [];
      }
      console.error('Error fetching LinkedIn personal post analytics:', err);
      return [];
    }
  }

  override async mention(token: string, data: { query: string }) {
    const { elements } = await (
      await fetch(
        `https://api.linkedin.com/v2/organizations?q=vanityName&vanityName=${encodeURIComponent(
          data.query
        )}&projection=(elements*(id,localizedName,logoV2(original~:playableStreams)))`,
        {
          headers: {
            'X-Restli-Protocol-Version': '2.0.0',
            'Content-Type': 'application/json',
            'LinkedIn-Version': '202511',
            Authorization: `Bearer ${token}`,
          },
        }
      )
    ).json();

    return elements.map((p: any) => ({
      id: String(p.id),
      label: p.localizedName,
      image:
        p.logoV2?.['original~']?.elements?.[0]?.identifiers?.[0]?.identifier ||
        '',
    }));
  }

  mentionFormat(idOrHandle: string, name: string) {
    return `@[${name.replace('@', '')}](urn:li:organization:${idOrHandle})`;
  }
}
