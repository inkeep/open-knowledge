export function triggerOrArrivalHeading(
  trigger: HTMLElement | null | undefined,
): HTMLElement | null {
  return trigger?.isConnected === true
    ? trigger
    : (document.querySelector<HTMLElement>('[data-settings-heading]') ??
        document.querySelector<HTMLElement>('[data-slot="arrival-heading"]'));
}
