const OPEN_OVERLAY_LAYER_SELECTOR =
  '[data-state="open"][role="dialog"], ' +
  '[data-state="open"][role="alertdialog"], ' +
  '[data-state="open"][role="menu"], ' +
  '[data-state="open"][role="listbox"], ' +
  '[data-radix-popper-content-wrapper] [data-state="open"], ' +
  '[data-open]:is([role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [role="grid"]), ' +
  '[data-open][role="presentation"]:has(> [role="listbox"], > [role="grid"])';

function isShown(layer: Element): boolean {
  return typeof layer.checkVisibility !== 'function' || layer.checkVisibility();
}

function ownsKeyboard(layer: Element): boolean {
  return layer.closest('[data-ok-declines-keyboard]') === null && isShown(layer);
}

export function isOverlayLayerOpen(): boolean {
  if (typeof document === 'undefined') return false;
  for (const layer of document.querySelectorAll(OPEN_OVERLAY_LAYER_SELECTOR)) {
    if (ownsKeyboard(layer)) return true;
  }
  return false;
}
