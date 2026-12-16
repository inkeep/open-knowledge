import type { ImportProgress } from '@inkeep/openknowledge-core/shell-bridge';
import type { ReactNode } from 'react';

export type FirstImportProgress = Readonly<ImportProgress>;

export interface FirstImportInputs {
  readonly brainName: string;
  readonly progress: FirstImportProgress | null;
  readonly cancel?: () => void;
}

export type FindFolderAnswer = 'opening' | 'refused' | 'dismissed';

export interface FolderMissingInputs {
  readonly brainName: string;
  readonly folder: string;
  readonly deleteAction?: ReactNode;
  readonly findFolder?: () => Promise<FindFolderAnswer>;
  readonly tryAgain: () => void;
  readonly retryPending?: boolean;
  readonly goHome: () => void;
}
