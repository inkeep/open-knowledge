import { screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, onTestFinished, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { withAppStylesheet } from '../../../tests/foundation/theme-cases.test-helper';
import { CodePreviewEditModal } from './CodePreviewEditModal';

const modalBody = page.getByTestId('ok-code-preview-edit-modal-body');
const sourcePane = page.getByTestId('ok-code-preview-edit-modal-source');
const previewPane = page.getByTestId('ok-code-preview-edit-modal-preview');
const editor = sourcePane.getByRole('textbox', { name: /\S/ });

async function useWideViewport() {
  const { innerWidth: width, innerHeight: height } = window;
  onTestFinished(() => page.viewport(width, height));
  await page.viewport(1280, 900);
}

function Harness(props: {
  initialValue?: string;
  renderPreview?: (value: string, setValue: (value: string) => void) => React.ReactNode;
  onSave: (value: string) => void;
}) {
  const [open, setOpen] = useState(true);
  return (
    <CodePreviewEditModal
      open={open}
      onOpenChange={setOpen}
      initialValue={props.initialValue ?? '<p>hello</p>'}
      language="html"
      title="Edit HTML preview"
      onSave={props.onSave}
      renderPreview={props.renderPreview}
    />
  );
}

describe('CodePreviewEditModal', () => {
  withAppStylesheet();

  test('CodePreviewEditModal names the CodeMirror textbox', async () => {
    renderWithI18n(<Harness onSave={() => {}} />);
    await expect.element(editor).toHaveAttribute('contenteditable', 'true');
  });

  test('Cancel discards the draft (onSave not called)', async () => {
    let saveCount = 0;
    renderWithI18n(
      <Harness
        onSave={() => {
          saveCount += 1;
        }}
      />,
    );
    await userEvent.fill(editor, '<p>unsaved</p>');
    await userEvent.click(page.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => {
      expect(screen.queryByTestId('ok-code-preview-edit-modal-body')).toBeNull();
    });
    expect(saveCount).toBe(0);
  });

  test('default helper copy renders shortcut keys as shared kbd chips', async () => {
    renderWithI18n(<Harness onSave={() => {}} />);
    await screen.findByTestId('ok-code-preview-edit-modal-source');

    const dialog = await screen.findByRole('dialog', { name: 'Edit HTML preview' });
    const shortcutKeys = Array.from(dialog.querySelectorAll('kbd'), (key) => key.textContent);
    expect(shortcutKeys).toEqual(['Cmd/Ctrl+Enter', 'Esc']);
  });

  test('Save commits the current draft via onSave', async () => {
    let saved: string | null = null;
    renderWithI18n(
      <Harness
        onSave={(v) => {
          saved = v;
        }}
      />,
    );
    await screen.findByTestId('ok-code-preview-edit-modal-source');
    await userEvent.click(page.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => {
      expect(saved).toBe('<p>hello</p>');
    });
  });

  test('preview pane renders only when renderPreview is supplied', async () => {
    let saved: string | null = null;
    const { unmount } = renderWithI18n(
      <Harness
        onSave={(v) => {
          saved = v;
        }}
      />,
    );
    await expect.element(sourcePane).toBeInTheDocument();
    expect(previewPane.query()).toBeNull();
    unmount();

    renderWithI18n(
      <Harness
        onSave={(v) => {
          saved = v;
        }}
        renderPreview={(value) => <div data-testid="preview-marker">{value}</div>}
      />,
    );
    const preview = await screen.findByTestId('ok-code-preview-edit-modal-preview');
    expect(preview.textContent ?? '').toContain('<p>hello</p>');
    expect(saved).toBeNull();
  });

  test('the preview renders to the left of the source on wide viewports in a contained scroll area', async () => {
    await useWideViewport();
    renderWithI18n(<Harness onSave={() => {}} renderPreview={(value) => <div>{value}</div>} />);
    await expect.element(editor).toBeVisible();
    const source = sourcePane.element().getBoundingClientRect();
    const preview = previewPane.element().getBoundingClientRect();
    expect(source.width).toBeGreaterThan(0);
    expect(preview.width).toBeGreaterThan(0);
    expect(preview.right).toBeLessThan(source.left);
    const style = getComputedStyle(modalBody.element());
    expect(style.overflowY).toBe('auto');
    expect(style.overscrollBehaviorY).toBe('contain');
  });

  test('a source-only modal uses the full width on a wide viewport', async () => {
    await useWideViewport();
    renderWithI18n(<Harness onSave={() => {}} />);
    await expect.element(editor).toBeVisible();
    const body = modalBody.element();
    const source = sourcePane.element().getBoundingClientRect();
    expect(source.width).toBeGreaterThan(0);
    expect(source.width).toBeCloseTo(body.getBoundingClientRect().width);
  });

  test('preview-originated edits write back into the draft and commit on Save', async () => {
    let saved: string | null = null;
    renderWithI18n(
      <Harness
        onSave={(v) => {
          saved = v;
        }}
        renderPreview={(value, setValue) => (
          <div>
            <div data-testid="preview-value">{value}</div>
            <button type="button" onClick={() => setValue('<p>from-canvas</p>')}>
              preview-edit
            </button>
          </div>
        )}
      />,
    );
    await userEvent.click(page.getByRole('button', { name: 'preview-edit' }));
    await waitFor(() => {
      expect(screen.getByTestId('preview-value').textContent).toBe('<p>from-canvas</p>');
    });
    await userEvent.click(page.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => {
      expect(saved).toBe('<p>from-canvas</p>');
    });
  });

  test('Cancel after a preview-originated edit still discards (onSave not called)', async () => {
    let saved: string | null = null;
    renderWithI18n(
      <Harness
        onSave={(v) => {
          saved = v;
        }}
        renderPreview={(_value, setValue) => (
          <button type="button" onClick={() => setValue('<p>canvas-edit</p>')}>
            preview-edit
          </button>
        )}
      />,
    );
    await userEvent.click(page.getByRole('button', { name: 'preview-edit' }));
    await userEvent.click(page.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => {
      expect(screen.queryByTestId('ok-code-preview-edit-modal-body')).toBeNull();
    });
    expect(saved).toBeNull();
  });

  test('re-opening with a new initialValue re-seeds the editor', async () => {
    const saved: string[] = [];
    function ReSeedHarness() {
      const [open, setOpen] = useState(true);
      const [version, setVersion] = useState(0);
      const initial = version === 0 ? '<h1>first</h1>' : '<h1>second</h1>';
      return (
        <>
          <button
            type="button"
            data-testid="bump"
            onClick={() => {
              setVersion(1);
              setOpen(true);
            }}
          >
            bump
          </button>
          <CodePreviewEditModal
            open={open}
            onOpenChange={setOpen}
            initialValue={initial}
            language="html"
            title="Edit"
            onSave={(v) => {
              saved.push(v);
            }}
          />
        </>
      );
    }
    renderWithI18n(<ReSeedHarness />);
    await screen.findByTestId('ok-code-preview-edit-modal-source');
    await userEvent.click(page.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => {
      expect(saved).toEqual(['<h1>first</h1>']);
    });
    await expect.element(page.getByRole('dialog')).not.toBeInTheDocument();
    await userEvent.click(page.getByRole('button', { name: 'bump' }));
    await screen.findByTestId('ok-code-preview-edit-modal-source');
    await userEvent.click(page.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => {
      expect(saved).toEqual(['<h1>first</h1>', '<h1>second</h1>']);
    });
  });

  test('Cmd/Ctrl+Enter commits the draft via onSave and closes the modal', async () => {
    let saved: string | null = null;
    renderWithI18n(
      <Harness
        initialValue="graph TD; A-->B"
        onSave={(v) => {
          saved = v;
        }}
      />,
    );
    await userEvent.click(editor);
    await expect.element(editor).toHaveFocus();
    await userEvent.keyboard(
      /Mac/.test(navigator.platform) ? '{Meta>}{Enter}{/Meta}' : '{Control>}{Enter}{/Control}',
    );

    await waitFor(() => {
      expect(saved).toBe('graph TD; A-->B');
    });
    await waitFor(() => {
      expect(screen.queryByTestId('ok-code-preview-edit-modal-body')).toBeNull();
    });
  });
});
