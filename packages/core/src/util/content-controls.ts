export function controlCodePointHex(codePoint: number): string {
  return codePoint.toString(16).toUpperCase().padStart(4, '0');
}

export function isDisallowedContentControl(codePoint: number): boolean {
  return (
    codePoint >= 0 && codePoint <= 31 && codePoint !== 9 && codePoint !== 10 && codePoint !== 13
  );
}
