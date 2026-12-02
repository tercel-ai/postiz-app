import { configDefaults, defineConfig } from 'vitest/config';
import path from 'path';

export default defineConfig({
  resolve: {
    alias: {
      '@gitroom/nestjs-libraries': path.resolve(
        __dirname,
        'libraries/nestjs-libraries/src'
      ),
      '@gitroom/helpers': path.resolve(__dirname, 'libraries/helpers/src'),
      '@gitroom/backend': path.resolve(__dirname, 'apps/backend/src'),
      '@gitroom/react': path.resolve(
        __dirname,
        'libraries/react-shared-libraries/src'
      ),
      '@gitroom/plugins': path.resolve(__dirname, 'libraries/plugins/src'),
      '@gitroom/extension': path.resolve(__dirname, 'apps/extension/src'),
    },
  },
  test: {
    globals: false,
    environment: 'node',
    setupFiles: ['dotenv/config'],
    // Keep the default test command offline and exclude the frozen extension.
    exclude: [
      ...configDefaults.exclude,
      'apps/extension/**',
      '**/*.sql.spec.ts',
      '**/probe-flairs.spec.ts',
      '**/engage-normalize-sql-parity.spec.ts',
    ],
  },
});
