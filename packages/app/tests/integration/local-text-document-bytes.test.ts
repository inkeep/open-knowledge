import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import {
  replacedOnce,
  TEXT_WRITE_CASES,
  type TextWriteCase,
} from '../../../core/src/text-bytes-oracle.test-helper.ts';
import {
  readLoadedDocument,
  withHarnessLocalHost,
} from './local-kind-characterization.test-helper';
import { agentPatch, agentWriteMd } from './test-harness';

const POLL = { timeout: 15_000, interval: 50 };

type AgentEdit = 'replace' | 'append' | 'prepend' | 'patch';

const AGENT_EDITS: readonly AgentEdit[] = ['replace', 'append', 'prepend', 'patch'];

function expectedAfter(edit: AgentEdit, { fixture, edit: change }: TextWriteCase): string {
  switch (edit) {
    case 'replace':
    case 'patch':
      return replacedOnce(fixture.text, change.search, change.replacement);
    case 'append':
      return fixture.text + change.appended;
    case 'prepend':
      return change.prepended + fixture.text;
  }
}

async function applyAgentEdit(
  port: number,
  edit: AgentEdit,
  docName: string,
  { fixture, edit: change }: TextWriteCase,
): Promise<void> {
  switch (edit) {
    case 'replace':
      await agentWriteMd(port, replacedOnce(fixture.text, change.search, change.replacement), {
        docName,
        position: 'replace',
      });
      return;
    case 'append':
      await agentWriteMd(port, change.appended, { docName, position: 'append' });
      return;
    case 'prepend':
      await agentWriteMd(port, change.prepended, { docName, position: 'prepend' });
      return;
    case 'patch':
      expect(await agentPatch(port, change.search, change.replacement, docName)).toEqual({
        ok: true,
      });
      return;
  }
}

test('an agent replace, append, prepend or patch of a text document on the local host lands on disk and in the document byte for byte', async () => {
  const fixture = new Map(
    AGENT_EDITS.flatMap((edit) =>
      TEXT_WRITE_CASES.map(
        (entry) =>
          [
            `${edit}/${entry.fixture.fileName}`,
            new TextEncoder().encode(entry.fixture.text),
          ] as const,
      ),
    ),
  );
  await withHarnessLocalHost(fixture, async (probe) => {
    const folder = probe.server.localBrain.project.folder;
    const expected = new Map<string, string>();
    for (const edit of AGENT_EDITS) {
      for (const entry of TEXT_WRITE_CASES) {
        const docName = `${edit}/${entry.fixture.fileName}`;
        await applyAgentEdit(probe.port, edit, docName, entry);
        expected.set(docName, expectedAfter(edit, entry));
      }
    }
    const onDisk = async () =>
      Object.fromEntries(
        await Promise.all(
          [...expected.keys()].map(
            async (docName) =>
              [docName, (await readFile(join(folder, docName))).toString('utf8')] as const,
          ),
        ),
      );
    await expect.poll(onDisk, POLL).toEqual(Object.fromEntries(expected));
    for (const [docName, source] of expected) {
      expect(await readLoadedDocument(probe, docName), docName).toEqual({
        source,
        fragmentLength: 0,
      });
    }
  });
});
