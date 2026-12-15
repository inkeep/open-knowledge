import { MarkdownManager } from '@inkeep/openknowledge-core';
import { sharedExtensions as coreExtensions } from '@inkeep/openknowledge-core/extensions/shared';
import { Editor, type JSONContent } from '@tiptap/core';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { createHandlePaste } from '../clipboard/handle-paste.ts';
import { dispatchPaste } from '../clipboard/paste-event.test-helper.ts';
import { admitAssetUpload, assetUploadAdmissible, uploadAndInsert } from '../image-upload/index.ts';
import { takePastedImageFiles } from './pasted-file-upload.ts';
import { sharedExtensions } from './shared.ts';

vi.mock('../image-upload/index.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../image-upload/index.ts')>()),
  admitAssetUpload: vi.fn(() => true),
  assetUploadAdmissible: vi.fn(() => true),
  uploadAndInsert: vi.fn(async () => {}),
}));

const upload = {
  admitAssetUpload: vi.mocked(admitAssetUpload),
  assetUploadAdmissible: vi.mocked(assetUploadAdmissible),
  uploadAndInsert: vi.mocked(uploadAndInsert),
};
const mdManager = new MarkdownManager({ extensions: coreExtensions });
const editors: Editor[] = [];

afterEach(() => {
  while (editors.length > 0) editors.pop()?.destroy();
  document.body.replaceChildren();
  upload.admitAssetUpload.mockClear();
  upload.assetUploadAdmissible.mockClear();
  upload.uploadAndInsert.mockClear();
});

function mountEditor(md: string): Editor {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const editor = new Editor({
    element: host,
    content: mdManager.parse(md) as JSONContent,
    extensions: sharedExtensions,
    editorProps: { handlePaste: createHandlePaste({ mdManager, takePastedImageFiles }) },
  });
  editors.push(editor);
  return editor;
}

function pngFile(name: string): File {
  return new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], name, { type: 'image/png' });
}

function imageSources(doc: ProseMirrorNode): string[] {
  const sources: string[] = [];
  doc.descendants((node) => {
    if (node.type.name === 'image') sources.push(String(node.attrs.src));
    if (node.type.name === 'jsxComponent' && node.attrs.componentName === 'CommonMarkImage') {
      sources.push(String(node.attrs.props.src));
    }
  });
  return sources;
}

const browserImageCopy =
  '<meta charset="utf-8"><img src="clipboard-unavailable.png" alt="Copied image">';

describe('pasting an image that arrives as a file and as HTML', () => {
  test('uploads the file and does not insert the HTML image', () => {
    const editor = mountEditor('Before\n');
    const file = pngFile('image.png');
    dispatchPaste(editor, { 'text/html': browserImageCopy }, [file]);
    expect(upload.uploadAndInsert).toHaveBeenCalledTimes(1);
    expect(upload.uploadAndInsert).toHaveBeenCalledWith(
      file,
      editor,
      expect.any(Number),
      expect.objectContaining({ entry: 'paste', intake: 'clipboard_paste' }),
    );
    expect(imageSources(editor.state.doc)).toEqual([]);
  });

  test('uploads the file when the HTML wraps the image in a fragment and a link', () => {
    const editor = mountEditor('Before\n');
    const html =
      '<html><body><!--StartFragment--><a href="https://example.test/page"><img src="clipboard-a.png"></a><!--EndFragment--></body></html>';
    dispatchPaste(editor, { 'text/html': html }, [pngFile('image.png')]);
    expect(upload.uploadAndInsert).toHaveBeenCalledTimes(1);
    expect(imageSources(editor.state.doc)).toEqual([]);
  });

  test('keeps rich HTML that comes with an image preview of it', () => {
    const editor = mountEditor('Before\n');
    const html = '<table><tr><td>Revenue</td><td>42</td></tr></table>';
    dispatchPaste(editor, { 'text/html': html }, [pngFile('preview.png')]);
    expect(upload.uploadAndInsert).not.toHaveBeenCalled();
    expect(editor.state.doc.textContent).toContain('Revenue');
  });

  test('keeps HTML that has text beside its image', () => {
    const editor = mountEditor('Before\n');
    const html = '<p>Quarterly chart <img src="clipboard-chart.png"></p>';
    dispatchPaste(editor, { 'text/html': html }, [pngFile('chart.png')]);
    expect(upload.uploadAndInsert).not.toHaveBeenCalled();
    expect(editor.state.doc.textContent).toContain('Quarterly chart');
    expect(imageSources(editor.state.doc)).toEqual(['clipboard-chart.png']);
  });

  test('keeps the HTML when it carries more images than files', () => {
    const editor = mountEditor('Before\n');
    const html = '<img src="clipboard-one.png"><img src="clipboard-two.png">';
    dispatchPaste(editor, { 'text/html': html }, [pngFile('one.png')]);
    expect(upload.uploadAndInsert).not.toHaveBeenCalled();
    expect(imageSources(editor.state.doc)).toEqual(['clipboard-one.png', 'clipboard-two.png']);
  });

  test('inserts an HTML image when no file comes with it', () => {
    const editor = mountEditor('Before\n');
    dispatchPaste(editor, { 'text/html': browserImageCopy }, []);
    expect(upload.uploadAndInsert).not.toHaveBeenCalled();
    expect(imageSources(editor.state.doc)).toEqual(['clipboard-unavailable.png']);
  });

  test('uploads a pasted file that has no HTML', () => {
    const editor = mountEditor('Before\n');
    dispatchPaste(editor, {}, [pngFile('image.png')]);
    expect(upload.uploadAndInsert).toHaveBeenCalledTimes(1);
    expect(imageSources(editor.state.doc)).toEqual([]);
  });

  test('inserts the HTML image without a refusal when the upload would be refused', () => {
    upload.assetUploadAdmissible.mockReturnValueOnce(false);
    const editor = mountEditor('Before\n');
    dispatchPaste(editor, { 'text/html': browserImageCopy }, [pngFile('image.png')]);
    expect(upload.uploadAndInsert).not.toHaveBeenCalled();
    expect(upload.admitAssetUpload).not.toHaveBeenCalled();
    expect(imageSources(editor.state.doc)).toEqual(['clipboard-unavailable.png']);
  });

  test('refuses a file pasted without HTML once when uploads are refused', () => {
    upload.admitAssetUpload.mockReturnValueOnce(false);
    const editor = mountEditor('Before\n');
    dispatchPaste(editor, {}, [pngFile('image.png')]);
    expect(upload.admitAssetUpload).toHaveBeenCalledTimes(1);
    expect(upload.uploadAndInsert).not.toHaveBeenCalled();
    expect(imageSources(editor.state.doc)).toEqual([]);
  });
});
