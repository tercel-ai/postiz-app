import { parseRedditCommentId } from '../engage/reddit-url';
import { parseDevtoCommentShortId } from '../engage/devto-url';

export const canonicalControlledPlatform = (platform: string) => platform === 'linkedin-page' ? 'linkedin' : platform;

export const CONTROLLED_REPLY_PLATFORMS = [
  'x', 'reddit', 'linkedin', 'medium', 'quora', 'hackernews', 'devto', 'toutiao', 'youtube', 'tiktok', 'douyin', 'xiaohongshu',
] as const;
export const CONTROLLED_SEND_PLATFORMS = CONTROLLED_REPLY_PLATFORMS;

export function controlledReplySettings(platform: string, id: string, url?: string) {
  platform = canonicalControlledPlatform(platform);
  if (platform === 'x') return { reply_to_tweet_id: id };
  if (platform === 'reddit') return { replyToId: id };
  if (!(CONTROLLED_REPLY_PLATFORMS as readonly string[]).includes(platform)) return null;
  return { replyToId: id, ...(url ? { replyUrl: url } : {}) };
}

export function xhsDetailId(value: string): string | undefined {
  const id = /^https:\/\/www\.xiaohongshu\.com\/explore\/([a-f0-9]{24})\?/.exec(value)?.[1];
  if (!id || value.length > 2048 || /[#\\\s]/.test(value)) return;
  // Parse the raw query so a literal '+' in a token stays a plus.
  const seen = new Set<string>();
  for (const pair of value.slice(value.indexOf('?') + 1).split('&')) {
    const separator = pair.indexOf('=');
    if (separator < 1) return;
    const key = pair.slice(0, separator);
    if (!['xsec_token', 'xsec_source', 'source', 'type', 'app_platform', 'share_from_user',
      'share_id', 'share_channel', 'share_source'].includes(key) || seen.has(key)) return;
    let field: string;
    try { field = decodeURIComponent(pair.slice(separator + 1)); } catch { return; }
    if (!(['xsec_token', 'xsec_source', 'source'].includes(key) ? /^[\w.+/=-]+$/ : /^[\w.-]+$/).test(field)) return;
    seen.add(key);
  }
  return seen.has('xsec_token') ? id : undefined;
}

export function hasControlledReplyTarget(platform: string, settings: Record<string, unknown>) {
  platform = canonicalControlledPlatform(platform);
  if (platform === 'x') return typeof settings.reply_to_tweet_id === 'string' && !!settings.reply_to_tweet_id;
  if (platform === 'reddit') return typeof settings.replyToId === 'string' && !!settings.replyToId;
  // Opaque external IDs alone cannot reconstruct every platform's target URL.
  if (!(CONTROLLED_REPLY_PLATFORMS as readonly string[]).includes(platform) || typeof settings.replyUrl !== 'string') return false;
  try {
    const url = new URL(settings.replyUrl);
    if (platform === 'xiaohongshu') {
      const detail = xhsDetailId(settings.replyUrl);
      if (detail) return detail === settings.replyToId;
      const keyword = decodeURIComponent(url.searchParams.get('keyword') || '');
      const id = url.hash.slice(1);
      return !!keyword.trim() && /^[a-f0-9]{24}$/.test(id) && settings.replyToId === id &&
        settings.replyUrl === 'https://www.xiaohongshu.com/search_result_ai?keyword=' +
          encodeURIComponent(encodeURIComponent(keyword)) + '&source=web_explore_feed#' + id;
    }
    if (platform === 'douyin') {
      const id = /^https:\/\/www\.douyin\.com\/(?:video|note)\/([1-9]\d{17,19})$/.exec(settings.replyUrl)?.[1];
      return !!id && settings.replyToId === id;
    }
    if (platform === 'tiktok') {
      const id = /^\/@[a-z\d_.]{1,24}\/video\/(\d{18,20})\/?$/i.exec(url.pathname)?.[1];
      return url.origin === 'https://www.tiktok.com' && !url.username && !url.password &&
        !!id && settings.replyToId === id && !url.searchParams.has('comment') && !url.searchParams.has('comment_id');
    }
    if (platform === 'youtube') {
      const ids = url.searchParams.getAll('v');
      return url.origin === 'https://www.youtube.com' && !url.username && !url.password &&
        url.pathname === '/watch' && ids.length === 1 && /^[\w-]{11}$/.test(ids[0]) &&
        settings.replyToId === ids[0] && !url.searchParams.has('lc');
    }
    const hosts: Record<string, string[]> = {
      linkedin: ['linkedin.com', 'www.linkedin.com', 'lnkd.in'],
      medium: ['medium.com', 'www.medium.com'], quora: ['quora.com', 'www.quora.com'],
      hackernews: ['news.ycombinator.com'], devto: ['dev.to', 'www.dev.to'], toutiao: ['www.toutiao.com'],
    };
    const knownHost = !!hosts[platform]?.includes(url.hostname) ||
      (platform === 'quora' && /^[a-z0-9-]+\.quora\.com$/.test(url.hostname));
    // Medium custom publications are addressed through their canonical story ID.
    const mediumStory = platform === 'medium' && /(?:\/p\/|[-/])[a-f0-9]{12}(?:\/|$)/i.test(url.pathname);
    if (platform === 'toutiao' && !/^\/w\/[1-9]\d*\/?$/.test(url.pathname)) return false;
    return url.protocol === 'https:' && !url.username && !url.password && !url.port &&
      (knownHost || mediumStory) && url.pathname !== '/';
  } catch { return false; }
}

export function usesCommentAnchor(platform: string) {
  return platform === 'xiaohongshu' || platform === 'douyin' || platform === 'toutiao';
}

// A locator supplements the platform receipt. Never accept a parent URL alone.
export function matchesCommentReceipt(platform: string, parent: unknown, id?: string, url?: string, target?: string) {
  const pattern = platform === 'xiaohongshu' ? /^[a-f0-9]{24}$/ :
    platform === 'douyin' ? /^[1-9]\d{17,19}$/ : /^[1-9]\d*$/;
  if (!usesCommentAnchor(platform) || typeof id !== 'string' || !pattern.test(id) || id === parent) return false;
  if (platform === 'toutiao' && target && new URL(target).pathname.split('/')[2] !== parent) return false;
  if (url === undefined) return true;
  if (typeof parent !== 'string' || !pattern.test(parent) || url.length > 2048 || url === target) return false;
  const [detail, anchor, ...extra] = url.split('#');
  if (extra.length || anchor !== 'comment-' + id) return false;
  if (platform === 'xiaohongshu') return xhsDetailId(detail) === parent;
  if (platform === 'douyin') return (!target || detail === target) &&
    (detail === 'https://www.douyin.com/video/' + parent || detail === 'https://www.douyin.com/note/' + parent);
  return detail === 'https://www.toutiao.com/w/' + parent + '/';
}

/** Validate a saved comment against its frozen parent. Native video and note receipts
 * also pass the existing outcome checks before settlement. */
export function matchesReviewedComment(
  platform: string, settings: { replyUrl?: string; replyToId?: string; reply_to_tweet_id?: string },
  targetUrl: string, account: { id?: string; handle?: string }, id: string, url?: string
) {
  if (!id || id !== id.trim() || !hasControlledReplyTarget(platform, settings) ||
      (platform !== 'x' && platform !== 'reddit' && targetUrl !== settings.replyUrl) ||
      id === settings.replyToId || id === settings.reply_to_tweet_id || url === targetUrl) return false;
  if (usesCommentAnchor(platform)) return matchesCommentReceipt(platform, settings.replyToId, id, url, targetUrl);
  if (platform === 'youtube' || platform === 'tiktok') return !!url;
  try {
    const target = new URL(targetUrl);
    if (target.protocol !== 'https:' || target.username || target.password || target.port) return false;
    const parent = target.pathname.replace(/\/$/, '');
    if (platform === 'reddit') {
      const thread = /^\/(?:r\/[a-z0-9_]+\/)?comments\/([a-z0-9]+)(?:\/[^/]+)?(?:\/([a-z0-9]+))?$/i;
      const original = thread.exec(parent);
      if (!original || !['reddit.com', 'old.reddit.com'].includes(target.hostname.replace(/^www\./, ''))) return false;
      const parentId = original[2] ? 't1_' + original[2] : 't3_' + original[1];
      const storedParent = /^t[13]_/.test(settings.replyToId ?? '') ? settings.replyToId : 't3_' + settings.replyToId;
      if (parentId !== storedParent || !/^t1_[a-z0-9]+$/.test(id)) return false;
      if (url === undefined) return true;
      const link = new URL(url);
      const reply = thread.exec(link.pathname.replace(/\/$/, ''));
      return link.protocol === 'https:' && !link.username && !link.password && !link.port &&
        ['www.reddit.com', 'reddit.com'].includes(link.hostname) && reply?.[1] === original[1] &&
        id === 't1_' + parseRedditCommentId(url) && id === 't1_' + reply[2];
    }
    if (!url) return false;
    const link = new URL(url);
    if (link.protocol !== 'https:' || link.username || link.password || link.port || link.hash) return false;
    const host = link.hostname.replace(/^www\./, '');
    const handle = account.handle?.replace(/^@/, '').toLowerCase();
    switch (platform) {
      case 'x': {
        const original = /^\/(?:[a-z0-9_]{1,15}|i\/web)\/status\/([1-9]\d*)$/i.exec(parent);
        const reply = /^\/([a-z0-9_]{1,15})\/status\/([1-9]\d*)$/i.exec(link.pathname);
        return ['x.com', 'twitter.com'].includes(target.hostname.replace(/^www\./, '')) &&
          original?.[1] === settings.reply_to_tweet_id && link.host === 'x.com' && !link.search &&
          reply?.[2] === id;
      }
      case 'linkedin': {
        const urns = link.searchParams.getAll('commentUrn');
        const dash = link.searchParams.getAll('dashCommentUrn');
        const match = /^urn:li:comment:\((?:urn:li:)?(?:activity|share|ugcPost):(\d+),(\d+)\)$/.exec(id)
          ?? /^urn:li:fsd_comment:\((\d+),urn:li:(?:activity|share|ugcPost):(\d+)\)$/.exec(id);
        const activity = /^\/feed\/update\/urn:li:(?:activity|share|ugcPost):(\d+)\/?$/.exec(link.pathname)?.[1];
        const short = /^\/p\/([A-Za-z0-9_-]+)$/.exec(parent);
        // Only the browser can resolve a shortlink. The coordinator also requires its exact saved permalink.
        const sameParent = short
          ? settings.replyToId === 'p-' + short[1]
          : activity === (/urn:li:(?:activity|share|ugcPost):(\d+)/.exec(parent)?.[1] ?? settings.replyToId);
        return host === 'linkedin.com' && !!match && !!activity && sameParent &&
          (id.startsWith('urn:li:fsd_') ? match[2] : match[1]) === activity && match[1] !== match[2] &&
          urns.length + dash.length === 1 &&
          (id.startsWith('urn:li:fsd_') ? dash[0] : urns[0]) === id;
      }
      case 'medium':
        return host === 'medium.com' && !link.search && /^[a-f0-9]{12}$/.test(id) &&
          link.pathname.startsWith('/@' + account.id + '/') && link.pathname.endsWith('-' + id) &&
          /^\/@[a-z0-9_.-]+\/[^/]+-[a-f0-9]{12}$/i.test(link.pathname) && !parent.endsWith(id);
      case 'quora':
        return host === target.hostname.replace(/^www\./, '') && link.pathname.replace(/\/$/, '') === parent &&
          /^[1-9]\d*$/.test(id) && link.searchParams.getAll('comment_id').length === 1 && link.searchParams.get('comment_id') === id;
      case 'hackernews':
        return /^[1-9]\d*$/.test(id) && target.pathname === '/item' && target.searchParams.getAll('id').length === 1 &&
          target.searchParams.get('id') === settings.replyToId &&
          url === 'https://news.ycombinator.com/item?id=' + id;
      case 'devto':
        return host === 'dev.to' && !!handle && !link.search && /^[a-z0-9]+$/i.test(id) && parseDevtoCommentShortId(url) === id &&
          link.pathname.toLowerCase() === '/' + handle + '/comment/' + id.toLowerCase();
      default:
        return false;
    }
  } catch { return false; }
}
