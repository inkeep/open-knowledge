import { afterEach, expect, test, vi } from 'vitest';
import { fileToAttachment, MAX_EMBEDDED_FILE_BYTES, MAX_IMAGE_BYTES } from './image-attachment';
import { stubImageCanvas } from './image-canvas.test-helper';

afterEach(() => {
  vi.unstubAllGlobals();
});

const STAGED_DRAFT = '/uploads/93770000-0000-4000-8000-000000000001';

function fromDownloads(name: string) {
  return {
    absPathOf: () => `/Users/qa/Downloads/${name}`,
    workspaceContentDir: '/Users/qa/project',
    stagePath: async (file: File) => `${STAGED_DRAFT}/${file.name}`,
  };
}

test('Desktop delivers an outside PDF by its staged copy, not its original path', async () => {
  const outcome = await fileToAttachment(
    new File([new Uint8Array([0, 255])], 'receipt.pdf', { type: 'application/pdf' }),
    fromDownloads('receipt.pdf'),
  );
  expect(outcome).toEqual({
    ok: true,
    part: {
      kind: 'path',
      path: `${STAGED_DRAFT}/receipt.pdf`,
      name: 'receipt.pdf',
      attachmentKind: 'file',
      sizeBytes: 2,
    },
  });
});

test('Desktop small outside text keeps its embedded content alongside its staged path', async () => {
  const outcome = await fileToAttachment(
    new File(['ABC'], 'notes.txt', { type: 'text/plain' }),
    fromDownloads('notes.txt'),
  );
  expect(outcome).toEqual({
    ok: true,
    part: {
      kind: 'blob',
      path: `${STAGED_DRAFT}/notes.txt`,
      name: 'notes.txt',
      mimeType: 'text/plain',
      data: 'ABC',
      textPayload: true,
      sizeBytes: 3,
    },
  });
});

test('Desktop large outside text travels by its staged path without embedding it', async () => {
  const outcome = await fileToAttachment(
    new File(['a'.repeat(MAX_EMBEDDED_FILE_BYTES + 1)], 'huge.txt', { type: 'text/plain' }),
    fromDownloads('huge.txt'),
  );
  expect(outcome).toEqual({
    ok: true,
    part: {
      kind: 'path',
      path: `${STAGED_DRAFT}/huge.txt`,
      name: 'huge.txt',
      attachmentKind: 'file',
      sizeBytes: MAX_EMBEDDED_FILE_BYTES + 1,
    },
  });
});

test('Desktop keeps inline image bytes alongside the staged copy of an outside image', async () => {
  const outcome = await fileToAttachment(
    new File([new Uint8Array([1, 2, 3])], 'photo.png', { type: 'image/png' }),
    fromDownloads('photo.png'),
  );
  expect(outcome).toEqual({
    ok: true,
    part: {
      kind: 'image',
      data: 'AQID',
      mimeType: 'image/png',
      name: 'photo.png',
      sizeBytes: 3,
      path: `${STAGED_DRAFT}/photo.png`,
    },
  });
});

test('Desktop shrinks only the inline copy of an outside image and delivers its staged copy', async () => {
  stubImageCanvas({ width: 4000, height: 3000 });
  const file = new File([new Uint8Array(MAX_IMAGE_BYTES * 3).fill(7)], 'photo.png', {
    type: 'image/png',
  });
  const outcome = await fileToAttachment(file, fromDownloads('photo.png'));
  expect(outcome).toMatchObject({
    ok: true,
    part: { kind: 'image', mimeType: 'image/webp', path: `${STAGED_DRAFT}/photo.png` },
  });
  if (!outcome.ok || outcome.part.kind !== 'image') throw new Error('Missing inline copy');
  expect(outcome.part.sizeBytes).toBeLessThanOrEqual(MAX_IMAGE_BYTES);
  expect(new Uint8Array(await file.arrayBuffer())).toEqual(
    new Uint8Array(MAX_IMAGE_BYTES * 3).fill(7),
  );
});

test('an over-budget Desktop GIF delivers its staged copy alongside a shrunk inline copy', async () => {
  stubImageCanvas({ width: 4000, height: 3000 });
  const outcome = await fileToAttachment(
    new File([new Uint8Array(MAX_IMAGE_BYTES * 2)], 'motion.gif', { type: 'image/gif' }),
    fromDownloads('motion.gif'),
  );
  expect(outcome).toMatchObject({
    ok: true,
    part: { kind: 'image', path: `${STAGED_DRAFT}/motion.gif` },
  });
  if (!outcome.ok || outcome.part.kind !== 'image') throw new Error('Missing inline copy');
  expect(outcome.part.sizeBytes).toBeLessThanOrEqual(MAX_IMAGE_BYTES);
});
