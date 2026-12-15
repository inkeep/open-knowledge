export function hasDistinctPersonDetail(name: string, detail: string | null | undefined): boolean {
  return !!detail && detail.trim().toLowerCase() !== name.trim().toLowerCase();
}
