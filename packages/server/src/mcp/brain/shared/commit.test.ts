import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { describe, expect, test, vi } from 'vitest';
import type { ExecCallDeps } from '../../../bash/exec-call.ts';
import { runCallerCommand } from './commit.ts';

const runExecCall = vi.hoisted(() => vi.fn(async () => ({ kind: 'busy' }) as const));

vi.mock('../../../bash/exec-call.ts', () => ({ runExecCall }));

describe('runCallerCommand', () => {
  test('forwards the heads the command expects to the exec call', async () => {
    const version = { epoch: 'e', seq: 3 };

    await runCallerCommand(
      {
        exec: {} as ExecCallDeps,
        caller: () => ({ session: 'session', actor: 'agent' }),
      },
      undefined,
      { command: 'true', expectedHeads: [{ name: storedDocumentPath('notes/a.md'), version }] },
    );

    expect(runExecCall).toHaveBeenCalledWith(
      {},
      expect.objectContaining({ expectedHeads: [{ name: 'notes/a.md', version }] }),
    );
  });

  test('passes the connected writer identity without looking up a storage provider', async () => {
    await runCallerCommand(
      {
        exec: {} as ExecCallDeps,
        caller: () => ({ session: 'mcp-editor', connectionId: 'mcp-editor', actor: 'agent-mcp' }),
        clientName: () => 'codex-mcp-client',
      },
      undefined,
      { command: 'true' },
    );

    expect(runExecCall).toHaveBeenLastCalledWith(
      {},
      expect.objectContaining({
        writerIdentity: expect.objectContaining({
          displayName: 'Codex',
          clientName: 'codex-mcp-client',
        }),
      }),
    );
  });

  test('asks the exec call to refuse a command that writes too many files', async () => {
    await runCallerCommand(
      {
        exec: {} as ExecCallDeps,
        caller: () => ({ session: 'session', actor: 'agent' }),
      },
      undefined,
      { command: 'true' },
    );

    expect(runExecCall).toHaveBeenLastCalledWith(
      {},
      expect.objectContaining({ limitWrittenFiles: true }),
    );
  });
});
