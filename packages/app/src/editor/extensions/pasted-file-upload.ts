import { type Editor, Extension, type TiptapEditorHTMLElement } from '@tiptap/core';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import { admitAssetUpload, assetUploadAdmissible, uploadAndInsert } from '../image-upload/index.ts';

function uploadPastedFiles(editor: Editor, files: readonly File[]): void {
  for (const file of files) {
    uploadAndInsert(file, editor, editor.state.selection.from, {
      entry: 'paste',
      intake: 'clipboard_paste',
    });
  }
}

export function takePastedImageFiles(view: EditorView, files: readonly File[]): boolean {
  const editor = (view.dom as TiptapEditorHTMLElement).editor;
  if (!editor || !assetUploadAdmissible(editor, files)) return false;
  uploadPastedFiles(editor, files);
  return true;
}

export const PastedFileUpload = Extension.create({
  name: 'pastedFileUpload',
  addProseMirrorPlugins() {
    const editor = this.editor;
    return [
      new Plugin({
        key: new PluginKey('pastedFileUpload'),
        props: {
          handlePaste(_view, event) {
            const data = event.clipboardData;
            if (!data || data.files.length === 0 || data.getData('text/html') !== '') return false;
            const files = Array.from(data.files);
            event.preventDefault();
            if (admitAssetUpload(editor, files)) uploadPastedFiles(editor, files);
            return true;
          },
        },
      }),
    ];
  },
});
