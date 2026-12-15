import type { PublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { useRef } from 'react';
import { type SavedPersonName, savePersonName } from './setup-workspace';

export function useSavePersonName(
  api: PublicApiClient,
  initialName: string | null,
): (name: string) => Promise<SavedPersonName> {
  const accountName = useRef(initialName);
  return async (name) => {
    if (name === accountName.current) return 'saved';
    const saved = await savePersonName(api, name);
    if (saved !== 'signed-out') accountName.current = saved === 'saved' ? name : null;
    return saved;
  };
}
