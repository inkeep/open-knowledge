import { useReducer } from 'react';

export interface ConfirmationRequest<T> {
  readonly target: T;
  readonly trigger: HTMLElement | null;
  readonly open: boolean;
  readonly settled: boolean;
  readonly attempt: number;
}

export type ConfirmationRequestEvent<T> =
  | { readonly type: 'ask'; readonly target: T; readonly trigger: HTMLElement | null }
  | { readonly type: 'close' }
  | { readonly type: 'settle' };

export function nextConfirmationRequest<T>(
  current: ConfirmationRequest<T> | null,
  event: ConfirmationRequestEvent<T>,
): ConfirmationRequest<T> | null {
  switch (event.type) {
    case 'ask':
      return {
        target: event.target,
        trigger: event.trigger,
        open: true,
        settled: false,
        attempt: (current?.attempt ?? 0) + 1,
      };
    case 'close':
      return current === null || !current.open ? current : { ...current, open: false };
    case 'settle':
      return current === null || (!current.open && current.settled)
        ? current
        : { ...current, open: false, settled: true };
  }
}

export function confirmationReturnFocus<TFallback extends HTMLElement | null | true>(
  request: Pick<ConfirmationRequest<unknown>, 'trigger' | 'settled'>,
  fallback: TFallback,
): HTMLElement | TFallback {
  return !request.settled && request.trigger?.isConnected === true ? request.trigger : fallback;
}

export function useConfirmationRequest<T>() {
  const [request, dispatch] = useReducer(
    nextConfirmationRequest<T>,
    null as ConfirmationRequest<T> | null,
  );
  return {
    request,
    ask: (target: T, trigger: HTMLElement | null) => dispatch({ type: 'ask', target, trigger }),
    close: () => dispatch({ type: 'close' }),
    settle: () => dispatch({ type: 'settle' }),
  };
}
