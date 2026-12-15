const MARKDOWN_SUFFIX = /\.mdx?$/i;

export interface ListedDocumentPath {
  readonly path: string;
  readonly documentType: string;
}

export interface ListedDocumentName {
  readonly docName: string;
  readonly docExt: string;
}

function splitMarkdownSuffix({ path, documentType }: ListedDocumentPath) {
  const suffix = documentType === 'markdown' ? MARKDOWN_SUFFIX.exec(path)?.[0] : undefined;
  return suffix === undefined
    ? { stem: path, suffix: '' }
    : { stem: path.slice(0, -suffix.length), suffix };
}

export function listedDocumentNamer(
  documents: Iterable<ListedDocumentPath>,
): (document: ListedDocumentPath) => ListedDocumentName {
  const pagesPerStem = new Map<string, number>();
  for (const document of documents) {
    const { stem, suffix } = splitMarkdownSuffix(document);
    if (suffix !== '') pagesPerStem.set(stem, (pagesPerStem.get(stem) ?? 0) + 1);
  }
  return (document) => {
    const { stem, suffix } = splitMarkdownSuffix(document);
    const sharesItsStem = suffix !== '' && (pagesPerStem.get(stem) ?? 0) > 1;
    return { docName: sharesItsStem ? `${stem}${suffix}` : stem, docExt: suffix };
  };
}
