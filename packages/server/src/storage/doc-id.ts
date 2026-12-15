declare const docIdBrand: unique symbol;
export type DocId = string & { readonly [docIdBrand]: 'DocId' };

export function parseDocId(raw: string): DocId {
  return raw as DocId;
}

export function docIdToString(id: DocId): string {
  return id;
}
