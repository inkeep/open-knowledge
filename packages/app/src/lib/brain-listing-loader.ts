type BrainListingModule = typeof import('./brain-listing');

let loading: Promise<BrainListingModule> | undefined;

export function loadBrainListing(): Promise<BrainListingModule> {
  loading ??= import('./brain-listing').catch((error: unknown) => {
    loading = undefined;
    throw error;
  });
  return loading;
}
