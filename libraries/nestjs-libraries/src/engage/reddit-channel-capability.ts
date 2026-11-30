import { createHash } from 'node:crypto';

// What a subreddit REQUIRES of a post, cached on the monitored-channel row.
//
// Why this is observed rather than fetched: Reddit's flair endpoints
// (/r/<sub>/api/link_flair[_v2].json) answer USER_REQUIRED to any unauthenticated
// caller — verified 2026-08-12 against r/ClaudeAI through the loid + proxy path,
// in a run where /r/<sub>/about.json returned 200, so the rejection is Reddit's
// auth check and not the WAF. The OAuth route that WOULD answer needs Reddit API
// credentials this deployment does not have, so no server-side call can read a
// flair list at all. The browser extension observes it using the signed-in
// Reddit session. This module stores those observations for plan generation.
//
// Storage lives on EngageTrackedAccount.metadata (an unstructured Json column)
// under a `reddit` sub-object rather than flattened beside the existing
// description/url/avatar keys: those are DISPLAY data written once at add time
// by redditSearch, these are PUBLISHING data written after the fact by whoever
// observed them. Different writers, different lifetimes — flattening would have
// them overwrite each other.

/**
 * One option from a subreddit's post-flair picker.
 *
 * The cache stores labels for plan selection. The executor resolves them
 * against the signed-in account's live Reddit templates before submission.
 */
export interface RedditFlairOption {
  /** Visible text, in Reddit's own casing and including any emoji. */
  label: string;
}

export interface RedditChannelCapability {
  /**
   * The subreddit's post-flair options. A SNAPSHOT: whoever writes it replaces
   * the whole list (see mergeRedditCapability). Absent = never observed, which
   * is not the same as "this subreddit has no flairs".
   */
  flairs?: RedditFlairOption[];
  flairTemplates?: Array<{ id: string; label: string }>;
  /** The option list observation time. Null means its legacy date is unknown. */
  flairsObservedAt?: string | null;
  /** Whether an observed community rule requires flair. */
  flairRequired?: boolean;
  /** The requirement observation time. Null means its legacy date is unknown. */
  flairRequiredObservedAt?: string | null;
  /** Observed POST_GUIDANCE_VALIDATION_FAILED — the title needs a tag. */
  titleTagRequired?: boolean;
  /** ISO timestamp of the observation this record came from. */
  observedAt?: string;
  /**
   * Which path observed it. Only the extension can — see RedditFlairOption —
   * so this is single-valued today and exists to keep the stored record
   * self-describing and to make widening it non-breaking.
   */
  source?: 'extension';
}

const MAX_FLAIRS = 100;
const MAX_LABEL_LENGTH = 128;

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function readFlairs(value: unknown): RedditFlairOption[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const options: RedditFlairOption[] = [];
  for (const entry of value) {
    const record = asRecord(entry);
    const label = typeof record.label === 'string' ? record.label.trim() : '';
    if (!label) continue;
    options.push({ label: label.slice(0, MAX_LABEL_LENGTH) });
    if (options.length >= MAX_FLAIRS) break;
  }
  return options.length || !value.length ? options : undefined;
}

function fieldObservedAt(value: unknown, legacyObservedAt: string | undefined) {
  if (value === undefined) return legacyObservedAt;
  return typeof value === 'string' ? value : null;
}

/**
 * Read the capability record out of a row's raw `metadata`.
 *
 * Defensive on every key: the column is schema-less Json written by several
 * unrelated paths (and, for the flair list, ultimately by DOM scraping), so any
 * shape has to degrade to "not observed" rather than throw. An absent key and a
 * malformed one are deliberately indistinguishable to callers — both mean the
 * value cannot be trusted, and there is nothing a caller could do differently.
 */
export function readRedditCapability(metadata: unknown): RedditChannelCapability {
  const reddit = asRecord(asRecord(metadata).reddit);
  const flairs = readFlairs(reddit.flairs);
  const flairTemplates = Array.isArray(reddit.flairTemplates) ? reddit.flairTemplates.filter((item: any) =>
    typeof item?.id === 'string' && /^[a-z0-9-]{1,36}$/i.test(item.id) &&
    typeof item?.label === 'string' && item.label.trim().length > 0 && item.label.trim().length <= 128
  ).slice(0, 100).map((item: any) => ({ id: item.id, label: item.label.trim() })) : undefined;
  const flairRequired = typeof reddit.flairRequired === 'boolean' ? reddit.flairRequired : undefined;
  const observedAt = typeof reddit.observedAt === 'string' ? reddit.observedAt : undefined;
  const flairsObservedAt = fieldObservedAt(reddit.flairsObservedAt, observedAt);
  const flairRequiredObservedAt = fieldObservedAt(reddit.flairRequiredObservedAt, observedAt);
  return {
    ...(flairs !== undefined ? {
      flairs,
      ...(flairTemplates !== undefined ? { flairTemplates } : {}),
      ...(flairsObservedAt !== undefined ? { flairsObservedAt } : {}),
    } : {}),
    ...(flairRequired !== undefined ? {
      flairRequired,
      ...(flairRequiredObservedAt !== undefined ? { flairRequiredObservedAt } : {}),
    } : {}),
    ...(typeof reddit.titleTagRequired === 'boolean'
      ? { titleTagRequired: reddit.titleTagRequired }
      : {}),
    ...(observedAt !== undefined ? { observedAt } : {}),
    ...(reddit.source === 'extension' ? { source: reddit.source } : {}),
  };
}

