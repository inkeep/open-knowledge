import { useReducer, useRef } from 'react';
import { NOT_SIGNING_OUT, signOutBusy, transitionSignOut } from './sign-out-state';
import { signOutBrowser } from './web-launcher-data';

export type SignOutOutcome = 'busy' | 'refused' | 'leaving';

export function useSignOut(continueTo: (href: string) => void | Promise<void>) {
  const [state, dispatch] = useReducer(transitionSignOut, NOT_SIGNING_OUT);
  const attemptInFlight = useRef(false);
  const signOut = async (): Promise<SignOutOutcome> => {
    if (attemptInFlight.current) return 'busy';
    attemptInFlight.current = true;
    dispatch({ kind: 'requested' });
    const href = await signOutBrowser();
    if (href === null) {
      attemptInFlight.current = false;
      dispatch({ kind: 'refused' });
      return 'refused';
    }
    dispatch({ kind: 'answered' });
    await continueTo(href);
    return 'leaving';
  };
  return { busy: signOutBusy(state), failed: state.kind === 'failed', signOut };
}
