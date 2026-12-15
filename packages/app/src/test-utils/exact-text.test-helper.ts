export function exactTextContent(expected: string) {
  return (_: string, element: Element | null) =>
    element !== null &&
    element.textContent === expected &&
    Array.from(element.children).every((child) => child.textContent !== expected);
}
