import { describe, it, expect, vi } from 'vitest';
import { EngageService } from '../engage.service';

/**
 * publishExtensionReply is the extension's publish-on-success commit point:
 * backfill URL + flip DRAFT→PUBLISHED + claim + charge, in that order, and
 * idempotent for an already-published reply. These tests pin that contract.
 */
describe('publishExtensionReply — commit on confirmed extension success', () => {
  const org = { id: 'org-1' } as any;
  const xUrl = 'https://x.com/alice/status/123';

  function build(ctx: any) {
    const updateReplyUrl = vi.fn(async () => ({ id: ctx?.postId ?? 'p1' }));
    const claimOpportunityForReply = vi.fn(async () => ({ opp: {}, priorStatus: 'NEW' }));
    const getSentReplyContext = vi.fn(async () => ctx);
    const updateReplyAuthor = vi.fn(async () => undefined);
    const snapshotSentReplyMatchedKeywords = vi.fn(async () => undefined);
    const repo = {
      getSentReplyContext,
      updateReplyUrl,
      claimOpportunityForReply,
      updateReplyAuthor,
      snapshotSentReplyMatchedKeywords,
    } as any;
    const postOverage = { deductIfOverage: vi.fn(async () => undefined) } as any;
    const postsService = { fetchEngageXAuthor: vi.fn(async () => null) } as any;
    const service = new EngageService(
      repo,
      { client: undefined } as any,
      postsService,
      postOverage,
      {} as any
    );
    return {
      service,
      updateReplyUrl,
      claimOpportunityForReply,
      postOverage,
      getSentReplyContext,
      snapshotSentReplyMatchedKeywords,
    };
  }

  const draftCtx = {
    sentReplyId: 'r1',
    postId: 'p1',
    opportunityId: 'o1',
    projectId: 'proj-1',
    state: 'DRAFT',
    releaseURL: null,
    platform: 'x',
  };

  const author = { handle: 'alice', id: 't2_1', name: 'Alice' };

  it.each([
    ['douyin', '7716527102622846216', '7716527102622846217', 'https://www.douyin.com/video/7716527102622846216'],
    ['toutiao', '123', '456', 'https://www.toutiao.com/w/123/'],
    ['xiaohongshu', 'a'.repeat(24), 'b'.repeat(24), 'https://www.xiaohongshu.com/explore/' + 'a'.repeat(24) + '?xsec_token=fixture'],
  ])('requires the matching %s browser receipt for a comment locator', async (platform, externalPostId, releaseId, target) => {
    const { service, updateReplyUrl } = build({ ...draftCtx, platform, externalPostId });
    Object.assign(service, { _sendModes: { getConfirmedBrowserReply: vi.fn().mockResolvedValue({ releaseId }) } });
    const url = target + '#comment-' + releaseId;
    const publish = (link: string, write?: string) => service.publishExtensionReply(org, 'u1', 'r1', link, undefined, write);
    await expect(publish(url)).rejects.toThrow();
    await expect(publish(url + '1', 'write')).rejects.toThrow();
    await expect(publish(url.replace(externalPostId, '9'.repeat(externalPostId.length)), 'write')).rejects.toThrow();
    expect(updateReplyUrl).not.toHaveBeenCalled();
    await expect(publish(url, 'write')).resolves.toMatchObject({ state: 'PUBLISHED', replyUrl: url });
  });

  it('does not treat a searchable Toutiao post as a confirmed reply', async () => {
    const { service, updateReplyUrl } = build({ ...draftCtx, platform: 'toutiao' });
    await expect(service.publishExtensionReply(org, 'u1', 'r1', 'https://www.toutiao.com/w/123/'))
      .rejects.toThrow('TOUTIAO_REPLY_PERMALINK_UNVERIFIED');
    expect(updateReplyUrl).not.toHaveBeenCalled();
  });

  it.each([
    ['toutiao', '7709401464397447974', undefined],
    ['douyin', '7709401464397447974', undefined],
    ['xiaohongshu', 'abcdef0123456789abcdef01', undefined],
    ['hackernews', '123', 'https://news.ycombinator.com/item?id=123'],
    ['reddit', 't1_def', 'https://www.reddit.com/r/test/comments/abc/topic/def/'],
  ])('persists the original verified %s reply ID through the shared callback', async (platform, releaseId, url) => {
    const { service, updateReplyUrl } = build({ ...draftCtx, platform });
    const getConfirmedBrowserReply = vi.fn().mockResolvedValue({ releaseId });
    Object.assign(service, { _sendModes: { getConfirmedBrowserReply } });
    await expect(service.publishExtensionReply(org, 'u1', 'r1', url, undefined, 'original-effect'))
      .resolves.toMatchObject({ state: 'PUBLISHED', replyUrl: url ?? null });
    expect(getConfirmedBrowserReply).toHaveBeenCalledWith('org-1', 'u1', 'original-effect', 'p1', platform, url);
    expect(updateReplyUrl).toHaveBeenCalledWith('org-1', 'r1', url ?? null, undefined, {
      markPublished: true, releaseId,
    });
  });

  it.each([
    ['douyin', '7716527102622846216'],
    ['xiaohongshu', '0123456789abcdef01234567'],
  ])('rejects missing, malformed and parent IDs for %s', async (platform, externalPostId) => {
    const { service, updateReplyUrl } = build({ ...draftCtx, platform, externalPostId });
    for (const releaseId of [undefined, 'wrong-id', externalPostId]) {
      Object.assign(service, { _sendModes: { getConfirmedBrowserReply: vi.fn().mockResolvedValue({ releaseId }) } });
      await expect(service.publishExtensionReply(org, 'u1', 'r1', undefined, undefined, 'write'))
        .rejects.toThrow('CONFIRMED_BROWSER_REPLY_RECEIPT_REQUIRED');
    }
    expect(updateReplyUrl).not.toHaveBeenCalled();
  });

  it.each([undefined, 'wrong-id'])('rejects YouTube callback without matching receipt (%s)', async (releaseId) => {
    const url = 'https://www.youtube.com/watch?v=5tigibIvyFo&lc=actual123';
    const { service, updateReplyUrl, postOverage } = build({ ...draftCtx, platform: 'youtube', externalPostId: '5tigibIvyFo' });
    const getConfirmedBrowserReply = vi.fn().mockResolvedValue(releaseId ? { releaseId } : null);
    Object.assign(service, { _sendModes: { getConfirmedBrowserReply } });
    await expect(service.publishExtensionReply(org, 'u1', 'r1', url, undefined, releaseId ? 'write' : undefined))
      .rejects.toThrow('CONFIRMED_BROWSER_REPLY_RECEIPT_REQUIRED');
    expect(updateReplyUrl).not.toHaveBeenCalled();
    expect(postOverage.deductIfOverage).not.toHaveBeenCalled();
  });

  it('publishes the YouTube comment with the original matching native receipt', async () => {
    const url = 'https://www.youtube.com/watch?v=5tigibIvyFo&lc=actual123';
    const { service, updateReplyUrl } = build({ ...draftCtx, platform: 'youtube', externalPostId: '5tigibIvyFo' });
    const getConfirmedBrowserReply = vi.fn().mockResolvedValue({ releaseId: 'actual123' });
    Object.assign(service, { _sendModes: { getConfirmedBrowserReply } });
    await expect(service.publishExtensionReply(org, 'u1', 'r1', url, undefined, 'write'))
      .resolves.toMatchObject({ state: 'PUBLISHED', replyUrl: url });
    expect(updateReplyUrl).toHaveBeenCalledWith('org-1', 'r1', url, undefined, { markPublished: true, releaseId: 'actual123' });
  });

  const tiktokVideoId = '7716527102622846216';
  const tiktokCommentId = '7716527102622846217';
  const tiktokVideo = `https://www.tiktok.com/@creator/video/${tiktokVideoId}`;
  const tiktokReply = `${tiktokVideo}?comment=${tiktokCommentId}`;

  it.each([
    [tiktokVideo, undefined, undefined],
    [tiktokReply, undefined, tiktokCommentId],
    [tiktokReply, 'write', '7716527102622846218'],
    [tiktokReply, 'write', undefined],
    [tiktokReply.replace(tiktokVideoId, '7716527102622846219'), 'write', tiktokCommentId],
    [`${tiktokReply}&comment=${tiktokCommentId}`, 'write', tiktokCommentId],
  ])('keeps a TikTok reply unconfirmed without an exact original receipt (%s, %s, %s)', async (url, writeId, releaseId) => {
    const { service, updateReplyUrl, claimOpportunityForReply, postOverage } = build({
      ...draftCtx, platform: 'tiktok', externalPostId: tiktokVideoId,
    });
    Object.assign(service, { _sendModes: { getConfirmedBrowserReply: vi.fn().mockResolvedValue(releaseId ? { releaseId } : null) } });
    await expect(service.publishExtensionReply(org, 'u1', 'r1', url, undefined, writeId)).rejects.toMatchObject({ status: 400 });
    expect(updateReplyUrl).not.toHaveBeenCalled();
    expect(claimOpportunityForReply).not.toHaveBeenCalled();
    expect(postOverage.deductIfOverage).not.toHaveBeenCalled();
  });

  it('settles a TikTok reply with the original matching browser receipt', async () => {
    const { service, updateReplyUrl } = build({ ...draftCtx, platform: 'tiktok', externalPostId: tiktokVideoId });
    const getConfirmedBrowserReply = vi.fn().mockResolvedValue({ releaseId: tiktokCommentId });
    Object.assign(service, { _sendModes: { getConfirmedBrowserReply } });
    await expect(service.publishExtensionReply(org, 'u1', 'r1', tiktokReply, undefined, 'write'))
      .resolves.toMatchObject({ state: 'PUBLISHED', replyUrl: tiktokReply });
    expect(getConfirmedBrowserReply).toHaveBeenCalledWith('org-1', 'u1', 'write', 'p1', 'tiktok', tiktokReply);
    expect(updateReplyUrl).toHaveBeenCalledWith('org-1', 'r1', tiktokReply, undefined, { markPublished: true, releaseId: tiktokCommentId });
  });

  it('rejects a reference to a different browser receipt', async () => {
    const { service, updateReplyUrl, postOverage } = build({ ...draftCtx, platform: 'hackernews' });
    const getConfirmedBrowserReply = vi.fn().mockResolvedValue(null);
    Object.assign(service, { _sendModes: { getConfirmedBrowserReply } });
    await expect(service.publishExtensionReply(org, 'u1', 'r1', undefined, undefined, 'other-effect'))
      .rejects.toThrow('CONFIRMED_BROWSER_REPLY_RECEIPT_REQUIRED');
    expect(updateReplyUrl).not.toHaveBeenCalled();
    expect(postOverage.deductIfOverage).not.toHaveBeenCalled();
  });

  it('does not settle or charge the same URL-less publication twice', async () => {
    const { service, updateReplyUrl, postOverage } = build({ ...draftCtx, platform: 'toutiao', state: 'PUBLISHED',
      releaseId: '7709401464397447974' });
    await expect(service.publishExtensionReply(org, 'u1', 'r1', undefined, undefined, 'original-effect'))
      .resolves.toMatchObject({ alreadyPublished: true });
    expect(updateReplyUrl).not.toHaveBeenCalled();
    expect(postOverage.deductIfOverage).not.toHaveBeenCalled();
  });

  it('backfills+publishes, claims, snapshots keywords, and charges on success', async () => {
    const {
      service,
      updateReplyUrl,
      claimOpportunityForReply,
      postOverage,
      snapshotSentReplyMatchedKeywords,
    } = build(draftCtx);

    const res = await service.publishExtensionReply(org, 'u1', 'r1', xUrl, author);

    expect(updateReplyUrl).toHaveBeenCalledWith('org-1', 'r1', xUrl, author, {
      markPublished: true,
    });
    // The claim must target the project state row the draft was saved under —
    // an omitted projectId would claim the org-level (null-project) row instead.
    expect(claimOpportunityForReply).toHaveBeenCalledWith(
      'org-1',
      'o1',
      'REPLIED',
      'proj-1'
    );
    // The draft-created reply row has no matchedKeywords; the commit point fills it.
    expect(snapshotSentReplyMatchedKeywords).toHaveBeenCalledWith(
      'org-1',
      'r1',
      'proj-1',
      'o1'
    );
    expect(postOverage.deductIfOverage).toHaveBeenCalledWith(
      'org-1',
      'u1',
      'p1',
      'engage'
    );
    expect(res).toMatchObject({ id: 'r1', state: 'PUBLISHED', replyUrl: xUrl });
  });

  it('is idempotent: an already-published reply does NOT re-write or re-charge', async () => {
    const {
      service,
      updateReplyUrl,
      claimOpportunityForReply,
      postOverage,
      snapshotSentReplyMatchedKeywords,
    } = build({ ...draftCtx, state: 'PUBLISHED', releaseURL: xUrl });

    const res = await service.publishExtensionReply(org, 'u1', 'r1', xUrl, author);

    expect(updateReplyUrl).not.toHaveBeenCalled();
    expect(claimOpportunityForReply).not.toHaveBeenCalled();
    expect(snapshotSentReplyMatchedKeywords).not.toHaveBeenCalled();
    expect(postOverage.deductIfOverage).not.toHaveBeenCalled();
    expect(res).toMatchObject({ alreadyPublished: true, state: 'PUBLISHED' });
  });

  it('still publishes + charges when the opportunity can no longer be claimed', async () => {
    const {
      service,
      claimOpportunityForReply,
      postOverage,
      snapshotSentReplyMatchedKeywords,
    } = build(draftCtx);
    claimOpportunityForReply.mockRejectedValueOnce(
      new Error('Opportunity not found or already replied')
    );

    const res = await service.publishExtensionReply(org, 'u1', 'r1', xUrl, author);

    // Claim failed but the reply is live → recorded + charged anyway, and the
    // keyword snapshot is still taken (attribution is independent of the claim).
    expect(snapshotSentReplyMatchedKeywords).toHaveBeenCalledOnce();
    expect(postOverage.deductIfOverage).toHaveBeenCalledOnce();
    expect(res).toMatchObject({ state: 'PUBLISHED', replyUrl: xUrl });
  });

  it('a snapshot failure never fails the publish', async () => {
    const { service, snapshotSentReplyMatchedKeywords, postOverage } =
      build(draftCtx);
    snapshotSentReplyMatchedKeywords.mockRejectedValueOnce(new Error('db down'));

    const res = await service.publishExtensionReply(org, 'u1', 'r1', xUrl, author);

    expect(postOverage.deductIfOverage).toHaveBeenCalledOnce();
    expect(res).toMatchObject({ state: 'PUBLISHED', replyUrl: xUrl });
  });

  it('does not charge when there is no userId on the request', async () => {
    const { service, updateReplyUrl, postOverage } = build(draftCtx);

    await service.publishExtensionReply(org, undefined, 'r1', xUrl, author);

    expect(updateReplyUrl).toHaveBeenCalledOnce();
    expect(postOverage.deductIfOverage).not.toHaveBeenCalled();
  });

  it('publishes URL-less when the extension confirmed the send but captured no permalink', async () => {
    const { service, updateReplyUrl, claimOpportunityForReply, postOverage } =
      build(draftCtx);

    const getConfirmedBrowserReply = vi.fn().mockResolvedValue({});
    Object.assign(service, { _sendModes: { getConfirmedBrowserReply } });
    const res = await service.publishExtensionReply(org, 'u1', 'r1', undefined, author, 'original-effect');
    expect(getConfirmedBrowserReply).toHaveBeenCalledWith('org-1', 'u1', 'original-effect', 'p1', 'x', undefined);

    // The commit must still land: DRAFT→PUBLISHED with releaseURL null —
    // leaving the row DRAFT is what makes a live reply re-sendable (duplicate).
    expect(updateReplyUrl).toHaveBeenCalledWith('org-1', 'r1', null, author, {
      markPublished: true,
    });
    expect(claimOpportunityForReply).toHaveBeenCalledOnce();
    expect(postOverage.deductIfOverage).toHaveBeenCalledOnce();
    expect(res).toMatchObject({ id: 'r1', state: 'PUBLISHED', replyUrl: null });
  });

  it('URL-less publish skips the author enrichment (it needs the reply URL)', async () => {
    const { service } = build(draftCtx);
    Object.assign(service, { _sendModes: { getConfirmedBrowserReply: vi.fn().mockResolvedValue({}) } });
    const postsService = (service as any)._postsService;

    await service.publishExtensionReply(org, 'u1', 'r1', undefined, undefined);

    // Background enrich resolves the author FROM the reply URL — nothing to do.
    expect(postsService.fetchEngageXAuthor).not.toHaveBeenCalled();
  });

  it.each(['x', 'toutiao'])('does not publish or bill an empty %s callback without a confirmed browser receipt', async platform => {
    const { service, updateReplyUrl, claimOpportunityForReply, postOverage } = build({ ...draftCtx, platform });
    Object.assign(service, { _sendModes: { getConfirmedBrowserReply: vi.fn().mockResolvedValue(null) } });
    await expect(service.publishExtensionReply(org, 'u1', 'r1')).rejects.toThrow('CONFIRMED_BROWSER_REPLY_RECEIPT_REQUIRED');
    expect(updateReplyUrl).not.toHaveBeenCalled();
    expect(claimOpportunityForReply).not.toHaveBeenCalled();
    expect(postOverage.deductIfOverage).not.toHaveBeenCalled();
  });

  it('preserves a reply link saved while a URL-less callback was in flight', async () => {
    const { service, updateReplyUrl, getSentReplyContext, claimOpportunityForReply, postOverage } = build(draftCtx);
    Object.assign(service, { _sendModes: { getConfirmedBrowserReply: vi.fn().mockResolvedValue({}) } });
    getSentReplyContext.mockResolvedValueOnce(draftCtx)
      .mockResolvedValueOnce({ ...draftCtx, state: 'PUBLISHED', releaseURL: xUrl });
    updateReplyUrl.mockRejectedValueOnce(Object.assign(new Error('Publication already committed'), { code: 'P2025' }));
    await expect(service.publishExtensionReply(org, 'u1', 'r1', undefined, undefined, 'original-effect'))
      .resolves.toMatchObject({ state: 'PUBLISHED', replyUrl: xUrl, alreadyPublished: true });
    expect(claimOpportunityForReply).not.toHaveBeenCalled();
    expect(postOverage.deductIfOverage).not.toHaveBeenCalled();
  });

  it('throws when the reply is not found', async () => {
    const { service } = build(null);
    await expect(
      service.publishExtensionReply(org, 'u1', 'missing', xUrl, author)
    ).rejects.toThrow(/not found/i);
  });

  it('publishes a non-X/Reddit SCANNABLE_PLATFORMS reply (linkedin) — this callback is its only path to PUBLISHED', async () => {
    // Regression: this used to reject every platform but X/Reddit, so a
    // linkedin/hackernews/devto/medium/quora reply that genuinely posted stayed
    // QUEUE forever — the extension's success callback was the only writer of
    // DRAFT/QUEUE→PUBLISHED and it always threw for these platforms.
    const { service, updateReplyUrl, claimOpportunityForReply } = build({
      ...draftCtx,
      platform: 'linkedin',
    });
    const linkedinUrl = 'https://www.linkedin.com/feed/update/urn:li:activity:123/';

    const res = await service.publishExtensionReply(
      org,
      'u1',
      'r1',
      linkedinUrl,
      undefined
    );

    expect(updateReplyUrl).toHaveBeenCalledWith(
      'org-1',
      'r1',
      linkedinUrl,
      undefined,
      { markPublished: true }
    );
    expect(claimOpportunityForReply).toHaveBeenCalledOnce();
    expect(res).toMatchObject({ state: 'PUBLISHED', replyUrl: linkedinUrl });
  });

  it('rejects a platform outside SCANNABLE_PLATFORMS entirely', async () => {
    const { service, updateReplyUrl } = build({
      ...draftCtx,
      platform: 'made-up-platform',
    });
    await expect(
      service.publishExtensionReply(org, 'u1', 'r1', xUrl, author)
    ).rejects.toThrow(/not supported for platform/i);
    expect(updateReplyUrl).not.toHaveBeenCalled();
  });

  it('rejects a linkedin URL whose domain does not match', async () => {
    const { service, updateReplyUrl } = build({
      ...draftCtx,
      platform: 'linkedin',
    });
    await expect(
      service.publishExtensionReply(org, 'u1', 'r1', xUrl, author) // an x.com URL
      // The accepted hosts come from PLATFORM_HOSTS, so the message names them.
    ).rejects.toThrow(/Invalid linkedin reply URL.*linkedin\.com/);
    expect(updateReplyUrl).not.toHaveBeenCalled();
  });
});
