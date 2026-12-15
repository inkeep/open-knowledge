import type { HocuspocusProvider } from '@hocuspocus/provider';
import { trace } from '@opentelemetry/api';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { Editor } from '@tiptap/core';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import {
  beginCreationTiming,
  CREATE_TO_EDITABLE_SPAN,
  endCreationTimingForTests,
} from '@/components/launcher/creation-timing';
import { initializeBrainScope } from '@/lib/brain-scope';
import { buildPatternDConstructorOptions } from './TiptapEditor';

const clipboard = {
  attach: () => {},
  editorProps: {
    clipboardTextSerializer: () => '',
    clipboardSerializer: {},
    handlePaste: () => false,
    handleDrop: () => false,
    handleDOMEvents: { copy: () => false, cut: () => false },
  },
} as unknown as Parameters<typeof buildPatternDConstructorOptions>[0]['clipboard'];

let exporter: InMemorySpanExporter;
let provider: BasicTracerProvider;
const cleanups: Array<() => void> = [];

beforeEach(() => {
  exporter = new InMemorySpanExporter();
  provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
  trace.setGlobalTracerProvider(provider);
  initializeBrainScope({ brainPath: '/acme/roadmap' });
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  endCreationTimingForTests();
  initializeBrainScope({ brainPath: null });
  await provider.shutdown();
  trace.disable();
});

function mountedEditor(): Editor {
  const ydoc = new Y.Doc();
  const awareness = new Awareness(ydoc);
  const document = {
    document: ydoc,
    configuration: { name: `creation-timing-${crypto.randomUUID()}` },
    awareness,
  } as unknown as HocuspocusProvider;
  const editor = new Editor(
    buildPatternDConstructorOptions({ provider: document, clipboard, ctorStart: 0 }),
  );
  const host = window.document.createElement('div');
  window.document.body.append(host);
  editor.mount(host);
  cleanups.push(() => {
    editor.destroy();
    host.remove();
    awareness.destroy();
    ydoc.destroy();
  });
  return editor;
}

function outcomes(): unknown[] {
  return exporter
    .getFinishedSpans()
    .filter((span) => span.name === CREATE_TO_EDITABLE_SPAN)
    .map((span) => span.attributes['ok.brain.create.outcome']);
}

test("focusing the new Brain's writable editor is what makes the creation editable", async () => {
  beginCreationTiming('pending-editor').awaitEditable({ workspaceAlias: 'acme', alias: 'roadmap' });
  const editor = mountedEditor();
  expect(outcomes()).toEqual([]);
  editor.view.dom.focus();
  await vi.waitFor(() => expect(outcomes()).toEqual(['editable']));
  expect(editor.isFocused).toBe(true);
});
