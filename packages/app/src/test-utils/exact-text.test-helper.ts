export function exactTextContent(expected: string) {
  return (_: string, element: Element | null) =>
    element !== null &&
    element.textContent === expected &&
    Array.from(element.children).every((child) => child.textContent !== expected);
}

export function textWithoutIcons(element: Element | null): string {
  const copy = element?.cloneNode(true) as Element | undefined;
  for (const title of copy?.querySelectorAll('svg title') ?? []) title.remove();
  return copy?.textContent ?? '';
}
