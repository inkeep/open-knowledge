import type {
  ChatAttachmentRequest,
  ChatAttachmentResult,
  OkDesktopBridge,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { screen } from '@testing-library/react';

export const STAGED_DRAFT_ID = '93770000-0000-4000-8000-0000000000aa';

export function stagedPathOf(name: string): string {
  return `/uploads/${STAGED_DRAFT_ID}/${name}`;
}

export function stagingBridge(
  requests: ChatAttachmentRequest[] = [],
): NonNullable<OkDesktopBridge['chatAttachments']> {
  return {
    dispatch: async (request): Promise<ChatAttachmentResult> => {
      requests.push(request);
      switch (request.kind) {
        case 'create':
          return {
            ok: true,
            kind: 'create',
            draftId: STAGED_DRAFT_ID,
            directory: stagedPathOf('').slice(0, -1),
          };
        case 'stage':
          return {
            ok: true,
            kind: 'stage',
            path: stagedPathOf(request.name),
            sizeBytes: request.bytes.length,
            reused: false,
          };
        case 'stage-path':
          return {
            ok: true,
            kind: 'stage',
            path: stagedPathOf(request.path.slice(request.path.lastIndexOf('/') + 1)),
            sizeBytes: 0,
            reused: false,
          };
        case 'associate':
          return { ok: true, kind: 'associate', directory: stagedPathOf('').slice(0, -1) };
        default:
          return { ok: true, kind: request.kind };
      }
    },
  };
}

const DROP_TEST_PNG_BYTES = [0x89, 0x50, 0x4e, 0x47];
export const DROP_TEST_PNG_BASE64 = btoa(String.fromCharCode(...DROP_TEST_PNG_BYTES));
export const DROP_TEST_FILE_NAME = 'drop-me.png';

export function makeImageFile(name = DROP_TEST_FILE_NAME) {
  return new File([new Uint8Array(DROP_TEST_PNG_BYTES)], name, { type: 'image/png' });
}

export function makeFilesDataTransfer(files: readonly File[]) {
  return {
    types: ['Files'],
    files,
    items: files.map((file) => ({ kind: 'file', type: file.type, getAsFile: () => file })),
    dropEffect: 'none',
    effectAllowed: 'all',
    getData: () => '',
  };
}

function escapeForRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function attachmentChipEvidence(name: string): HTMLElement | null {
  const pattern = new RegExp(escapeForRegExp(name), 'i');
  const isUploadPlaceholder = (element: HTMLElement) =>
    element.closest('[data-testid$="-pending-upload"]') !== null;
  const candidates = [
    ...screen.queryAllByLabelText(pattern),
    ...screen.queryAllByAltText(pattern),
    ...screen.queryAllByText(pattern),
  ].filter((element) => !isUploadPlaceholder(element));
  if (candidates.length > 0) return candidates[0] ?? null;
  return document.querySelector<HTMLElement>(
    `[title*="${name}"]:not([data-testid$="-pending-upload"])`,
  );
}

export function removeAttachmentButton(name: string): HTMLElement | undefined {
  const pattern = new RegExp(escapeForRegExp(name), 'i');
  return screen
    .queryAllByRole('button', { name: /remove|delete|dismiss/i })
    .find((button) => pattern.test(button.getAttribute('aria-label') ?? ''));
}

export function dropRefusalText(): string {
  return Array.from(document.querySelectorAll('[data-testid="composer-drop-refusal"]'))
    .map((el) => el.textContent?.trim() ?? '')
    .join(' ')
    .trim();
}

export function liveRegionTexts(): string[] {
  return Array.from(document.querySelectorAll('[role="status"],[role="alert"],[aria-live]'))
    .map((el) => el.textContent?.trim() ?? '')
    .filter((text) => text !== '');
}

export function collectImageParts(
  value: unknown,
  seen = new Set<object>(),
): Array<Record<string, unknown>> {
  if (typeof value !== 'object' || value === null) return [];
  if (seen.has(value)) return [];
  seen.add(value);
  if (Array.isArray(value)) {
    return value.flatMap((item) => collectImageParts(item, seen));
  }
  const record = value as Record<string, unknown>;
  const own = record.kind === 'image' ? [record] : [];
  return [...own, ...Object.values(record).flatMap((nested) => collectImageParts(nested, seen))];
}

export const COPIED_FILE_CASES = [
  { name: 'copied.pdf', type: 'application/pdf', bytes: [0, 255], kind: 'path' },
  { name: 'copied.png', type: 'image/png', bytes: [0x89, 0x50, 0x4e, 0x47], kind: 'image' },
  { name: 'copied.txt', type: 'text/plain', bytes: [104, 101, 108, 108, 111], kind: 'blob' },
] as const;
