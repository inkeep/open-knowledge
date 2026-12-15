import type {
  DocumentAccessChange,
  DocumentAccessEntry,
  DocumentAccessGetInput,
  DocumentAccessList,
  DocumentAccessListInput,
  DocumentAccessServiceChangeInput,
  DocumentAccessServiceGeneralInput,
  DocumentAccessServiceRemoveInput,
  DocumentGeneralAccessChange,
} from '@inkeep/openknowledge-core/public-api';

export interface DocumentAccessService {
  authorizeChange?(input: DocumentAccessServiceChangeInput): Promise<void>;
  list(input: DocumentAccessListInput): Promise<DocumentAccessList>;
  get(input: DocumentAccessGetInput): Promise<DocumentAccessEntry>;
  change(
    input: Exclude<DocumentAccessServiceChangeInput, { kind: 'remove' | 'general' }>,
  ): Promise<DocumentAccessChange>;
  remove(input: DocumentAccessServiceRemoveInput): Promise<DocumentAccessChange>;
  setGeneralAccess(input: DocumentAccessServiceGeneralInput): Promise<DocumentGeneralAccessChange>;
}