/**
 * Fold one observation into a row's existing `metadata`, returning the whole
 * new metadata object (keys outside `reddit` are passed through untouched).
 *
 * Merge rules, which are the point of this function:
 *   - `flairs` REPLACES the stored list, never merges into it. The list is a
 *     snapshot of what the subreddit offers right now; union-ing would keep a
 *     flair alive in our cache forever after the mods deleted it.
 *   - the booleans are only written when the patch states them. `undefined`
 *     means "this observation did not cover it", NOT false — a publish that
 *     succeeded says nothing about whether flair is required, and must not
 *     silently clear a `flairRequired: true` learned from a real rejection.
 *   - Options and the flair requirement get separate timestamps. Preserve
 *     their legacy dates before advancing the record-wide observation time.
 */
export function mergeRedditCapability(
  metadata: unknown,
  patch: RedditChannelCapability,
  observedAt: string
): Record<string, unknown> {
  const existingMetadata = asRecord(metadata);
  const existing = readRedditCapability(metadata);
  const newFlairs = readFlairs(patch.flairs);
  const newFlairRequired = typeof patch.flairRequired === 'boolean' ? patch.flairRequired : undefined;
  const flairs = newFlairs ?? existing.flairs;
  const flairRequired = newFlairRequired ?? existing.flairRequired;

  const next: RedditChannelCapability = {
    ...(flairs !== undefined ? {
      flairs,
      ...(newFlairs !== undefined
        ? (patch.flairTemplates !== undefined ? { flairTemplates: patch.flairTemplates } : {})
        : (existing.flairTemplates !== undefined ? { flairTemplates: existing.flairTemplates } : {})),
      flairsObservedAt: newFlairs !== undefined ? observedAt : existing.flairsObservedAt ?? null,
    } : {}),
    ...(flairRequired !== undefined ? {
      flairRequired,
      flairRequiredObservedAt: newFlairRequired !== undefined ? observedAt : existing.flairRequiredObservedAt ?? null,
    } : {}),
    ...(typeof patch.titleTagRequired === 'boolean'
      ? { titleTagRequired: patch.titleTagRequired }
      : typeof existing.titleTagRequired === 'boolean'
      ? { titleTagRequired: existing.titleTagRequired }
      : {}),
    observedAt,
    source: patch.source ?? existing.source ?? 'extension',
  };

  return { ...existingMetadata, reddit: next };
}

// Multiple templates with the same visible label cannot be verified at send time.
export function usableRedditFlairLabels(labels: string[]) {
  const options = labels.map((label) => label.trim()).filter(Boolean);
  const keyOf = (label: string) => label.replace(/\s+/g, ' ').toLowerCase();
  const counts = new Map<string, number>();
  for (const label of options) {
    const key = keyOf(label);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return options.filter((label) => counts.get(keyOf(label)) === 1);
}

/** Identify the effective set supplied to the selector, regardless of display order. */
export function redditFlairOptionsRevision(labels: string[] | undefined): string | undefined {
  if (labels === undefined) return undefined;
  return createHash('sha256').update(JSON.stringify(usableRedditFlairLabels(labels).sort())).digest('hex');
}

const normalizeLabel = (s: string): string =>
  s.replace(/\s+/g, ' ').trim().toLowerCase();

// Emoji, pictographs, symbol glyphs, and the invisible variation-selector /
// ZWJ glue that composes them. Flair labels routinely carry these ("📰News",
// "⇄ Transfer News" on r/football) and a generated label never does.
const DECORATION_RE = /[\p{Extended_Pictographic}\p{So}\p{Sk}️‍]/gu;

const coreLabel = (s: string): string =>
  normalizeLabel(s).replace(DECORATION_RE, '').replace(/\s+/g, ' ').trim();

/**
 * Resolve a proposed flair label against a subreddit's real option set, or null
 * when it matches nothing.
 *
 * Same two-pass rule the extension applies inside the submit page
 * (selectRedditFlairInPage), and deliberately so: whatever this returns is what
 * the extension will later have to find on the page, so a label this accepts and
 * that rejects would just be a hand-off with extra steps. Exact whole-text
 * first; only then a decoration-stripped comparison, and only when exactly one
 * option survives it — stripping emoji can make two distinct flairs collide, and
 * picking either would file a post under a topic nobody chose.
 *
 * Returns the OPTION, not the input: callers should carry Reddit's own text
 * forward so the extension's exact-match pass hits instead of relying on its
 * decoration-stripping fallback.
 */
export function matchRedditFlairLabel(
  proposed: string | null | undefined,
  options: RedditFlairOption[] | undefined
): RedditFlairOption | null {
  const want = normalizeLabel(proposed || '');
  if (!want || !options?.length) return null;

  const exact = options.find((o) => normalizeLabel(o.label) === want);
  if (exact) return exact;

  const core = coreLabel(want);
  if (!core) return null;
  const hits = options.filter((o) => coreLabel(o.label) === core);
  return hits.length === 1 ? hits[0] : null;
}

/**
 * True when the patch carries nothing worth a database write. Callers use this
 * to skip a no-op UPDATE — the extension reports after every publish attempt,
 * and most of those attempts observe nothing new.
 */
export function isEmptyRedditCapability(patch: RedditChannelCapability): boolean {
  return (
    readFlairs(patch.flairs) === undefined &&
    typeof patch.flairRequired !== 'boolean' &&
    typeof patch.titleTagRequired !== 'boolean'
  );
}
