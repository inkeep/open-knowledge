import { win32 } from 'node:path';
import { type HostCliInvocation, isDevChannel } from '@inkeep/openknowledge-core/constants/product';
import { DESKTOP_VARIANT } from '../shared/desktop-variant.ts';
import { wrapperPathInBundle } from './bundle-paths.ts';

export type { HostCliInvocation };

export interface ResolveLocalOpCliInvocationInput {
  readonly platform: NodeJS.Platform;
  readonly cliCommandName?: string;
  readonly isPackaged: boolean;
  readonly execPath: string;
  readonly resourcesPath: string;
  readonly parentEnv: Readonly<Record<string, string | undefined>>;
  readonly workspaceCliEntry: string;
  readonly workspaceCliBuilt: boolean;
}

function bundledCliEntryOnWindows(resourcesPath: string): string {
  return win32.join(resourcesPath, 'cli', 'dist', 'cli.mjs');
}

export function resolveLocalOpCliInvocation(
  input: ResolveLocalOpCliInvocationInput,
): HostCliInvocation | undefined {
  if (!input.isPackaged) {
    if (input.parentEnv.OK_LOCAL_DEV_PROFILE !== undefined) {
      if (!input.workspaceCliBuilt) {
        throw new Error(
          'The workspace CLI is not built. Run pnpm build in the checkout, then restart this dev build.',
        );
      }
      return { cliArgs: ['node', input.workspaceCliEntry] };
    }
    if (!isDevChannel(input.parentEnv)) {
      return { cliArgs: [input.cliCommandName ?? DESKTOP_VARIANT.cliCommandName] };
    }
    return input.workspaceCliBuilt ? { cliArgs: ['node', input.workspaceCliEntry] } : undefined;
  }
  if (input.platform === 'win32') {
    const nodeOptions = input.parentEnv.NODE_OPTIONS;
    return {
      cliArgs: [input.execPath, bundledCliEntryOnWindows(input.resourcesPath)],
      cliEnv: {
        ELECTRON_RUN_AS_NODE: '1',
        NODE_OPTIONS: undefined,
        ...(nodeOptions ? { OK_NODE_OPTIONS: nodeOptions } : {}),
      },
    };
  }
  return { cliArgs: [wrapperPathInBundle(input.execPath, input.platform)] };
}

export function resolveLocalOpCliArgsForUtilityFork(invocation: HostCliInvocation): string[] {
  if (invocation.cliEnv !== undefined) {
    throw new Error(
      'local-op CLI invocation carries a cliEnv overlay that bare argv would drop; the utility-fork path cannot run this invocation',
    );
  }
  return [...invocation.cliArgs];
}
