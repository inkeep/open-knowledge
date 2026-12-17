import { undo as cmNativeUndo } from '@codemirror/commands';
import { EditorState } from '@codemirror/state';
import { EditorView, runScopeHandlers } from '@codemirror/view';
import { basicSetup } from 'codemirror';
import { yCollab } from 'y-codemirror.next';
import * as Y from 'yjs';
import { markdownSourceCollab } from '../../src/components/text-source-collab';
import { sourceModeSetup } from '../../src/editor/source-mode-setup';
import {
  createSourceUndoFlipExtension,
  setSourceViewUndoFlipActive,
} from '../../src/editor/source-undo-mode-flip';

export type SourceUndoWiring = 'production' | 'legacy';

const REMOTE_PROVIDER_ORIGIN = Object.freeze({ kind: 'source-undo-remote-provider' });

const CODEMIRROR_MOD_KEY = /Mac/.test(globalThis.navigator?.platform ?? '') ? 'metaKey' : 'ctrlKey';

export function installCmMeasurementStubs(): void {
  const rangeProto = globalThis.Range?.prototype as Range | undefined;
  if (!rangeProto) return;
  Object.defineProperty(rangeProto, 'getClientRects', {
    configurable: true,
    value: () => [] as unknown as DOMRectList,
  });
  Object.defineProperty(rangeProto, 'getBoundingClientRect', {
    configurable: true,
    value: () => ({
      bottom: 0,
      height: 0,
      left: 0,
      right: 0,
      top: 0,
      width: 0,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    }),
  });
}

export interface MountedSourceUndoEditor {
  view: EditorView;
  undoManager: Y.UndoManager;
  setSourceModeActive: (active: boolean) => void;
  destroy: () => void;
}

export function mountSourceUndoEditor(opts: {
  documentPath?: string;
  ytext: Y.Text;
  wiring: SourceUndoWiring;
  parent: HTMLElement;
}): MountedSourceUndoEditor {
  const undoManager = new Y.UndoManager(opts.ytext);
  const undoWiring =
    opts.wiring === 'production'
      ? [
          sourceModeSetup,
          markdownSourceCollab(opts.ytext, undoManager),
          createSourceUndoFlipExtension({
            documentPath: opts.documentPath ?? 'source-undo-rig',
            ytext: opts.ytext,
            undoManager,
          }),
        ]
      : [basicSetup, yCollab(opts.ytext, null, { undoManager })];
  const view = new EditorView({
    state: EditorState.create({ doc: opts.ytext.toString(), extensions: undoWiring }),
    parent: opts.parent,
  });
  const setSourceModeActive = (active: boolean) => {
    if (opts.wiring !== 'production') return;
    setSourceViewUndoFlipActive(view, active);
  };
  setSourceModeActive(true);
  return {
    view,
    undoManager,
    setSourceModeActive,
    destroy: () => view.destroy(),
  };
}

export function typeInSource(view: EditorView, text: string, at?: number): void {
  const pos = at ?? view.state.doc.length;
  view.dispatch({
    changes: { from: pos, insert: text },
    selection: { anchor: pos + text.length },
    userEvent: 'input.type',
  });
}

export function applyRemoteSourceEdit(local: Y.Doc, mutate: (ytext: Y.Text) => void): void {
  const remote = new Y.Doc();
  Y.applyUpdate(remote, Y.encodeStateAsUpdate(local));
  remote.transact(() => mutate(remote.getText('source')));
  const diff = Y.encodeStateAsUpdate(remote, Y.encodeStateVector(local));
  Y.applyUpdate(local, diff, REMOTE_PROVIDER_ORIGIN);
  remote.destroy();
}

export function runSourceUndo(view: EditorView, wiring: SourceUndoWiring): boolean {
  if (wiring === 'production') {
    const modZ = new KeyboardEvent('keydown', { key: 'z', [CODEMIRROR_MOD_KEY]: true });
    if (!runScopeHandlers(view, modZ, 'editor')) {
      throw new Error('Mod-z reached no CodeMirror keymap binding on the production source wiring');
    }
    return true;
  }
  return cmNativeUndo(view);
}

export function runSourceRedo(view: EditorView): void {
  const modShiftZ = new KeyboardEvent('keydown', {
    key: 'Z',
    // oxlint-disable-next-line typescript/no-deprecated -- CodeMirror's keymap resolves a modified Shift+letter binding through the event's keyCode
    keyCode: 90,
    shiftKey: true,
    [CODEMIRROR_MOD_KEY]: true,
  });
  if (!runScopeHandlers(view, modShiftZ, 'editor')) {
    throw new Error(
      'Mod-Shift-z reached no CodeMirror keymap binding on the production source wiring',
    );
  }
}
