export const COARSE_POINTER_QUERY = '(pointer: coarse)';

export function coarsePointer(): boolean {
  return (
    typeof window !== 'undefined' && window.matchMedia?.(COARSE_POINTER_QUERY).matches === true
  );
}
