import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import type { Editor } from '@tiptap/core';
import { EditorContent, useEditor } from '@tiptap/react';
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { afterEach, describe, expect, test } from 'vitest';
import { CollaborationSessionContext } from '@/lib/collaboration-session-context';
import { renderWithI18n as render } from '../../../tests/foundation/render-with-i18n.test-helper';
import { getSharedMarkdownManager } from '../utils/md-singleton.ts';
import { sharedExtensions } from './shared';

function Host({ content, onEditor }: { content: object; onEditor: (e: Editor) => void }) {
  const editor = useEditor({
    extensions: sharedExtensions.map((extension) =>
      extension.name === 'jsxInline'
        ? extension.configure({ documentPath: 'all-link-types' })
        : extension,
    ),
    editable: true,
    content,
    immediatelyRender: true,
  });
  const [portalTarget] = useState(() => document.createElement('div'));
  useEffect(() => {
    document.body.appendChild(portalTarget);
    return () => portalTarget.remove();
  }, [portalTarget]);
  if (editor) onEditor(editor);
  return createPortal(
    <CollaborationSessionContext value={null}>
      <EditorContent editor={editor} />
    </CollaborationSessionContext>,
    portalTarget,
  );
}

function gearButton() {
  const button = document.querySelector<HTMLElement>('[data-jsx-inline] [data-jsx-gear]');
  if (!button) throw new Error('The inline component has no properties button');
  return button;
}

function mountEditor(content: object): {
  getEditor: () => Editor;
  view: ReturnType<typeof render>;
} {
  let captured: Editor | null = null;
  const view = render(
    <Host
      content={content}
      onEditor={(e) => {
        captured = e;
      }}
    />,
  );
  return {
    getEditor: () => {
      if (!captured) throw new Error('editor not mounted');
      return captured;
    },
    view,
  };
}

function docWithInline(attrs: Record<string, unknown>, text?: string) {
  return {
    type: 'doc',
    content: [
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: 'before ' },
          {
            type: 'jsxInline',
            attrs,
            ...(text ? { content: [{ type: 'text', text }] } : {}),
          },
          { type: 'text', text: ' after' },
        ],
      },
    ],
  };
}

afterEach(cleanup);

describe('JsxInlineView', () => {
  test('a registered componentName renders the descriptor widget', async () => {
    mountEditor(
      docWithInline({
        componentName: 'Callout',
        sourceRaw: '<Callout type="warning" title="careful" />',
        props: { type: 'warning', title: 'careful' },
      }),
    );
    await waitFor(() => {
      expect(document.querySelector('[data-jsx-inline-widget]')).toBeTruthy();
    });
    expect(document.body.textContent).not.toContain('<Callout');
  });

  test('the thin shape still renders raw source text', async () => {
    mountEditor(docWithInline({ componentName: '' }, '<Unregistered />'));
    await waitFor(() => {
      expect(document.body.textContent).toContain('<Unregistered />');
    });
  });

  test('an inline Mirror written with the older anchor spelling resolves, and an edit writes name', async () => {
    const { getEditor } = mountEditor(
      docWithInline({
        componentName: 'Mirror',
        sourceRaw: '<Mirror src="pricing" anchor="plans" />',
        attributes: [
          { type: 'mdxJsxAttribute', name: 'src', value: 'pricing' },
          { type: 'mdxJsxAttribute', name: 'anchor', value: 'plans' },
        ],
        props: { src: 'pricing', anchor: 'plans' },
      }),
    );
    await waitFor(() => {
      expect(document.querySelector('[data-jsx-inline-widget]')?.textContent).toContain(
        'pricing#plans',
      );
    });
    const editor = getEditor();
    editor.commands.setNodeSelection(1 + 'before '.length);
    fireEvent.click(gearButton());

    const nameField = await screen.findByDisplayValue('plans');
    fireEvent.change(nameField, { target: { value: 'faq' } });
    fireEvent.blur(nameField);

    await waitFor(() => {
      const saved = getSharedMarkdownManager().serialize(editor.getJSON());
      expect(saved).toContain('<Mirror src="pricing" name="faq" />');
      expect(saved).not.toContain('anchor=');
    });
  });

  test('NodeSelection opens the PropPanel popover and a commit stamps sourceDirty', async () => {
    const { getEditor } = mountEditor(
      docWithInline({
        componentName: 'Callout',
        sourceRaw: '<Callout type="warning" title="careful" />',
        props: { type: 'warning', title: 'careful' },
      }),
    );
    await waitFor(() => {
      expect(document.querySelector('[data-jsx-inline-widget]')).toBeTruthy();
    });
    const editor = getEditor();
    {
      editor.commands.setNodeSelection(1 + 'before '.length);
      fireEvent.click(gearButton());

      const titleInput = await screen.findByDisplayValue('careful');
      fireEvent.change(titleInput, { target: { value: 'updated' } });

      await waitFor(() => {
        let dirty = false;
        let title = '';
        editor.state.doc.descendants((node) => {
          if (node.type.name === 'jsxInline') {
            dirty = node.attrs.sourceDirty === true;
            title = (node.attrs.props as Record<string, string>).title;
          }
        });
        expect(dirty).toBe(true);
        expect(title).toBe('updated');
      });
    }
  });
});
