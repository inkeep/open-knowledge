import { cleanup } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, expect, onTestFinished, test, vi } from 'vitest';
import { cdp, commands, page } from 'vitest/browser';
import { CommentedDocProvider } from '@/comments/CommentedDocContext';
import { PropertyCommentButton } from '@/comments/PropertyCommentButton';
import { TooltipProvider } from '@/components/ui/tooltip';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { FrontmatterRow } from './FrontmatterRow';

vi.mock('@/comments/provider', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/comments/provider')>()),
  useCommentsAvailable: () => true,
}));
vi.mock('@/editor/document-access', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/editor/document-access')>()),
  useDocumentAccess: () => ({ canEdit: false, canComment: true, writeHold: null }),
}));

const stylesheet = document.createElement('style');

beforeAll(async () => {
  stylesheet.textContent = await commands.buildAppStylesheet();
  document.head.append(stylesheet);
});

afterAll(() => stylesheet.remove());

afterEach(cleanup);

async function emulateTouch(): Promise<void> {
  onTestFinished(async () => {
    await cdp().send('Emulation.setTouchEmulationEnabled', { enabled: false });
  });
  await cdp().send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
  expect(matchMedia('(pointer: coarse)').matches).toBe(true);
}

function renderRow(readOnly: boolean): void {
  renderWithI18n(
    <TooltipProvider>
      <CommentedDocProvider documentPath="notes" docId="doc-1">
        <FrontmatterRow
          keyName="reviewed"
          value={true}
          declared="boolean"
          sortableId={readOnly ? undefined : 'reviewed 0'}
          readOnly={readOnly}
          onCommit={() => {}}
          onChangeType={() => {}}
          onRemove={readOnly ? undefined : () => {}}
          rename={
            readOnly
              ? undefined
              : {
                  state: null,
                  onBegin: () => {},
                  onChangeDraft: () => {},
                  onCommit: () => {},
                  onCancel: () => {},
                }
          }
          actionSlot={<PropertyCommentButton propertyKey="reviewed" />}
        />
      </CommentedDocProvider>
    </TooltipProvider>,
  );
}

function shownWidth(name: string): number {
  return page.getByRole('button', { name, exact: true }).element().getBoundingClientRect().width;
}

test('a person who can only comment can tap Comment on a property with no control that takes focus', async () => {
  await emulateTouch();
  renderRow(true);

  await expect.element(page.getByRole('button', { name: 'Comment on reviewed' })).toBeVisible();
  expect(shownWidth('Comment on reviewed')).toBeGreaterThanOrEqual(24);

  await page.getByRole('button', { name: 'Comment on reviewed' }).click();

  await expect.element(page.getByRole('textbox')).toBeVisible();
});

test('a tap anywhere on a property row that takes edits shows its Comment and Remove controls', async () => {
  await emulateTouch();
  renderRow(false);
  expect(shownWidth('Comment on reviewed')).toBeLessThanOrEqual(1);
  expect(shownWidth('Remove reviewed')).toBeLessThanOrEqual(1);

  await page.getByTestId('property-row').click({ position: { x: 1, y: 1 } });

  await expect.poll(() => shownWidth('Comment on reviewed')).toBeGreaterThanOrEqual(24);
  expect(shownWidth('Remove reviewed')).toBeGreaterThanOrEqual(24);
});
