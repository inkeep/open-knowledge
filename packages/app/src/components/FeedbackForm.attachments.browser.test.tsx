import { fireEvent, screen } from '@testing-library/react';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { TooltipProvider } from '@/components/ui/tooltip';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { FeedbackForm } from './FeedbackForm';

function renderForm() {
  renderWithI18n(
    <TooltipProvider>
      <textarea aria-label="Editor" />
      <FeedbackForm source="test" />
    </TooltipProvider>,
  );
  return screen.getByPlaceholderText('Tell us more (optional)');
}

function fileTransfer(files: readonly File[]) {
  const transfer = new DataTransfer();
  for (const file of files) transfer.items.add(file);
  return transfer;
}

function paste(target: Element, clipboardData: DataTransfer) {
  const event = new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true });
  fireEvent(target, event);
  return event;
}

function png(name: string, trailingBytes = '') {
  const bytes = Uint8Array.from(
    atob(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aN0sAAAAASUVORK5CYII=',
    ),
    (byte) => byte.charCodeAt(0),
  );
  return new File([bytes, trailingBytes], name, { type: 'image/png' });
}

describe('feedback form image intake', () => {
  test('attaches an image pasted into the message and announces it', async () => {
    const message = renderForm();
    const event = paste(message, fileTransfer([png('image.png')]));
    expect(event.defaultPrevented).toBe(true);
    expect(await screen.findByText('image.png')).not.toBeNull();
    expect(screen.getByText('1 image attached')).not.toBeNull();
  });

  test('leaves image pastes outside the form, such as in the editor, alone', () => {
    renderForm();
    const event = paste(
      screen.getByRole('textbox', { name: 'Editor' }),
      fileTransfer([png('image.png')]),
    );
    expect(event.defaultPrevented).toBe(false);
    expect(screen.queryByText('image.png')).toBeNull();
  });

  test('leaves text pastes into the message alone', () => {
    const message = renderForm();
    const text = new DataTransfer();
    text.setData('text/plain', 'hi');
    const event = paste(message, text);
    expect(event.defaultPrevented).toBe(false);
  });

  test('attaches an image dropped on the message box', async () => {
    const message = renderForm();
    const dataTransfer = fileTransfer([png('dropped.png')]);
    fireEvent(
      message,
      new DragEvent('dragover', { dataTransfer, bubbles: true, cancelable: true }),
    );
    fireEvent(message, new DragEvent('drop', { dataTransfer, bubbles: true, cancelable: true }));
    expect(await screen.findByText('dropped.png')).not.toBeNull();
  });

  test('says why a pasted image was not attached', async () => {
    const message = renderForm();
    paste(message, fileTransfer([new File(['gif'], 'image.gif', { type: 'image/gif' })]));
    expect(await screen.findByText('Only PNG, JPEG, or WebP images are allowed.')).not.toBeNull();
    expect(screen.queryByText('image.gif')).toBeNull();
  });

  test('keeps two different pasted screenshots that share the clipboard name', async () => {
    const message = renderForm();
    paste(message, fileTransfer([png('image.png')]));
    paste(message, fileTransfer([png('image.png', 'bigger png')]));
    await expect.element(page.getByText('image.png', { exact: true })).toHaveLength(2);
    expect(screen.getByText('2 images attached')).not.toBeNull();
  });

  test('ignores image pastes while the feedback is being sent', async () => {
    const pending = Promise.withResolvers<Response>();
    const finishSubmission = () => pending.resolve(Response.json({ reference: 'test-feedback' }));
    vi.stubGlobal('fetch', () => pending.promise);
    onTestFinished(() => {
      finishSubmission();
      vi.unstubAllGlobals();
    });

    const message = renderForm();
    await page.getByRole('radio', { name: 'Good' }).click();
    await page.getByRole('button', { name: 'Send' }).click();
    await expect.element(page.getByRole('button', { name: 'Sending' })).toBeVisible();
    const event = paste(message, fileTransfer([png('image.png')]));
    expect(event.defaultPrevented).toBe(false);
    expect(screen.queryByText('image.png')).toBeNull();

    finishSubmission();
    await expect.element(page.getByRole('button', { name: 'Send' })).toBeVisible();
  });

  test('tells people they can drop, paste, or attach images', () => {
    renderForm();
    expect(screen.getByText('Drop, paste, or attach up to 3 images.')).not.toBeNull();
  });
});
