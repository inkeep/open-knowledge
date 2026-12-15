import { documentSourceBytes } from '@inkeep/openknowledge-core';
import * as Y from 'yjs';

export interface ResidentShape {
  readonly elements: number;
  readonly otherItems: number;
  readonly sourceBytes: number;
}

export type ResidentHeapEstimate = ResidentShape & { readonly heapBytes: number };

const RESIDENT_HEAP_COEFFICIENTS = {
  baseBytes: 527_107,
  bytesPerElement: 399.8,
  bytesPerOtherItem: 130.0,
  bytesPerSourceByte: 7.58,
} as const satisfies Record<string, number>;

export function residentShape(document: Y.Doc): ResidentShape {
  let items = 0;
  let elements = 0;
  for (const structs of document.store.clients.values()) {
    for (const struct of structs) {
      if (!(struct instanceof Y.Item)) continue;
      items += 1;
      if (struct.content instanceof Y.ContentType) elements += 1;
    }
  }
  return {
    elements,
    otherItems: items - elements,
    sourceBytes: documentSourceBytes(document.getText('source').toString()),
  };
}

export function estimatedResidentHeapBytes(shape: ResidentShape): number {
  const { baseBytes, bytesPerElement, bytesPerOtherItem, bytesPerSourceByte } =
    RESIDENT_HEAP_COEFFICIENTS;
  return Math.round(
    baseBytes +
      bytesPerElement * shape.elements +
      bytesPerOtherItem * shape.otherItems +
      bytesPerSourceByte * shape.sourceBytes,
  );
}

export const UNLOADED_RESIDENT_HEAP_BYTES = estimatedResidentHeapBytes({
  elements: 0,
  otherItems: 0,
  sourceBytes: 0,
});

export const LOADING_STORED_BYTE_RATE = 2;

export function loadingHeapBytes(storedBytes: number): number {
  return UNLOADED_RESIDENT_HEAP_BYTES + LOADING_STORED_BYTE_RATE * storedBytes;
}

export function grownResidentHeapBytes(current: ResidentShape, sourceBytes: number): number {
  return estimatedResidentHeapBytes({ ...current, sourceBytes });
}

interface MeteredPage {
  estimate: ResidentHeapEstimate | undefined;
}

export function createResidentHeapMeter(): (document: Y.Doc) => ResidentHeapEstimate {
  const pages = new WeakMap<Y.Doc, MeteredPage>();
  const pageOf = (document: Y.Doc): MeteredPage => {
    const known = pages.get(document);
    if (known !== undefined) return known;
    const page: MeteredPage = { estimate: undefined };
    document.on('update', () => {
      page.estimate = undefined;
    });
    pages.set(document, page);
    return page;
  };
  return (document) => {
    const page = pageOf(document);
    if (page.estimate !== undefined) return page.estimate;
    const shape = residentShape(document);
    page.estimate = { ...shape, heapBytes: estimatedResidentHeapBytes(shape) };
    return page.estimate;
  };
}
