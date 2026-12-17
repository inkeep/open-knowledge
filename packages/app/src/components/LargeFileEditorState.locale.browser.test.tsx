import { DOCUMENT_OPEN_BYTE_LIMIT } from '@inkeep/openknowledge-core/constants/document-open';
import { FALLBACK_LOCALE } from '@inkeep/openknowledge-core/i18n/resolve-locale';
import { ASSET_TEXT_MAX_BYTES } from '@inkeep/openknowledge-core/schemas/api';
import { act, cleanup, screen } from '@testing-library/react';
import { afterEach, describe, expect, test } from 'vitest';
import { dynamicActivate } from '@/lib/activate-locale';
import { formatLocalizedDecimalByteSize, formatLocalizedFileSize } from '@/lib/byte-size';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { LargeFileEditorState } from './LargeFileEditorState';
import { ReadOnlyEditLimitNote } from './ReadOnlyEditLimitNote';

const BIG_PAGE_BYTES = 2_202_010;
const MID_FILE_BYTES = 615_000;

async function activate(locale: 'en' | 'fr') {
  await act(() => dynamicActivate(locale));
}

afterEach(async () => {
  cleanup();
  await act(() => dynamicActivate(FALLBACK_LOCALE));
});

describe('sizes in the too-large refusal and the read-only note follow the reader locale', () => {
  test('English keeps a decimal point and the English units', async () => {
    await activate('en');
    renderWithI18n(
      <>
        <LargeFileEditorState
          documentPath="bigpage.md"
          size={BIG_PAGE_BYTES}
          limit={ASSET_TEXT_MAX_BYTES}
        />
        <ReadOnlyEditLimitNote
          fileName="mid.ts"
          size={MID_FILE_BYTES}
          limit={DOCUMENT_OPEN_BYTE_LIMIT}
        />
      </>,
    );

    expect(screen.getByRole('status').textContent).toContain(
      'bigpage.md is 2.1 MiB. OpenKnowledge currently opens files up to 1 MiB.',
    );
    expect(screen.getByTestId('read-only-edit-limit-note').textContent).toContain(
      'mid.ts is 600.6 KiB, over the 512 KiB limit for editing.',
    );
  });

  test('French uses a decimal comma and the French unit symbols', async () => {
    await activate('fr');
    renderWithI18n(
      <>
        <LargeFileEditorState
          documentPath="bigpage.md"
          size={BIG_PAGE_BYTES}
          limit={ASSET_TEXT_MAX_BYTES}
        />
        <ReadOnlyEditLimitNote
          fileName="mid.ts"
          size={MID_FILE_BYTES}
          limit={DOCUMENT_OPEN_BYTE_LIMIT}
        />
      </>,
    );

    const refusal = screen.getByRole('status').textContent ?? '';
    expect(refusal).toContain('2,1 Mio');
    expect(refusal).toContain('1 Mio');
    expect(refusal).not.toMatch(/MiB|2\.1/);

    const note = screen.getByTestId('read-only-edit-limit-note').textContent ?? '';
    expect(note).toContain('600,6 Kio');
    expect(note).toContain('512 Kio');
    expect(note).not.toMatch(/KiB|600\.6/);
  });

  test('upload limits and storage sizes outside the editor use the same French labels', async () => {
    await activate('fr');
    expect(formatLocalizedFileSize(20 * 1024 * 1024)).toBe('20 Mio');
    expect(formatLocalizedDecimalByteSize(1_500_000_000)).toBe('1,5 Go');
    expect(formatLocalizedFileSize(900)).toBe('900 o');

    await activate('en');
    expect(formatLocalizedFileSize(20 * 1024 * 1024)).toBe('20 MiB');
    expect(formatLocalizedDecimalByteSize(1_500_000_000)).toBe('1.5 GB');
    expect(formatLocalizedFileSize(900)).toBe('900 B');
  });
});
