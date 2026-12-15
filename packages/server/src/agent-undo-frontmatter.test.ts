import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hocuspocus } from '@hocuspocus/server';
import { readFmMap } from '@inkeep/openknowledge-core';
import { describe, expect, test } from 'vitest';
import { AgentSessionManager, applyAgentMarkdownWrite, applyAgentUndo } from './agent-sessions.ts';
import { localDocExtensions } from './local-doc-extensions.ts';

function setup() {
  const brainDir = mkdtempSync(join(tmpdir(), 'ok-api-agent-fm-'));
  const contentDir = join(brainDir, 'content');
  mkdirSync(contentDir, { recursive: true });
  const hocuspocus = new Hocuspocus({ quiet: true });
  const sessionManager = new AgentSessionManager(hocuspocus);
  const cleanup = async () => {
    await sessionManager.closeAll();
    rmSync(brainDir, { recursive: true, force: true });
  };
  return { projectDir: brainDir, contentDir, hocuspocus, sessionManager, cleanup };
}

function fmMap(doc: import('yjs').Doc): Record<string, unknown> {
  return readFmMap(doc.getText('source').toString());
}

describe('agent-undo round-trip across FM-touching writes', () => {
  test('applyAgentUndo reverts FM region in lock-step with body changes', async () => {
    const { sessionManager, cleanup } = setup();
    try {
      const session = await sessionManager.getSession('doc-fm-undo.md');
      const document = session.dc.document;

      document.transact(() => {
        applyAgentMarkdownWrite(
          localDocExtensions,
          document,
          '---\ntitle: Original\nstatus: draft\n---\n# Body\n',
          'replace',
        );
      }, session.origin);
      session.um.stopCapturing();

      document.transact(() => {
        applyAgentMarkdownWrite(
          localDocExtensions,
          document,
          '---\ntitle: Updated\nstatus: draft\n---\n# Body\n',
          'replace',
        );
      }, session.origin);

      expect(fmMap(document)).toEqual({ title: 'Updated', status: 'draft' });

      const undone = applyAgentUndo(localDocExtensions, session, 1).undone;
      expect(undone).toBe(true);
      expect(fmMap(document)).toEqual({ title: 'Original', status: 'draft' });
    } finally {
      await cleanup();
    }
  });
});
