import { type Extensions, getSchema } from '@tiptap/core';
import { sharedExtensions } from '@/editor/extensions/shared';
import { DiffJsxComponent } from './diff-jsx-block';

const DROP_NAMES = new Set([
  'slashCommand',
  'blockDragHandle',
  'blockMover',
  'tableInsertControls',
  'tableRowEdges',
  'trailingAffordance',
  'fileHandler',
  'pastedFileUpload',
  'gfmAutolink',
  'inlineLinkInputRule',
  'keyboardNav',
  'tiptapFindReplace',
  'selectionState',
  'sourceDirtyObserver',
  'tabFocusTrap',
  'headingCopyLink',
]);

export const diffExtensions: Extensions = sharedExtensions
  .filter((ext) => !DROP_NAMES.has(ext.name))
  .map((ext) => (ext.name === 'jsxComponent' ? DiffJsxComponent : ext));

export const diffSchema = getSchema(diffExtensions);
