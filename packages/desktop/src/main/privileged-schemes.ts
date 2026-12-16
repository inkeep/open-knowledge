import { APP_SHELL_SCHEME } from '@inkeep/openknowledge-core';
import { APP_SCHEME_PRIVILEGES } from './app-scheme.ts';
import { CLOUD_RENDER_SCHEME, CLOUD_RENDER_SCHEME_PRIVILEGES } from './cloud/render-scheme.ts';

type SchemePrivileges = typeof APP_SCHEME_PRIVILEGES | typeof CLOUD_RENDER_SCHEME_PRIVILEGES;

export interface PrivilegedSchemeRegistrar {
  registerSchemesAsPrivileged(
    schemes: Array<{ scheme: string; privileges: SchemePrivileges }>,
  ): void;
}

// UPSTREAM(electron@45.8.0): registerSchemesAsPrivileged runs once and only before ready, so every privileged scheme joins this one call.
export function registerPrivilegedSchemes(protocol: PrivilegedSchemeRegistrar): void {
  protocol.registerSchemesAsPrivileged([
    { scheme: CLOUD_RENDER_SCHEME, privileges: CLOUD_RENDER_SCHEME_PRIVILEGES },
    { scheme: APP_SHELL_SCHEME, privileges: APP_SCHEME_PRIVILEGES },
  ]);
}
