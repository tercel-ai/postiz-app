import 'reflect-metadata';
import { ServiceUnavailableException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import { IntegrationsController } from '../integrations.controller';
import { USER_PROVIDER_ALLOWLIST_KEY } from '@gitroom/nestjs-libraries/integrations/user-provider-policy';

const REGISTERED = ['x', 'reddit', 'linkedin', 'youtube'];

function createController(settings: { get: ReturnType<typeof vi.fn> } | undefined) {
  const manager = {
    getAllowedSocialsIntegrations: () => [...REGISTERED],
    getAllIntegrations: vi.fn(async (allowed: string[]) => ({
      social: allowed.map((identifier) => ({ identifier })),
    })),
  };
  const controller = new IntegrationsController(
    manager as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    undefined,
    undefined,
    settings as never
  );
  return { controller, manager };
}

describe('IntegrationsController.getIntegrations', () => {
  it('returns every registered provider when the catalog is absent — even with a populated plan allowlist', async () => {
    const values = new Map<string, unknown>([
      ['operation_plan.allowed_platforms', ['x']],
    ]);
    const get = vi.fn(async (key: string) => values.get(key) ?? null);
    const { controller, manager } = createController({ get });

    await expect(controller.getIntegrations()).resolves.toEqual({
      social: REGISTERED.map((identifier) => ({ identifier })),
      allowedProviderIds: [...REGISTERED],
    });
    // The plan allowlist is present but must never be consulted here.
    expect(get).toHaveBeenCalledExactlyOnceWith(USER_PROVIDER_ALLOWLIST_KEY);
    expect(manager.getAllIntegrations).toHaveBeenCalledWith([...REGISTERED]);
  });

  it('hides every provider for an explicit []', async () => {
    const { controller, manager } = createController({
      get: vi.fn().mockResolvedValue([]),
    });

    await expect(controller.getIntegrations()).resolves.toEqual({
      social: [],
      allowedProviderIds: [],
    });
    expect(manager.getAllIntegrations).toHaveBeenCalledWith([]);
  });

  it('narrows the catalog to a stored list, preserving registry order', async () => {
    const { controller } = createController({
      get: vi.fn().mockResolvedValue(['youtube', 'x']),
    });

    await expect(controller.getIntegrations()).resolves.toEqual({
      social: [{ identifier: 'x' }, { identifier: 'youtube' }],
      allowedProviderIds: ['x', 'youtube'],
    });
  });

  it('rejects a non-array stored catalog with INVALID_USER_PROVIDER_ALLOWLIST', async () => {
    const { controller } = createController({
      get: vi.fn().mockResolvedValue('x,reddit'),
    });

    await expect(controller.getIntegrations()).rejects.toThrow(
      'INVALID_USER_PROVIDER_ALLOWLIST'
    );
  });

  it('fails closed when the policy wiring is unavailable', async () => {
    const { controller } = createController(undefined);

    await expect(controller.getIntegrations()).rejects.toBeInstanceOf(
      ServiceUnavailableException
    );
  });
});
