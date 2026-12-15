import { type DocumentPath, newPagePath, storedDocumentPath } from './document-path.ts';

// @ts-expect-error -- a document name is not a document path until a constructor names it one
const _bareName: DocumentPath = 'guides/setup';
void _bareName;

const _stored: DocumentPath = storedDocumentPath('guides/setup.md');
void _stored;

const _created: DocumentPath = newPagePath('guides/setup');
void _created;

const _readsAsString: string = newPagePath('guides/setup');
void _readsAsString;
