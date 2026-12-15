import { useLingui } from '@lingui/react/macro';
import { useState } from 'react';
import { openCloudFolder } from './cloud-folder-state';
import { folderStatusLabel } from './folder-link';

export interface CloudFolderOpener {
  readonly error: string | null;
  readonly open: () => void;
  readonly clear: () => void;
}

export function useCloudFolderOpener(brainUrl: string, place: string): CloudFolderOpener {
  const { t } = useLingui();
  const [error, setError] = useState<string | null>(null);
  const [errorPlace, setErrorPlace] = useState(place);
  if (errorPlace !== place) {
    setErrorPlace(place);
    setError(null);
  }
  return {
    error,
    clear: () => setError(null),
    open: () => {
      setError(null);
      void openCloudFolder(brainUrl).then((result) => {
        if (result.ok) return;
        setError(
          result.reason === 'folder-missing'
            ? folderStatusLabel({ kind: 'not-found', cause: 'missing' })
            : t`Could not open the folder`,
        );
      });
    },
  };
}
