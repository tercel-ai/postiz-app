import { AsyncLocalStorage } from 'node:async_hooks';

const callbackOrigin = new AsyncLocalStorage<string>();

export function withOAuthCallbackOrigin<T>(origin: string, run: () => T): T {
  return callbackOrigin.run(origin, run);
}

export function oauthCallbackOrigin(): string {
  return callbackOrigin.getStore() ?? process.env.FRONTEND_URL!;
}
