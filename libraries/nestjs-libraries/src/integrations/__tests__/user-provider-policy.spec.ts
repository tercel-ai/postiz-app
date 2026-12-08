import 'reflect-metadata';
import { describe, expect, it, vi } from 'vitest';
import {
  resolveUserProviderPolicy,
  USER_PROVIDER_ALLOWLIST_KEY,
} from '../user-provider-policy';

const REGISTERED = ['x', 'reddit', 'linkedin', 'youtube'] as const;

function settings(value: unknown) {
  return { get: vi.fn().mockResolvedValue(value) };
}

describe('resolveUserProviderPolicy', () => {
  it('reads ONLY providers.user_allowed_platforms', async () => {
    const store = settings(['x']);
    await resolveUserProviderPolicy(store as never, REGISTERED);
    expect(store.get).toHaveBeenCalledExactlyOnceWith(USER_PROVIDER_ALLOWLIST_KEY);
  });

  it('treats an absent key as the unrestricted default catalog', async () => {
    for (const absent of [null, undefined]) {
      const store = settings(absent);
      await expect(
        resolveUserProviderPolicy(store as never, REGISTERED)
      ).resolves.toEqual({ source: 'default', allowedProviderIds: [...REGISTERED] });
    }
  });

  it('treats an explicit [] as a closed global catalog (never a fallback)', async () => {
    await expect(
      resolveUserProviderPolicy(settings([]) as never, REGISTERED)
    ).resolves.toEqual({ source: 'global', allowedProviderIds: [] });
  });

  it('filters a stored list down to registered providers, preserving registry order', async () => {
    await expect(
      resolveUserProviderPolicy(settings(['youtube', 'x']) as never, REGISTERED)
    ).resolves.toEqual({ source: 'global', allowedProviderIds: ['x', 'youtube'] });
  });

  it('ignores identifiers that are no longer registered', async () => {
    await expect(
      resolveUserProviderPolicy(
        settings(['removed-provider', 'reddit']) as never,
        REGISTERED
      )
    ).resolves.toEqual({ source: 'global', allowedProviderIds: ['reddit'] });
  });

  it.each([
    ['a non-array', 'x,reddit'],
    ['a numeric value', 42],
    ['an object', { x: true }],
  ])('rejects %s with INVALID_USER_PROVIDER_ALLOWLIST', async (_label, value) => {
    await expect(
      resolveUserProviderPolicy(settings(value) as never, REGISTERED)
    ).rejects.toThrow('INVALID_USER_PROVIDER_ALLOWLIST');
  });
});
