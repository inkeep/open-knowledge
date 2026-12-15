export function isRenderedElement(element: HTMLElement): boolean {
  if (typeof element.checkVisibility !== 'function') {
    return element.getClientRects().length > 0 && element.closest('details:not([open])') === null;
  }
  return element.checkVisibility({
    contentVisibilityAuto: true,
    visibilityProperty: true,
    opacityProperty: true,
  });
}
