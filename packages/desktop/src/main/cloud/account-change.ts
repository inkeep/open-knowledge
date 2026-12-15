export function originOf(url: string): string | null {
  return URL.parse(url)?.origin ?? null;
}
