import { normalizeObjectSchema } from '@modelcontextprotocol/sdk/server/zod-compat.js';
import { toJsonSchemaCompat } from '@modelcontextprotocol/sdk/server/zod-json-schema-compat.js';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import { describe, expect, test } from 'vitest';
import { inertExecCommit } from '../../../bash/commit-staged.test-helper.ts';
import { ConnectionViews } from '../../../bash/connection-views.ts';
import { memoryStore } from '../../../bash/crdt-fs.test-helper.ts';
import { EXEC_QUEUE_BOUND, type ExecCallDeps, ExecQueue } from '../../../bash/exec-call.ts';
import { createDocExtensions } from '../../../doc-extensions.ts';
import {
  type BrainCapacityReader,
  type BrainCapacitySnapshot,
  BrainStorageFullError,
} from '../../../storage/brain-capacity.ts';
import type { BrainMcpServer } from '../shared/result.ts';
import { OUTPUT_TEXT_SEPARATOR } from '../shared/tool-result.ts';
import { register as registerProjectExec } from './exec.ts';

const docExtensions = createDocExtensions();

interface ToolResult {
  content: Array<{ type: 'text'; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

type AnyHandler = (args: Record<string, unknown>) => Promise<ToolResult>;

interface Captured {
  cfg: {
    inputSchema?: Record<string, unknown>;
    outputSchema?: Record<string, unknown>;
  };
  handler: AnyHandler;
}

function captureRegistration<TServer, TDeps>(
  register: (server: TServer, deps: TDeps) => void,
  deps: TDeps,
): Captured {
  let captured: Captured | null = null;
  const server = {
    registerTool(_name: string, cfg: Captured['cfg'], handler: AnyHandler) {
      captured = { cfg, handler };
    },
  } as unknown as TServer;
  register(server, deps);
  if (!captured) throw new Error('tool did not register');
  return captured;
}

function compileOutputSchemaForClient(rawShape: unknown): Record<string, unknown> {
  const normalized = normalizeObjectSchema(rawShape);
  if (!normalized) {
    throw new Error('outputSchema did not normalize to an object schema');
  }
  return toJsonSchemaCompat(normalized, {
    strictUnions: true,
    pipeStrategy: 'output',
  }) as Record<string, unknown>;
}

describe('brain exec success and error payloads validate against the client schema', () => {
  const expectClientValid = (captured: Captured, result: ToolResult) => {
    const validate = new AjvJsonSchemaValidator().getValidator(
      compileOutputSchemaForClient(captured.cfg.outputSchema),
    );
    const validation = validate(result.structuredContent);
    expect(validation.valid, validation.errorMessage).toBe(true);
    expect(result.content).toHaveLength(1);
    const text = result.content[0]?.text ?? '';
    const outputAt = text.indexOf(OUTPUT_TEXT_SEPARATOR);
    expect(
      outputAt === -1
        ? JSON.parse(text)
        : {
            ...JSON.parse(text.slice(0, outputAt)),
            stdout: text.slice(outputAt + OUTPUT_TEXT_SEPARATOR.length),
          },
    ).toEqual(result.structuredContent);
    expect(result.structuredContent).not.toHaveProperty('text');
  };

  const unusedFileOp = async () => {
    throw new Error('this command stages no catalog change');
  };

  function brainExec(
    options: {
      readonly commitStagedWrites?: () => Promise<unknown>;
      readonly findCommittedCommand?: () => Promise<unknown>;
      readonly advise?: () => Promise<unknown>;
      readonly queue?: ExecQueue;
      readonly connectionId?: string;
      readonly register?: (server: BrainMcpServer, deps: never) => void;
      readonly capacity?: BrainCapacityReader;
    } = {},
  ): Captured {
    const store = memoryStore({ 'a.md': '---\ntitle: Alpha\n---\nalpha\n', 'b.py': 'print(1)\n' });
    const exec: ExecCallDeps = {
      docExtensions,
      store,
      commit: {
        docExtensions,
        runExecCommit: inertExecCommit(),
        fileOps: {
          settleExecCommit: async () => {},
          createDocument: unusedFileOp,
          createFolder: unusedFileOp,
          rename: unusedFileOp,
          delete: unusedFileOp,
        },
        persistence: {
          commitStagedWrites:
            options.commitStagedWrites ??
            (async () => ({ kind: 'committed', committed: [], unsettled: [] })),
          replayStoredState: store.replayStoredState,
        },
        residents: { open: async () => undefined, unload: async () => {} },
        maxDocBytes: store.maxDocBytes,
      },
      findCommittedCommand: options.findCommittedCommand ?? (async () => undefined),
      views: new ConnectionViews(),
      queue: options.queue ?? new ExecQueue(),
      advise: options.advise ?? (async () => ({ warnings: [], brokenLinks: [] })),
      ...(options.capacity === undefined ? {} : { capacity: options.capacity }),
    } as unknown as ExecCallDeps;
    return captureRegistration(options.register ?? registerProjectExec, {
      exec,
      caller: () => ({
        connectionId: options.connectionId,
        session: options.connectionId ?? 'mcp-strict',
        actor: 'agent-strict',
      }),
    } as never);
  }

  test('a read', async () => {
    const captured = brainExec();
    const result = await captured.handler({ command: 'cat a.md' });

    expect(result.structuredContent).toMatchObject({
      stdout: '---\ntitle: Alpha\n---\nalpha\n',
      exitCode: 0,
    });
    expectClientValid(captured, result);
  });

  test('a read of a commented file reports its open threads', async () => {
    const counted: string[] = [];
    const comments = {
      providers: {
        counts: (_context: unknown, { docId }: { docId: string }) => {
          counted.push(docId);
          return { ok: true, counts: { docId, open: 2, resolved: 1 } };
        },
      },
      context: {},
      resolveDocPath: (path: string) =>
        path === 'a.md' ? 'doc-a' : path === 'b.py' ? 'doc-b' : undefined,
    };
    const captured = brainExec({
      register: (server, deps) => registerProjectExec(server, deps, comments as never),
    });
    const result = await captured.handler({ command: 'cat a.md b.py' });

    expect(counted).toEqual(['doc-a', 'doc-b']);
    expect(result.structuredContent).toMatchObject({
      enrichedPaths: [
        { path: '/brain/a.md', commentCount: 2 },
        { path: '/brain/b.py', commentCount: 2 },
      ],
    });
    expectClientValid(captured, result);
  });

  test('a committed write with a no-op', async () => {
    const captured = brainExec();
    const result = await captured.handler({ command: 'echo x >> a.md && chmod +x a.md' });

    expect(result.structuredContent).toMatchObject({
      wrote: [{ path: '/brain/a.md', op: 'update' }],
      unchanged: [{ path: '/brain/a.md', op: 'chmod' }],
    });
    expectClientValid(captured, result);
  });

  test('a committed write with enrichment, divergence and link advisories', async () => {
    const captured = brainExec({
      commitStagedWrites: async () => ({
        kind: 'committed',
        committed: [{ documentName: 'a', version: { epoch: 'e1', seq: 1 } }],
        unsettled: [],
      }),
      advise: async () => ({
        warnings: [
          {
            kind: 'lint_violation',
            source: 'links',
            code: 'dead-link',
            message: 'Link target "gone.md" does not resolve to an existing document.',
            severity: 'warning',
            line: 1,
            column: 1,
          },
        ],
        brokenLinks: [{ href: 'gone.md', resolvedTo: 'gone', reason: 'no_such_document' }],
      }),
    });
    const result = await captured.handler({
      command: "cat a.md b.py > /dev/null && echo '[x](gone.md)' >> a.md",
    });

    expect(result.structuredContent?.enrichedPaths).toEqual([
      {
        path: '/brain/a.md',
        version: expect.any(String),
        title: 'Alpha',
        frontmatter: { title: 'Alpha' },
      },
      { path: '/brain/b.py', version: expect.any(String) },
    ]);
    expect(result.structuredContent).toMatchObject({
      advisories: [
        {
          path: '/brain/a.md',
          warnings: [expect.objectContaining({ code: 'content_divergence' })],
          brokenLinks: [{ href: 'gone.md' }],
        },
      ],
    });
    expectClientValid(captured, result);
  });

  test('a committed write whose validation fails still reports what landed', async () => {
    const captured = brainExec({
      advise: async () => {
        throw Object.assign(new Error('SQLITE_IOERR: disk I/O error'), { code: 'SQLITE_IOERR' });
      },
      commitStagedWrites: async () => ({
        kind: 'committed',
        committed: [{ documentName: 'a', version: { epoch: 'e1', seq: 1 } }],
        unsettled: [],
      }),
    });
    const result = await captured.handler({ command: 'echo x >> a.md' });

    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({
      exitCode: 0,
      wrote: [{ path: '/brain/a.md', op: 'update' }],
      advisories: [],
      warnings: [expect.objectContaining({ code: 'exec_report_failed' })],
    });
    expectClientValid(captured, result);
  });

  test('a refused write', async () => {
    const captured = brainExec();
    const result = await captured.handler({ command: 'echo x > /outside' });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ error: { code: 'outside-brain' } });
    expectClientValid(captured, result);
  });

  test('a suppressed duplicate', async () => {
    const captured = brainExec({
      connectionId: 'conn-strict',
      findCommittedCommand: async () => ({ committedAt: Date.now(), files: 2 }),
    });
    const result = await captured.handler({ command: 'echo x >> a.md' });

    expect(result.structuredContent).toMatchObject({ duplicateOf: { files: 2 } });
    expectClientValid(captured, result);
  });

  test('a busy brain', async () => {
    const queue = new ExecQueue();
    for (let index = 0; index <= EXEC_QUEUE_BOUND; index++) {
      queue.enter(() => new Promise(() => {}));
    }
    const captured = brainExec({ queue });
    const result = await captured.handler({ command: 'cat a.md' });

    expect(result.structuredContent).toMatchObject({
      error: { code: 'brain-busy', retryable: true },
    });
    expectClientValid(captured, result);
  });

  test('a commit the store fails', async () => {
    const captured = brainExec({
      commitStagedWrites: async () => {
        throw Object.assign(new Error('SQLITE_IOERR: disk I/O error'), { code: 'SQLITE_IOERR' });
      },
    });
    const result = await captured.handler({ command: 'echo x >> a.md' });

    expect(result.structuredContent).toMatchObject({
      exitCode: 1,
      wrote: [],
      error: { code: 'exec-failed' },
    });
    expectClientValid(captured, result);
  });

  const snapshotAt = (
    state: BrainCapacitySnapshot['state'],
    bytes: number,
  ): BrainCapacitySnapshot => ({
    bytes,
    limitBytes: 1_000_000,
    ratio: bytes / 1_000_000,
    state,
    sampledAt: 0,
  });
  const BRAIN_FULL =
    'This brain is full. Ask the user to free space by deleting pages and emptying the trash in the app, or create a new brain.';

  test('a committed write while the brain is near_full ends its warnings with the capacity code', async () => {
    const captured = brainExec({
      capacity: { snapshot: () => snapshotAt('critical', 860_000) },
      commitStagedWrites: async () => ({
        kind: 'committed',
        committed: [{ documentName: 'a', version: { epoch: 'e1', seq: 1 } }],
        unsettled: [],
      }),
    });
    const result = await captured.handler({ command: 'echo x >> a.md' });

    expect(result.structuredContent).toMatchObject({
      wrote: [{ path: '/brain/a.md', op: 'update' }],
    });
    expect(result.structuredContent?.warnings?.at(-1)).toStrictEqual({
      code: 'capacity_near_full',
      detail:
        'This brain is 90% full. Ask the user to free space by deleting pages and emptying the trash in the app, or move new work to another brain. It uses 860000 bytes; writes stop at 950000 bytes, and this warning clears once it uses less than 820000 bytes.',
    });
    expect(
      result.structuredContent?.warnings?.filter((warning) => warning.code.startsWith('capacity_')),
    ).toHaveLength(1);
    expect(result.structuredContent).not.toHaveProperty('capacity');
    expectClientValid(captured, result);
  });

  test('a committed write below near_full carries no capacity code', async () => {
    const captured = brainExec({ capacity: { snapshot: () => snapshotAt('warn', 800_000) } });
    const result = await captured.handler({ command: 'echo x >> a.md' });

    expect(result.structuredContent).toMatchObject({ wrote: [{ path: '/brain/a.md' }] });
    expect(result.structuredContent).not.toHaveProperty('warnings');
    expectClientValid(captured, result);
  });

  test('a write refused because the brain is full names the figures and asks the user to free space', async () => {
    const full = snapshotAt('exhausted', 960_000);
    const captured = brainExec({
      capacity: { snapshot: () => full },
      commitStagedWrites: async () => {
        throw new BrainStorageFullError('exec-commit', full);
      },
    });
    const result = await captured.handler({ command: 'echo x >> a.md' });
    const capacity = {
      state: 'full',
      usedBytes: 960_000,
      stopBytes: 950_000,
      resumeBelowBytes: 920_000,
      message: BRAIN_FULL,
    };

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      exitCode: 1,
      wrote: [],
      error: {
        code: 'storage-full',
        message: `${BRAIN_FULL} Nothing was applied.`,
        retryable: false,
        data: { capacity },
      },
    });
    expect(result.structuredContent).not.toHaveProperty('warnings');
    expect(JSON.stringify(result.structuredContent)).not.toContain('support@inkeep.com');
    expectClientValid(captured, result);
  });
});
