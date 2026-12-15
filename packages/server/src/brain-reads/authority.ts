import type { BrainReadAuthority } from './composite-store.ts';
import type { BrainReadStore } from './store.ts';

export type BrainReadAuthorityEndpoint = BrainReadAuthority & {
  authorize(): Promise<void>;
};

export function createBrainReadAuthority(
  store: Pick<BrainReadStore, 'metadata'>,
  options: { readonly authorize: () => Promise<void> },
): BrainReadAuthorityEndpoint {
  async function guarded<T>(answer: () => Promise<T>): Promise<T> {
    await options.authorize();
    const value = await answer();
    await options.authorize();
    return value;
  }
  return {
    authorize: () => options.authorize(),
    metadata: (documentIds) => guarded(() => store.metadata(documentIds)),
  };
}
