import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  assertNeverResidentBinding,
  type DocLifetime,
  type ResidentBinding,
  type ResidentLifetimes,
  StaleResidentEditError,
} from '@inkeep/openknowledge-server/storage-runtime';
import type * as Y from 'yjs';
import type { DocLineageResolver } from './capture.ts';

interface BoundLifetime {
  readonly name: DocumentPath;
  readonly lifetime: DocLifetime;
}

export interface ResidentLifetimeLedger extends ResidentLifetimes {
  bind(document: Y.Doc, name: DocumentPath, lifetime: DocLifetime): void;
  markFirstEdit(document: Y.Doc): void;
  admitsFirstEdit(document: Y.Doc): boolean;
  endFirstEdit(document: Y.Doc): void;
  writable(document: Y.Doc, name: DocumentPath): DocLifetime | undefined;
  boundName(document: Y.Doc): DocumentPath | undefined;
}

export function createResidentLifetimeLedger(registry: DocLineageResolver): ResidentLifetimeLedger {
  const bound = new WeakMap<Y.Doc, BoundLifetime>();
  const firstEdits = new WeakSet<Y.Doc>();
  const retired = new WeakSet<Y.Doc>();

  const binding = (document: Y.Doc, name: DocumentPath): ResidentBinding => {
    const record = bound.get(document);
    if (record === undefined)
      return firstEdits.has(document) && !retired.has(document)
        ? { kind: 'first-edit' }
        : { kind: 'invalid' };
    const current = registry.lookupForLoad(name);
    return !retired.has(document) &&
      record.name === name &&
      current?.id === record.lifetime.docId &&
      current.epoch === record.lifetime.epoch
      ? { kind: 'current', lifetime: record.lifetime }
      : { kind: 'ended', lifetime: record.lifetime };
  };

  return {
    binding,
    isRetired: (document) => retired.has(document),
    retire(document) {
      retired.add(document);
    },
    bind(document, name, lifetime) {
      bound.set(document, { name, lifetime });
      firstEdits.delete(document);
    },
    markFirstEdit(document) {
      firstEdits.add(document);
    },
    admitsFirstEdit: (document) =>
      firstEdits.has(document) && !retired.has(document) && !bound.has(document),
    endFirstEdit(document) {
      firstEdits.delete(document);
    },
    writable(document, name) {
      const resolved = binding(document, name);
      switch (resolved.kind) {
        case 'current':
          return resolved.lifetime;
        case 'first-edit':
          return undefined;
        case 'ended':
        case 'invalid':
          throw new StaleResidentEditError(name);
        default:
          return assertNeverResidentBinding(resolved);
      }
    },
    boundName: (document) => bound.get(document)?.name,
  };
}
