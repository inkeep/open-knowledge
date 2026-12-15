import { MarkdownManager } from '@inkeep/openknowledge-core';
import { UploadCreateRequestSchema } from '@inkeep/openknowledge-core/uploads';
import { describe, expect, test } from 'vitest';
import { sharedExtensions } from '../extensions/shared';
import { mediaSrcOfAssetPath } from '../utils/media-src.ts';
import { assetBytes } from './cloud-lifecycle.test-helper.ts';
import { buildCloudCreateRequest } from './cloud-upload-queue.ts';
import { buildMediaJsxNodeData, insertShapeForUpload } from './index.ts';

const mdManager = new MarkdownManager({ extensions: sharedExtensions });

const PNG_SHA256 = '4ffd8bb30991e3a6f28d1d03f1aedcd02ccf8e0cc16bb9e969e7bc2bda1ddf03';

const LIMITS = {
  maxSize: 64,
  singlePartMaxSize: 48,
  partSize: 8,
  maxConcurrentParts: 2,
};

function pngFile(name: string, type: string): File {
  return new File([assetBytes('png')], name, { type });
}

describe('cloud create request shape', () => {
  test('a small file declares its name, size, type, parent and whole-file sha256', async () => {
    const request = await buildCloudCreateRequest(
      pngFile('gate.png', 'image/png'),
      { parentDocName: 'docs/note.md' },
      LIMITS,
    );
    expect(request).toEqual({
      target: { kind: 'new', name: 'gate.png', parentDocumentPath: 'docs/note.md' },
      size: 33,
      contentType: 'image/png',
      sha256: PNG_SHA256,
    });
    expect(UploadCreateRequestSchema.safeParse(request).success).toBe(true);
  });

  test('a file past the single-part ceiling is created without a whole-file hash', async () => {
    const request = await buildCloudCreateRequest(
      pngFile('gate.png', 'image/png'),
      { parentDocName: 'docs/note.md' },
      { ...LIMITS, singlePartMaxSize: 32 },
    );
    expect(request?.sha256).toBeUndefined();
    expect(request?.size).toBe(33);
  });

  test('a sidebar drop names its drop folder as the destination, with no placement beside it', async () => {
    const request = await buildCloudCreateRequest(
      pngFile('gate.png', 'image/png'),
      { parentDocName: 'archive/2026/gate.png', placement: 'parent_dir', folder: 'archive/2026' },
      LIMITS,
    );
    expect(request.target).toEqual({
      kind: 'new',
      name: 'gate.png',
      folder: 'archive/2026',
    });
    expect(UploadCreateRequestSchema.safeParse(request).success).toBe(true);
  });

  test('a drop at the content root names the root folder', async () => {
    const request = await buildCloudCreateRequest(
      pngFile('gate.png', 'image/png'),
      { parentDocName: 'gate.png', placement: 'parent_dir', folder: '' },
      LIMITS,
    );
    expect(request.target).toMatchObject({ kind: 'new', folder: '' });
    expect(request.target).not.toHaveProperty('placement');
  });

  test('a placement with no drop folder rides inside the new target', async () => {
    const request = await buildCloudCreateRequest(
      pngFile('gate.png', 'image/png'),
      { parentDocName: 'docs/note.md', placement: 'parent_dir' },
      LIMITS,
    );
    expect(request.target).toEqual({
      kind: 'new',
      name: 'gate.png',
      parentDocumentPath: 'docs/note.md',
      placement: 'parent_dir',
    });
  });

  test('a name that a header could not carry verbatim rides the JSON body unchanged', async () => {
    const name = 'café \u{1F4F7}.png';
    const request = await buildCloudCreateRequest(
      pngFile(name, 'image/png'),
      { parentDocName: 'docs/note.md' },
      LIMITS,
    );
    expect(JSON.parse(JSON.stringify(request)).target.name).toBe(name);
  });

  test('a typeless file with no extension keeps its name and is typed by its bytes', async () => {
    const request = await buildCloudCreateRequest(
      pngFile('screenshot', ''),
      { parentDocName: 'docs/note.md' },
      LIMITS,
    );
    expect(request).toMatchObject({ target: { name: 'screenshot' }, contentType: 'image/png' });
  });

  test('a JPEG named like a PNG declares the JPEG type under its own name', async () => {
    const request = await buildCloudCreateRequest(
      new File([assetBytes('jpeg')], 'photo.png', { type: 'image/png' }),
      { parentDocName: 'docs/note.md' },
      LIMITS,
    );
    expect(request).toMatchObject({
      target: { name: 'photo.png' },
      size: 11,
      contentType: 'image/jpeg',
    });
  });

  test('text bytes named like an image are declared as text under that name, and image bytes as the image', async () => {
    const build = (file: File) =>
      buildCloudCreateRequest(file, { parentDocName: 'docs/note.md' }, LIMITS);
    expect(await build(pngFile('notes.png', 'image/png'))).toMatchObject({
      target: { name: 'notes.png' },
      contentType: 'image/png',
    });
    expect(
      await build(new File(['just some notes'], 'notes.png', { type: 'image/png' })),
    ).toMatchObject({ target: { name: 'notes.png' }, contentType: 'text/plain' });
  });

  test('a Markdown file sent as a file is declared as text under its own name', async () => {
    const build = (name: string) =>
      buildCloudCreateRequest(
        new File(['# Notes\n'], name),
        { parentDocName: 'docs/note.md' },
        LIMITS,
      );
    expect(await build('notes.md')).toMatchObject({
      target: { name: 'notes.md' },
      contentType: 'text/plain',
    });
    expect(await build('NOTES.MDX')).toMatchObject({
      target: { name: 'NOTES.MDX' },
      contentType: 'text/plain',
    });
  });

  test('a pasted file asks for paste naming, and a sidebar drop asks for none', async () => {
    const pasted = await buildCloudCreateRequest(
      pngFile('image.png', 'image/png'),
      { parentDocName: 'docs/note.md', intake: 'clipboard_paste' },
      LIMITS,
    );
    const dropped = await buildCloudCreateRequest(
      pngFile('image.png', 'image/png'),
      { parentDocName: 'inbox/image.png', placement: 'parent_dir', folder: 'inbox' },
      LIMITS,
    );
    expect(pasted.target).toMatchObject({
      kind: 'new',
      name: 'image.png',
      naming: 'paste',
    });
    expect(pasted).not.toHaveProperty('naming');
    expect(dropped.target).not.toHaveProperty('naming');
    expect(UploadCreateRequestSchema.safeParse(pasted).success).toBe(true);
  });
});

