import * as Y from 'yjs';

export function plainText(text: Y.XmlText): string {
  return (text.toDelta() as { insert?: unknown }[])
    .map((op) => (typeof op.insert === 'string' ? op.insert : ''))
    .join('');
}

export function findXmlTextContaining(
  node: Y.XmlFragment | Y.XmlElement,
  needle: string,
): Y.XmlText | null {
  for (const child of node.toArray()) {
    if (child instanceof Y.XmlText && plainText(child).includes(needle)) return child;
    if (child instanceof Y.XmlElement) {
      const found = findXmlTextContaining(child, needle);
      if (found) return found;
    }
  }
  return null;
}

export function xmlTextContaining(node: Y.XmlFragment | Y.XmlElement, needle: string): Y.XmlText {
  const found = findXmlTextContaining(node, needle);
  if (!found) throw new Error(`no fragment text node contains ${JSON.stringify(needle)}`);
  return found;
}

export function plainTextsContaining(node: Y.XmlFragment | Y.XmlElement, needle: string): string[] {
  return node.toArray().flatMap((child) => {
    if (child instanceof Y.XmlText) {
      const text = plainText(child);
      return text.includes(needle) ? [text] : [];
    }
    return child instanceof Y.XmlElement ? plainTextsContaining(child, needle) : [];
  });
}
