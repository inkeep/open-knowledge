import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import type { Principal } from '@inkeep/openknowledge-server';
import type {
  AgentWriteDisk,
  AgentWriteIntake,
  AgentWriteSettle,
} from '@inkeep/openknowledge-server/brain-runtime';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { bootNodeBrain, type NodeBrain } from './boot.ts';
import { writeDocumentAt } from './write-document.test-helper.ts';

const person: Principal = {
  id: 'principal-agent-write-disk',
  displayName: 'Sam Rivera',
  displayEmail: 'sam@example.test',
  display_name: 'Sam Rivera',
  display_email: 'sam@example.test',
  source: 'synthesized',
  createdAt: '2026-01-01T00:00:00.000Z',
};
const brainId = '62345678-1234-4234-8234-123456789012';
const BROKEN_DIAGRAM = '```mermaid\ngraph LR\n  A[unclosed --> B\n```\n';

interface DiskCall {
  readonly hook: 'before' | 'after';
  readonly name: string;
  readonly intake?: boolean;
  readonly content: string;
}

let directory = '';
let host: NodeBrain | undefined;

afterEach(async () => {
  await host?.close();
  host = undefined;
  if (directory) await rm(directory, { recursive: true, force: true });
  directory = '';
});

async function read(brain: NodeBrain, path: string): Promise<string> {
  const response = await fetch(
    `${brain.url}/v1/brains/${brainId}/documents/content?${new URLSearchParams({ path })}`,
    { headers: { 'openknowledge-connection-type': 'cli', origin: brain.url } },
  );
  if (response.status === 404) return '';
  const body = (await response.json()) as { content?: string };
  return body.content ?? '';
}

async function boot(script?: {
  before?: () => AgentWriteIntake;
  settle?: () => AgentWriteSettle;
}): Promise<{ brain: NodeBrain; calls: DiskCall[] }> {
  directory = await mkdtemp(join(tmpdir(), 'node-agent-write-disk-'));
  const calls: DiskCall[] = [];
  let booted: NodeBrain | undefined;
  const disk: AgentWriteDisk = {
    beforeWrite: async (name) => {
      calls.push({ hook: 'before', name, content: booted ? await read(booted, name) : '' });
      return script?.before?.() ?? { kind: 'none' };
    },
    afterWrite: async (name, { intake }) => {
      calls.push({ hook: 'after', name, intake, content: booted ? await read(booted, name) : '' });
      return script?.settle?.() ?? { saved: true };
    },
  };
  booted = await bootNodeBrain({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    databasePath: join(directory, 'project.sqlite'),
    brainId,
    localPrincipal: person,
    ...(script === undefined ? {} : { agentWriteDisk: disk }),
  });
  host = booted;
  return { brain: booted, calls };
}

