import { inertExecCommit } from '../../bash/commit-staged.test-helper.ts';
import { ConnectionViews } from '../../bash/connection-views.ts';
import { memoryStore } from '../../bash/crdt-fs.test-helper.ts';
import { type ExecAssetLinks, type ExecCallDeps, ExecQueue } from '../../bash/exec-call.ts';
import { createDocExtensions } from '../../doc-extensions.ts';
import type { BrainExecDeps } from './shared/commit.ts';
import { register } from './tools/exec.ts';

interface ExecToolResult {
  readonly content: readonly {
    readonly type: string;
    readonly text?: string;
    readonly data?: string;
    readonly mimeType?: string;
  }[];
  readonly structuredContent?: Record<string, unknown>;
  readonly isError?: boolean;
}

export interface ExecRegistration {
  readonly inputSchema: unknown;
  readonly outputSchema: unknown;
  readonly handler: (args: Record<string, unknown>) => Promise<ExecToolResult>;
}

export function testExecDeps(
  store = memoryStore({ 'notes.md': '# Notes\n' }, [], {
    assets: { 'img/logo.png': { byteLength: 4, contentType: 'image/png' } },
  }),
  runExecCommit = inertExecCommit(),
  assetLinks?: ExecAssetLinks,
  fileOps: Partial<ExecCallDeps['commit']['fileOps']> = {},
  commit: Partial<ExecCallDeps['commit']> = {},
): ExecCallDeps {
  const unused = async () => {
    throw new Error('the exec commit path calls no file op');
  };
  const docExtensions = createDocExtensions();
  return {
    docExtensions,
    store,
    commit: {
      docExtensions,
      runExecCommit,
      fileOps: {
        settleExecCommit: async () => {},
        createDocument: unused,
        createFolder: unused,
        rename: unused,
        delete: unused,
        ...fileOps,
      },
      persistence: {
        commitStagedWrites: async () => ({ kind: 'committed', committed: [], unsettled: [] }),
        replayStoredState: store.replayStoredState,
      },
      residents: { open: async () => undefined, unload: async () => {} },
      maxDocBytes: store.maxDocBytes,
      ...commit,
    },
    findCommittedCommand: async () => undefined,
    views: new ConnectionViews(),
    queue: new ExecQueue(),
    advise: async () => ({ warnings: [], brokenLinks: [] }),
    ...(assetLinks === undefined ? {} : { assetLinks }),
  } as unknown as ExecCallDeps;
}

function registeredBrainTool<Deps>(
  register: (server: never, deps: Deps) => void,
  deps: Deps,
): ExecRegistration {
  let captured: ExecRegistration | undefined;
  const server = {
    registerTool(
      _name: string,
      config: { inputSchema: unknown; outputSchema: unknown },
      handler: ExecRegistration['handler'],
    ) {
      captured = { inputSchema: config.inputSchema, outputSchema: config.outputSchema, handler };
    },
  };
  register(server as never, deps);
  if (!captured) throw new Error('the tool did not register');
  return captured;
}

export function registeredExec(
  store?: ReturnType<typeof memoryStore>,
  runExecCommit?: ReturnType<typeof inertExecCommit>,
  assetLinks?: ExecAssetLinks,
  fileOps?: Partial<ExecCallDeps['commit']['fileOps']>,
  commit?: Partial<ExecCallDeps['commit']>,
  deps: Pick<BrainExecDeps, 'brainUrl' | 'abortSignal'> = {},
): ExecRegistration {
  return registeredBrainTool(register, {
    exec: testExecDeps(store, runExecCommit, assetLinks, fileOps, commit),
    caller: () => ({ session: 'strict-session', actor: 'agent-strict' }),
    ...deps,
  } as never);
}
