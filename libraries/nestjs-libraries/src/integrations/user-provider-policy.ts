import type { SettingsService } from '../database/prisma/settings/settings.service';

/**
 * The ONE global platform catalog, for everything that is NOT the operation-plan
 * generator: which providers the user integration catalog exposes, which
 * platforms Engage scans, and how many platforms the per-platform draft caps are
 * sized for.
 *
 * `operation_plan.allowed_platforms` is deliberately NOT read here. That key
 * scopes only the platforms a generated plan may target — it neither widens nor
 * narrows this catalog. Keeping the two readable apart is the point: narrowing
 * plan platforms (e.g. dropping a video-only provider the generator cannot
 * produce for) must not hide providers from users or stop unrelated scans.
 */
export const USER_PROVIDER_ALLOWLIST_KEY = 'providers.user_allowed_platforms';

export type UserProviderPolicySource = 'global' | 'default';

export async function resolveUserProviderPolicy(
  settings: Pick<SettingsService, 'get'>,
  registered: readonly string[],
): Promise<{ source: UserProviderPolicySource; allowedProviderIds: string[] }> {
  const configured = await settings.get(USER_PROVIDER_ALLOWLIST_KEY);

  // Absent = the catalog is unrestricted. An explicitly stored `[]` is the
  // opposite: it hides every provider (see the setting's own description).
  if (configured === null || configured === undefined) {
    return { source: 'default', allowedProviderIds: [...registered] };
  }
  if (!Array.isArray(configured)) throw new Error('INVALID_USER_PROVIDER_ALLOWLIST');

  return {
    source: 'global',
    allowedProviderIds: registered.filter((id) => configured.includes(id)),
  };
}