async function write(brain: NodeBrain, path: string, content: string) {
  const response = await writeDocumentAt(
    `${brain.url}/v1/brains/${brainId}`,
    path,
    { content, mode: 'append' },
    { headers: { origin: brain.url } },
  );
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

test('a write over an outside change kept in both versions answers both-kept, its reconcile warning first', async () => {
  let intake: AgentWriteIntake = { kind: 'none' };
  const { brain, calls } = await boot({ before: () => intake });
  expect((await write(brain, 'notes.md', '# Notes\n\nShared paragraph.\n')).status).toBe(200);
  intake = {
    kind: 'taken-in',
    mergeOutcome: 'both-kept',
    keptBlocks: { duplicated: 1, restoredDeletedHere: 0, restoredDeletedOutside: 0 },
    baseBytes: 28,
    diskBytes: 44,
  };

  const { status, body } = await write(brain, 'notes.md', BROKEN_DIAGRAM);

  expect(status, JSON.stringify(body)).toBe(200);
  expect(body).toMatchObject({ outcome: 'both_kept', saved: true, nextStep: 're_read' });
  const warnings = body.warnings as { code: string; detail: string }[];
  expect(warnings.map((warning) => warning.code)).toEqual([
    'disk_edit_reconciled',
    'mermaid_parse_error',
  ]);
  expect(warnings[0]?.detail).toContain('1 block also edited here, so both versions were kept');
  expect(warnings[0]?.detail).toContain('do not retry it');
  expect(calls.map(({ hook, name, intake }) => [hook, name, intake])).toEqual([
    ['before', 'notes.md', undefined],
    ['after', 'notes.md', false],
    ['before', 'notes.md', undefined],
    ['after', 'notes.md', false],
  ]);
  expect(calls[2]?.content).not.toContain('A[unclosed');
  expect(calls[3]?.content).toContain('A[unclosed');
});

function watchWarnings() {
  const warn = vi.spyOn(console, 'warn');
  onTestFinished(() => warn.mockRestore());
  return warn;
}

test('a refused intake answers that the document is in conflict and writes nothing', async () => {
  let intake: AgentWriteIntake = { kind: 'none' };
  const { brain, calls } = await boot({ before: () => intake });
  await write(brain, 'notes.md', '# Notes\n');
  intake = { kind: 'refused', reason: 'invalid-utf8' };
  const warn = watchWarnings();

  const { status, body } = await write(brain, 'notes.md', 'Agent line.\n');

  const refusals = warn.mock.calls
    .map(([line]) => (typeof line === 'string' && line.startsWith('{') ? JSON.parse(line) : {}))
    .filter((entry) => entry.event === 'document-in-conflict-write-refused');
  expect(status, JSON.stringify(body)).toBe(409);
  expect(body).toMatchObject({ code: 'DOCUMENT_IN_CONFLICT', data: { file: 'notes.md' } });
  expect(JSON.stringify(body)).toContain('is not valid UTF-8 text');
  expect(JSON.stringify(body)).not.toContain('resolve it in the OpenKnowledge app');
  expect(refusals).toEqual([expect.objectContaining({ intakeRefusal: 'invalid-utf8' })]);
  expect(await read(brain, 'notes.md')).not.toContain('Agent line.');
  expect(calls.filter(({ hook }) => hook === 'after')).toHaveLength(1);
});

function loggedEvents(warn: { mock: { calls: unknown[][] } }, event: string) {
  return warn.mock.calls
    .map(([line]) => (typeof line === 'string' && line.startsWith('{') ? JSON.parse(line) : {}))
    .filter((entry: { event?: string }) => entry.event === event);
}

test('a save that fails after the write committed answers projection-held, not an error, and logs the failure with its cause', async () => {
  const { brain } = await boot({
    settle: () => {
      throw new Error('projection crashed', { cause: new Error('database is locked') });
    },
  });
  const warn = watchWarnings();

  const { status, body } = await write(brain, 'notes.md', '# Notes\n');

  const failed = loggedEvents(warn, 'agent-write-settle-failed');
  const unconfirmed = loggedEvents(warn, 'agent-write-save-unconfirmed');
  expect(status, JSON.stringify(body)).toBe(200);
  expect(body).toMatchObject({ outcome: 'projection_held', saved: false, nextStep: 're_read' });
  expect(await read(brain, 'notes.md')).toContain('# Notes');
  expect(failed).toEqual([
    expect.objectContaining({
      'doc.name': 'notes.md',
      error: expect.objectContaining({
        name: 'Error',
        message: 'projection crashed',
        cause: expect.objectContaining({ message: 'database is locked' }),
      }),
    }),
  ]);
  expect(unconfirmed).toEqual([]);
});

test('a save that ran out of time is logged as unconfirmed with its reason, not as a failure', async () => {
  const { brain } = await boot({ settle: () => ({ saved: false, reason: 'late' }) });
  const warn = watchWarnings();

  const { body } = await write(brain, 'notes.md', '# Notes\n');

  const failed = loggedEvents(warn, 'agent-write-settle-failed');
  const unconfirmed = loggedEvents(warn, 'agent-write-save-unconfirmed');
  expect(body).toMatchObject({ outcome: 'projection_held', saved: false, nextStep: 're_read' });
  expect(unconfirmed).toEqual([
    expect.objectContaining({ 'doc.name': 'notes.md', reason: 'late' }),
  ]);
  expect(failed).toEqual([]);
});

test('an intake that ran out of time is taken in at the save', async () => {
  let intake: AgentWriteIntake = { kind: 'none' };
  let settle: AgentWriteSettle = { saved: true };
  const { brain, calls } = await boot({ before: () => intake, settle: () => settle });
  await write(brain, 'notes.md', '# Notes\n');
  intake = { kind: 'deferred' };
  settle = {
    saved: true,
    atSave: { kind: 'taken-in', mergeOutcome: 'both-kept', baseBytes: 8, diskBytes: 20 },
  };

  const { body } = await write(brain, 'notes.md', 'Agent line.\n');

  expect(body).toMatchObject({ outcome: 'both_kept', saved: true, nextStep: 're_read' });
  expect(body).not.toHaveProperty('warnings');
  expect(calls.at(-1)).toMatchObject({ hook: 'after', intake: true });
});

test('a host that does not save to files itself answers without write outcome fields', async () => {
  const { brain } = await boot();

  const { status, body } = await write(brain, 'notes.md', '# Notes\n');

  expect(status).toBe(200);
  expect(body).not.toHaveProperty('outcome');
  expect(body).not.toHaveProperty('saved');
  expect(body).not.toHaveProperty('nextStep');
});

test('a save still in conflict answers refused with no next step, as the Node server answers a hold only a person can end', async () => {
  let settle: AgentWriteSettle = { saved: true };
  const { brain } = await boot({ settle: () => settle });
  expect((await write(brain, 'notes.md', '# Notes\n\nTail.\n')).status).toBe(200);
  settle = { saved: false, reason: 'conflict' };

  const { status, body } = await write(brain, 'notes.md', 'Agent line.\n');

  expect(status, JSON.stringify(body)).toBe(200);
  expect(body).toMatchObject({ outcome: 'refused', saved: false, nextStep: 'none' });
  expect(await read(brain, 'notes.md')).toContain('Agent line.');
});

async function undo(brain: NodeBrain, path: string, sessionId: unknown) {
  const lookup = await fetch(
    `${brain.url}/v1/brains/${brainId}/documents/lookup?${new URLSearchParams({ path })}`,
    { headers: { 'openknowledge-connection-type': 'cli', origin: brain.url } },
  );
  expect(lookup.status).toBe(200);
  const { id } = (await lookup.json()) as { id: string };
  const response = await fetch(`${brain.url}/v1/brains/${brainId}/documents/${id}/undo`, {
    method: 'POST',
    headers: {
      'openknowledge-connection-type': 'cli',
      'content-type': 'application/json',
      origin: brain.url,
    },
    body: JSON.stringify({ sessionId }),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

test('an undo waits for its save, taking the file in at the save, and answers what the save merged', async () => {
  let settle: AgentWriteSettle = { saved: true };
  const { brain, calls } = await boot({ settle: () => settle });
  await write(brain, 'notes.md', '# Notes\n');
  const written = await write(brain, 'notes.md', 'Agent line.\n');
  settle = {
    saved: true,
    atSave: { kind: 'taken-in', mergeOutcome: 'both-kept', baseBytes: 21, diskBytes: 40 },
  };

  const { status, body } = await undo(brain, 'notes.md', written.body.sessionId);

  expect(status, JSON.stringify(body)).toBe(200);
  expect(body).toMatchObject({
    undone: true,
    undoneSteps: 1,
    outcome: 'both_kept',
    saved: true,
    nextStep: 're_read',
  });
  expect(calls.at(-1)).toMatchObject({ hook: 'after', name: 'notes.md', intake: true });
  expect(calls.at(-1)?.content).not.toContain('Agent line.');
});

test('an undo whose save has not reached the file answers that it is not saved', async () => {
  let settle: AgentWriteSettle = { saved: true };
  const { brain } = await boot({ settle: () => settle });
  const written = await write(brain, 'notes.md', '# Notes\n\nAgent line.\n');
  settle = { saved: false, reason: 'held' };

  const { status, body } = await undo(brain, 'notes.md', written.body.sessionId);

  expect(status, JSON.stringify(body)).toBe(200);
  expect(body).toMatchObject({
    undone: true,
    outcome: 'projection_held',
    saved: false,
    nextStep: 're_read',
  });
});

test('an undo with nothing left to undo answers applied without waiting for a save', async () => {
  const { brain, calls } = await boot({});
  const written = await write(brain, 'notes.md', '# Notes\n');
  expect((await undo(brain, 'notes.md', written.body.sessionId)).body).toMatchObject({
    undone: true,
  });
  const settles = calls.filter(({ hook }) => hook === 'after').length;

  const { status, body } = await undo(brain, 'notes.md', written.body.sessionId);

  expect(status, JSON.stringify(body)).toBe(200);
  expect(body).toMatchObject({
    undone: false,
    undoneSteps: 0,
    outcome: 'applied',
    saved: true,
    nextStep: 'none',
  });
  expect(calls.filter(({ hook }) => hook === 'after')).toHaveLength(settles);
});

test('an undo on a host that does not save to files itself answers without write outcome fields', async () => {
  const { brain } = await boot();
  const written = await write(brain, 'notes.md', '# Notes\n');

  const { status, body } = await undo(brain, 'notes.md', written.body.sessionId);

  expect(status, JSON.stringify(body)).toBe(200);
  expect(body).toMatchObject({ undone: true });
  expect(body).not.toHaveProperty('outcome');
  expect(body).not.toHaveProperty('saved');
  expect(body).not.toHaveProperty('nextStep');
});
