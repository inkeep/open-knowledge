export function insertAtSelection(
  input: HTMLInputElement,
  value: string,
  inserted: string,
): string {
  return (
    value.slice(0, input.selectionStart ?? value.length) +
    inserted +
    value.slice(input.selectionEnd ?? value.length)
  );
}
