import * as Y from 'yjs';

export type NamedDocument = Y.Doc & { readonly name: string };

export class StageDocument extends Y.Doc {
  readonly name: string;

  constructor(name: string) {
    super();
    this.name = name;
  }
}
