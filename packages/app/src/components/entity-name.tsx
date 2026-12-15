import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';

function displayedName(text: string, key?: string) {
  return (
    <bdi key={key} data-slot="entity-name" className="font-medium" translate="no">
      {text}
    </bdi>
  );
}

export function EntityName({ children }: { children: string }) {
  return displayedName(escapeNameForDisplay(children));
}

export function renderFilePath(path: string) {
  return (
    <code dir="ltr" translate="no" className="font-mono whitespace-break-spaces wrap-anywhere">
      {escapeNameForDisplay(path)}
    </code>
  );
}

export function renderEntityName(name: string) {
  return <EntityName>{name}</EntityName>;
}

export function renderEntityNameList(names: readonly string[], locale: string) {
  const parts = new Intl.ListFormat(locale, { style: 'long', type: 'conjunction' })
    .formatToParts(names.map(escapeNameForDisplay))
    .map((part, index) => ({ ...part, key: `${index}:${part.value}` }));
  return (
    <>
      {parts.map(({ type, value, key }) =>
        type === 'element' ? displayedName(value, key) : value,
      )}
    </>
  );
}
