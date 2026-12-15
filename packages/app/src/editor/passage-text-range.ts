export function passageTextRange(
  source: string,
  text: string,
): { readonly from: number; readonly to: number } | null {
  const whole = source.indexOf(text);
  if (whole >= 0) return { from: whole, to: whole + text.length };
  const pieces = text.split('\n').filter((piece) => piece.length > 0);
  if (pieces.length < 2) return null;
  let from = -1;
  let to = 0;
  for (const piece of pieces) {
    const at = source.indexOf(piece, to);
    if (at < 0) return null;
    if (from < 0) from = at;
    to = at + piece.length;
  }
  return { from, to };
}
