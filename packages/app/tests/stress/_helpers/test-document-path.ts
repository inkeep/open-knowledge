import { hasTextDocumentExtension } from '@inkeep/openknowledge-core/constants/upload';
import { isPagePath } from '../../../src/lib/listed-entry.ts';

export function testDocumentPath(name: string): string {
  return isPagePath(name) || hasTextDocumentExtension(name) ? name : `${name}.md`;
}
