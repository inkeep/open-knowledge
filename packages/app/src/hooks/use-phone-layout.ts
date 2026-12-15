import { useCoarsePointer } from '@/hooks/use-coarse-pointer';
import { useNarrowViewport } from '@/hooks/use-narrow-viewport';

export function usePhoneLayout(): boolean {
  const narrow = useNarrowViewport();
  const coarse = useCoarsePointer();
  return narrow && coarse;
}
