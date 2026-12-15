import { sharedExtensions } from '@inkeep/openknowledge-core/extensions/shared';
import { getSchema } from '@tiptap/core';
import { diffLines } from 'diff';
import { getSharedMarkdownManager } from '../../editor/utils/md-singleton';
import { buildRenderedDiff } from '../rendered-diff/build-rendered-diff';
import { prepareSourceDiff } from './prepare-source-diff';
import {
  type DiffJob,
  type DiffReply,
  type FailureDiagnostic,
  failureDiagnostic,
  RENDERED_NODE_CEILING,
  type WorkerMessage,
} from './protocol';
import { prepareRawPreview } from './raw-preview';

const schema = getSchema(sharedExtensions);
const markdown = getSharedMarkdownManager();

self.onmessage = (event: MessageEvent<DiffJob>) => {
  const { mode, before, after } = event.data;
  let reply: DiffReply;
  let phase: FailureDiagnostic['phase'] = mode === 'source' ? 'source' : 'compare';
  try {
    if (mode === 'source') {
      const diff = prepareSourceDiff(before, after);
      phase = 'preview';
      reply = diff
        ? { mode, ok: true, diff }
        : { mode, ok: false, reason: 'ceiling', preview: prepareRawPreview(before, after) };
    } else {
      const result = buildRenderedDiff(before, after, schema, markdown);
      if (!result.ok)
        reply = {
          mode,
          ok: false,
          reason: result.reason,
          ...(result.reason === 'parse'
            ? { diagnostic: failureDiagnostic('parse', result.error) }
            : {}),
        };
      else {
        phase = 'nodes';
        let nodes = 0;
        result.beforeDoc.descendants(() => {
          nodes++;
        });
        result.afterDoc.descendants(() => {
          nodes++;
        });
        if (nodes > RENDERED_NODE_CEILING) reply = { mode, ok: false, reason: 'ceiling' };
        else {
          phase = 'stat';
          const lines = diffLines(before, after, { timeout: 100, maxEditLength: 4000 });
          const stat = lines ? { additions: 0, deletions: 0 } : null;
          for (const line of lines ?? []) {
            if (stat && line.added) stat.additions += line.count;
            if (stat && line.removed) stat.deletions += line.count;
          }
          phase = 'serialize';
          reply = {
            mode,
            ok: true,
            beforeDoc: result.beforeDoc.toJSON(),
            afterDoc: result.afterDoc.toJSON(),
            changes: result.changes,
            markChanges: result.markChanges,
            stat,
          };
        }
      }
    }
  } catch (error) {
    reply = { mode, ok: false, reason: 'compute', diagnostic: failureDiagnostic(phase, error) };
  }
  self.postMessage(reply satisfies WorkerMessage);
};
self.postMessage({ kind: 'ready' } satisfies WorkerMessage);
