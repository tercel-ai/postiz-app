import { execFileSync } from 'node:child_process';
import { it } from 'vitest';

it('retains the Nest injection token when settings loads before scan config', () => {
  // Vitest transforms decorators differently. Load both providers in a fresh
  // CommonJS process with the backend compiler's decorator metadata enabled.
  const verify = `
    const assert = require('node:assert/strict');
    const { SettingsService } = require('./libraries/nestjs-libraries/src/database/prisma/settings/settings.service');
    const { EngageScanConfigService } = require('./libraries/nestjs-libraries/src/engage/engage-scan-config.service');
    assert.equal(Reflect.getMetadata('design:paramtypes', EngageScanConfigService)[0], SettingsService);
  `;
  execFileSync(process.execPath, ['-r', 'ts-node/register', '-r', 'tsconfig-paths/register', '-e', verify], {
    env: { ...process.env, TS_NODE_PROJECT: 'apps/backend/tsconfig.build.json', TS_NODE_TRANSPILE_ONLY: '1' },
  });
});
