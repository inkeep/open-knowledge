import * as Y from 'yjs';

export function seedFragmentParagraph(ydoc: Y.Doc, text: string): void {
  const fragment = ydoc.getXmlFragment('default');
  const paragraph = new Y.XmlElement('paragraph');
  paragraph.insert(0, [new Y.XmlText(text)]);
  fragment.insert(0, [paragraph]);
}

export function insertParagraphAt(fragment: Y.XmlFragment, index: number, text: string): void {
  const paragraph = new Y.XmlElement('paragraph');
  paragraph.insert(0, [new Y.XmlText(text)]);
  fragment.insert(index, [paragraph]);
}
