import { type BrainOperationError, operationProblem } from './brain-operation-error.ts';

export const STORED_FILE_DOCUMENT_NAME_REASON =
  'would give a stored file a document name, which is reserved for editable documents. Choose a name that is not a page, a recognized text extension or an approved bare document name.';

export function storedFileDocumentNameRefusal(path: string): BrainOperationError {
  return operationProblem(
    400,
    'invalid-request',
    `${path} ${STORED_FILE_DOCUMENT_NAME_REASON} Nothing was renamed.`,
  );
}
