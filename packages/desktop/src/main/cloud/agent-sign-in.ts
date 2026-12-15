import { fetchCloudRelease, trustedCloudOrigin } from '@inkeep/openknowledge-core/cloud-auth';
import type { CloudRelease } from '@inkeep/openknowledge-core/cloud-constants';
import { readFederatedMcpPointer } from '@inkeep/openknowledge-core/server';
import { type DesktopLogger, getLogger } from '../desktop-logger.ts';
import type { FrontDoorAuth } from './front-door-auth.ts';

declare const __OK_CLOUD_ORIGIN__: string | undefined;

const reportedInvalidOrigins = new Set<string>();

export function configuredCloudOrigin(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return trustedCloudOrigin(
    env.OK_CLOUD_ORIGIN,
    typeof __OK_CLOUD_ORIGIN__ === 'string' ? __OK_CLOUD_ORIGIN__ : undefined,
    (value) => {
      if (reportedInvalidOrigins.has(value)) return;
      reportedInvalidOrigins.add(value);
      getLogger('cloud').warn(
        { variable: 'OK_CLOUD_ORIGIN', value },
        'cloud.front-door.origin-invalid',
      );
    },
  );
}

export async function hostedCloudRelease(
  origin: string | undefined = configuredCloudOrigin(),
): Promise<CloudRelease | null> {
  return origin === undefined ? null : fetchCloudRelease(origin);
}

export function launcherAccountOrigin(sources: {
  readonly knownProjectUrls: readonly string[];
  readonly savedResource: string | undefined;
  readonly configuredOrigin: string | undefined;
}): string | undefined {
  const source = sources.configuredOrigin ?? sources.savedResource ?? sources.knownProjectUrls[0];
  return source === undefined ? undefined : new URL(source).origin;
}

export interface AgentSignInDeps {
  readonly frontDoor: FrontDoorAuth;
  readonly home: () => string;
  readonly externalAgentConnected: (home: string) => boolean;
  readonly configuredOrigin: string | undefined;
  readonly logger: DesktopLogger;
}

export type AgentSignIn = ReturnType<typeof createAgentSignIn>;

export function createAgentSignIn(deps: AgentSignInDeps) {
  const originByAgentKey = new Map<string, string>();

  function connect(origin: string, options: { readonly forInAppAgent: boolean }): void {
    const home = deps.home();
    if (!options.forInAppAgent && !deps.externalAgentConnected(home)) {
      deps.logger.info({ origin }, 'cloud.front-door.skipped-no-agent-connected');
      return;
    }
    const saved = readFederatedMcpPointer(home);
    const interactive = saved === undefined || new URL(saved.resource).origin !== origin;
    deps.logger.info(
      { origin, interactive, forInAppAgent: options.forInAppAgent },
      'cloud.front-door.connect-started',
    );
    void deps.frontDoor
      .ensure(origin, { interactive })
      .then((signedIn) =>
        signedIn || interactive || !options.forInAppAgent
          ? signedIn
          : deps.frontDoor.ensure(origin, { interactive: true }),
      )
      .then((signedIn) =>
        deps.logger.info({ origin, signedIn }, 'cloud.front-door.connect-settled'),
      )
      .catch((err: unknown) =>
        deps.logger.warn(
          { err: err instanceof Error ? err : new Error(String(err)) },
          'cloud.front-door.connect-failed',
        ),
      );
  }

  return {
    brainOpened(origin: string): void {
      connect(origin, { forInAppAgent: false });
    },
    rememberAgentBrain(key: string, origin: string): void {
      originByAgentKey.set(key, origin);
    },
    threadStarted(key: string): void {
      const origin = originByAgentKey.get(key);
      if (origin !== undefined) connect(origin, { forInAppAgent: true });
    },
    signInFromLink(): boolean {
      const origin = deps.configuredOrigin;
      if (origin === undefined) {
        deps.logger.warn({}, 'cloud.front-door.sign-in-link-without-origin');
        return false;
      }
      connect(origin, { forInAppAgent: true });
      return true;
    },
  };
}
