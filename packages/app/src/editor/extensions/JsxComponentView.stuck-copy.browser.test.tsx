import { sharedExtensions } from '@inkeep/openknowledge-core';
import { getParseHealth, resetParseHealth } from '@inkeep/openknowledge-core/metrics/parse-health';
import { screen } from '@testing-library/react';
import { Editor, type NodeViewProps } from '@tiptap/core';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { JsxComponentView } from './JsxComponentView';

const SOURCE = '<Roadmap quarter="Q3" />';

const reconstruct = vi.hoisted(() => ({ fails: false }));
const failing = vi.hoisted(() => ({ name: 'Roadmap' }));

vi.mock('react-error-boundary', async () =>
  (await import('./failing-error-boundary.test-helper')).errorBoundaryThatFailsFor(failing),
);

vi.mock('../utils/reconstruct-source.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../utils/reconstruct-source.ts')>();
  return {
    reconstructSource: (...args: Parameters<typeof actual.reconstructSource>) => {
      if (reconstruct.fails) throw new Error('the block has no serializable source');
      return actual.reconstructSource(...args);
    },
  };
});

vi.mock('../registry/index.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../registry/index.ts')>();
  return {
    ...actual,
    getDescriptor: (name: string) =>
      name === 'Roadmap'
        ? {
            ...actual.getDescriptor('Callout'),
            name: 'Roadmap',
            displayName: 'Roadmap',
            Component: () => null,
          }
        : actual.getDescriptor(name),
  };
});

beforeEach(() => {
  resetParseHealth();
  reconstruct.fails = false;
});

afterEach(() => {
  vi.restoreAllMocks();
});

function clipboardAccepts() {
  return vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
}

function clipboardRefuses() {
  vi.spyOn(document, 'execCommand').mockReturnValue(false);
  return vi
    .spyOn(navigator.clipboard, 'writeText')
    .mockRejectedValue(new DOMException('Write permission denied.', 'NotAllowedError'));
}

function stuckCopyFailures(): Record<string, number> {
  return getParseHealth().jsxStuckCopyFailed;
}

async function mountStuckComponent() {
  const editor = new Editor({
    element: null,
    extensions: sharedExtensions,
    content: {
      type: 'doc',
      content: [
        {
          type: 'jsxComponent',
          attrs: {
            componentName: 'Roadmap',
            kind: 'element',
            props: { quarter: 'Q3' },
            attributes: [{ type: 'mdxJsxAttribute', name: 'quarter', value: 'Q3' }],
            sourceRaw: SOURCE,
            sourceDirty: false,
          },
        },
      ],
    },
  });
  onTestFinished(() => editor.destroy());
  const props = {
    editor,
    node: editor.state.doc.child(0),
    getPos: () => 0,
    selected: false,
    updateAttributes: () => {},
    deleteNode: () => {},
    decorations: [],
    extension: { options: {} },
    view: editor.view,
  } as unknown as NodeViewProps;
  renderWithI18n(<JsxComponentView {...props} />);
  return vi.waitFor(() => screen.getByRole('button', { name: 'Copy source' }), { timeout: 3000 });
}

describe('JsxComponentView stuck block copy control', () => {
  test('copying the source confirms "Copied" and writes the block source', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const write = clipboardAccepts();
    const button = await mountStuckComponent();

    await userEvent.click(button);

    await vi.waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Copied'));
    expect(screen.getByRole('button', { name: 'Copy source' })).toBe(button);
    expect(write).toHaveBeenCalledWith(SOURCE);
    expect(stuckCopyFailures()).toEqual({});
  });

  test('a refused copy says "Couldn\'t copy" and is not counted as a source failure', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    clipboardRefuses();
    const button = await mountStuckComponent();

    await userEvent.click(button);

    await vi.waitFor(() => expect(screen.getByRole('status')).toHaveTextContent("Couldn't copy"));
    expect(button).toHaveTextContent("Couldn't copy");
    expect(stuckCopyFailures()).toEqual({});
    expect(
      warn.mock.calls.some(([line]) => String(line).includes('jsx-component-stuck-copy-failed')),
    ).toBe(false);
  });

  test('a source that cannot be rebuilt says "Couldn\'t copy", writes nothing and is recorded', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const write = clipboardAccepts();
    const button = await mountStuckComponent();
    reconstruct.fails = true;

    await userEvent.click(button);

    await vi.waitFor(() => expect(screen.getByRole('status')).toHaveTextContent("Couldn't copy"));
    expect(write).not.toHaveBeenCalled();
    expect(stuckCopyFailures()).toEqual({ Roadmap: 1 });
    const recorded = warn.mock.calls
      .map(([line]) => String(line))
      .filter((line) => line.includes('jsx-component-stuck-copy-failed'))
      .map((line) => JSON.parse(line));
    expect(recorded).toEqual([
      {
        event: 'jsx-component-stuck-copy-failed',
        component: 'Roadmap',
        rawComponentName: 'Roadmap',
        reason: 'the block has no serializable source',
      },
    ]);
  });
});
