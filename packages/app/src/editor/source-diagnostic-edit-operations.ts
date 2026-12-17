import type { Extension } from '@codemirror/state';
import { EditorView, type ViewUpdate } from '@codemirror/view';
import {
  documentNames,
  isLocalDiagnosticRecording,
  recordLocalDiagnostic,
} from '@/lib/local-diagnostics/recorder';
import { combined, type OperationShape, replacement } from './diagnostic-edit-operations';
import { isUserIntentCmUpdate } from './source-user-intent';

function recordSourceUpdate(update: ViewUpdate, documentPath: string): void {
  if (!update.docChanged || !isLocalDiagnosticRecording()) return;
  const shapes: OperationShape[] = [];
  update.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
    shapes.push(replacement(fromA, toA - fromA, inserted.length));
  });
  const shape = combined(shapes);
  recordLocalDiagnostic({
    at: Date.now(),
    kind: 'edit',
    editor: 'source',
    doc: documentNames.id(documentPath),
    origin: isUserIntentCmUpdate(update) ? 'user' : 'other',
    steps: shapes.length,
    ...shape,
  });
}

export function sourceEditOperationRecorder(documentPath: string): Extension {
  return EditorView.updateListener.of((update) => recordSourceUpdate(update, documentPath));
}
