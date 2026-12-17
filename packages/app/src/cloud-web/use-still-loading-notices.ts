import { type KeyboardEvent, useState } from 'react';
import { isImeCompositionKey } from '@/lib/ime-composition';

export function useStillLoadingNotices(loading: boolean) {
  const [notices, setNotices] = useState(0);
  if (!loading && notices !== 0) setNotices(0);
  return {
    notices,
    onKeyDown: (event: KeyboardEvent) => {
      if (!loading || event.key !== 'Enter' || isImeCompositionKey(event)) return;
      setNotices((count) => count + 1);
    },
  };
}
