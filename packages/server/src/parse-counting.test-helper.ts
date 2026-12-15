import { MarkdownManager, sharedExtensions } from '@inkeep/openknowledge-core';

export interface EngineWork {
  readonly parsedLength: number;
  readonly serializedLength: number;
}

export interface CountingManager {
  readonly manager: MarkdownManager;
  readonly parses: () => number;
  readonly serializes: () => number;
  readonly work: () => EngineWork;
}

export function createCountingManager(
  options: { readonly deriveStructuralFreshness?: boolean } = {},
): CountingManager {
  const manager = new MarkdownManager({ extensions: sharedExtensions, ...options });
  let calls = 0;
  let serializeCalls = 0;
  let parsedLength = 0;
  let serializedLength = 0;
  const originalParse = manager.parse.bind(manager);
  manager.parse = (markdown, opts) => {
    parsedLength += markdown.length;
    return originalParse(markdown, opts);
  };
  const originalParseToMdast = manager.parseToMdast.bind(manager);
  manager.parseToMdast = (markdown) => {
    parsedLength += markdown.length;
    return originalParseToMdast(markdown);
  };
  const original = manager.parseToEditorMdast.bind(manager);
  manager.parseToEditorMdast = (markdown: string) => {
    calls += 1;
    parsedLength += markdown.length;
    return original(markdown);
  };
  const originalContextLayers = manager.parserContextLayers.bind(manager);
  manager.parserContextLayers = (markdown) => {
    parsedLength += markdown.length;
    return originalContextLayers(markdown);
  };
  const originalSerialize = manager.serialize.bind(manager);
  manager.serialize = (json, opts) => {
    serializeCalls += 1;
    const body = originalSerialize(json, opts);
    serializedLength += body.length;
    return body;
  };
  return {
    manager,
    parses: () => calls,
    serializes: () => serializeCalls,
    work: () => ({ parsedLength, serializedLength }),
  };
}
