export function paintsOnTop(element: HTMLElement): boolean {
  element.style.pointerEvents = 'auto';
  const box = element.getBoundingClientRect();
  const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
  return hit !== null && element.contains(hit);
}