describe('cloud insert shape', () => {
  test('a cloud upload reads its shape off the record path the server answered', () => {
    expect(insertShapeForUpload('notes/photo.png', 'notes/note.md')).toEqual({
      kind: 'jsx-img',
      ext: 'png',
    });
    expect(insertShapeForUpload('notes/beach.jpg', 'notes/note.md')).toEqual({
      kind: 'jsx-img',
      ext: 'jpg',
    });
  });

  test('the widened cloud kinds insert the shape their extension asks for, not an image', () => {
    expect(insertShapeForUpload('notes/report.pdf', 'notes/note.md').kind).toBe('jsx-file');
    expect(insertShapeForUpload('notes/clip.mp4', 'notes/note.md').kind).toBe('jsx-video');
    expect(insertShapeForUpload('notes/take.mp3', 'notes/note.md').kind).toBe('jsx-audio');
  });

  test('a cloud record at the content root has no folder segment to strip', () => {
    expect(insertShapeForUpload('photo.png', 'notes/note.md')).toEqual({
      kind: 'jsx-img',
      ext: 'png',
    });
  });

  test('the cloud record path inserts as a jsx img and round-trips byte-identically, with no hash in user content', () => {
    const recordPath = 'notes/beach-sunset.png';
    const dropped = buildMediaJsxNodeData('jsx-img', `/${recordPath}`);

    expect(dropped.attrs.componentName).toBe('img');
    expect(dropped.attrs.props).toEqual({ src: '/notes/beach-sunset.png' });

    const md = mdManager.serialize({ type: 'doc', content: [dropped] });
    expect(md).toContain('<img src="/notes/beach-sunset.png" />');
    expect(md).not.toContain('/projects/');
    expect(md).not.toContain('sha256-');

    const reparsed = mdManager.parse(md);
    expect(mdManager.serialize(reparsed)).toBe(md);
  });

  test('a dropped image whose stored name ends in a space inserts as an image whose saved src keeps the space encoded', () => {
    const recordPath = 'drop-shot.png ';
    const shape = insertShapeForUpload(recordPath, 'notes/note.md');
    expect(shape).toEqual({ kind: 'jsx-img', ext: 'png' });

    const dropped = buildMediaJsxNodeData('jsx-img', mediaSrcOfAssetPath(recordPath));
    const md = mdManager.serialize({ type: 'doc', content: [dropped] });
    expect(md).toContain('<img src="/drop-shot.png%20" />');

    const reparsed = mdManager.parse(md);
    expect(mdManager.serialize(reparsed)).toBe(md);
  });
});
