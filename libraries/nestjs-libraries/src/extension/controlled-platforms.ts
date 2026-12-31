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
