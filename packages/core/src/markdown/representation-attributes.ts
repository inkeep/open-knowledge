const LIST_TYPES = new Set(['list', 'bulletList', 'orderedList', 'taskList']);
const LIST_MARKER_ATTRIBUTES = new Set(['bulletMarker', 'listMarkerDelimiter']);
const RAW_SOURCE_TYPES = new Set(['jsxComponent', 'jsxInline']);

export function isRepresentationAttribute(type: string | undefined, name: string): boolean {
  if (type !== undefined && RAW_SOURCE_TYPES.has(type)) return false;
  if (name.startsWith('source')) return true;
  return type !== undefined && LIST_TYPES.has(type) && LIST_MARKER_ATTRIBUTES.has(name);
}
