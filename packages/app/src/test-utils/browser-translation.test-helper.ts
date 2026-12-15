const HTML_NAMESPACE = 'http://www.w3.org/1999/xhtml';

export function translateTextLikeChrome(root: Node): void {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (node) =>
      node.nodeValue?.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT,
  });
  const texts: Text[] = [];
  while (walker.nextNode()) if (walker.currentNode instanceof Text) texts.push(walker.currentNode);
  for (const text of texts) {
    const outer = document.createElementNS(HTML_NAMESPACE, 'font');
    const inner = document.createElementNS(HTML_NAMESPACE, 'font');
    inner.textContent = text.data;
    outer.append(inner);
    text.replaceWith(outer);
  }
}
