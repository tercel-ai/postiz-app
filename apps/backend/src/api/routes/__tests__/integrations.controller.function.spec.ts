import 'reflect-metadata';
import type { Organization } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { IntegrationsController } from '../integrations.controller';

function createController() {
  const integrationService = {
    getIntegrationById: vi.fn().mockResolvedValue({
      id: 'integration-1',
      providerIdentifier: 'x',
      token: 'token',
      internalId: 'internal-1',
    }),
  };
  const manager = {
    getSocialIntegration: () => ({
      fetchTweet: vi.fn().mockResolvedValue({ id: 'tweet-1' }),
      getClient: vi.fn().mockResolvedValue({ private: true }),
    }),
  };
  const controller = new IntegrationsController(
    manager as never,
    integrationService as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never
  );
  return { controller, manager };
}

describe('IntegrationsController.functionIntegration allowlist', () => {
  const org = { id: 'org-1' } as Organization;

  it('dispatches an allowlisted provider method', async () => {
    const { controller } = createController();
    await expect(
      controller.functionIntegration(org, {
        name: 'fetchTweet',
        id: 'integration-1',
        data: { url: 'https://x.com/u/status/1' },
      } as never)
    ).resolves.toEqual({ id: 'tweet-1' });
  });

  it.each(['getClient', 'refreshToken', 'generateAuthUrl', 'autoRepostPost'])(
    'refuses the internal provider method %s',
    async (name) => {
      const { controller } = createController();
      await expect(
        controller.functionIntegration(org, {
          name,
          id: 'integration-1',
          data: {},
        } as never)
      ).rejects.toThrow('Function not allowed');
    }
  );
});
