import {
  AUDIO_EXTENSIONS,
  IMAGE_EXTENSIONS,
  VIDEO_EXTENSIONS,
} from '@inkeep/openknowledge-core/constants/upload';
import { toDesktopAssetHref } from '@inkeep/openknowledge-core/utils/asset-href';
import { resolveAssetBrainPath } from '@inkeep/openknowledge-core/utils/link-targets';
import { type DefaultTreeAdapterMap, parse } from 'parse5';
import { mediaSrcOfAssetPath } from '../utils/media-src';
import { isPreviewMediaOrigin } from './preview-iframe-header';

const MEDIA_TAGS = new Set(['video', 'audio', 'source', 'img']);

function localMediaHref(value: string, docName: string, origin: string): string | null {
  const src = value.trim();
  if (/[\\\t\r\n]|%(?:2e|2f|5c)/i.test(src)) return null;
  const path = resolveAssetBrainPath(src, docName, { literal: false });
  if (!path) return null;
  const ext = /\.([^./]+)$/.exec(path)?.[1].toLowerCase();
  if (
    !ext ||
    !(IMAGE_EXTENSIONS.has(ext) || VIDEO_EXTENSIONS.has(ext) || AUDIO_EXTENSIONS.has(ext))
  )
    return null;
  const url = URL.parse(toDesktopAssetHref(mediaSrcOfAssetPath(path)), origin);
  if (!url || url.origin !== origin) return null;
  const hash = src.indexOf('#');
  if (hash !== -1) url.hash = src.slice(hash);
  return url.href.replaceAll('&', '&amp;');
}

export function previewBrainMedia(content: string, docName: string, origin: string | undefined) {
  const unchanged = { content, localMediaOrigin: undefined };
  if (!isPreviewMediaOrigin(origin) || !/<(?:video|audio|source|img)\s/i.test(content))
    return unchanged;
  const pending: DefaultTreeAdapterMap['node'][] = [
    parse(content, { sourceCodeLocationInfo: true }),
  ];
  const edits: { start: number; end: number; text: string }[] = [];
  for (const node of pending) {
    if ('childNodes' in node) {
      for (const child of node.childNodes) pending.push(child);
    }
    if (!('tagName' in node) || !MEDIA_TAGS.has(node.tagName)) continue;
    for (const { name, value } of node.attrs) {
      if (name !== 'src' && !(name === 'poster' && node.tagName === 'video')) continue;
      const location = node.sourceCodeLocation?.attrs?.[name];
      if (!location) continue;
      const href = localMediaHref(value, docName, origin);
      if (href)
        edits.push({
          start: location.startOffset,
          end: location.endOffset,
          text: `${name}="${href}"`,
        });
    }
  }
  if (!edits.length) return unchanged;
  let offset = 0;
  let html = '';
  for (const edit of edits.sort((a, b) => a.start - b.start)) {
    html += content.slice(offset, edit.start) + edit.text;
    offset = edit.end;
  }
  return { content: html + content.slice(offset), localMediaOrigin: origin };
}
