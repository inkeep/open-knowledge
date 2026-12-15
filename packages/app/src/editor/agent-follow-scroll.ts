import type { LandingPlacement, TargetMetrics } from './landing-controller';

interface VerticalExtent {
  top: number;
  bottom: number;
}

interface ScrollOrigin {
  top: number;
  scrollTop: number;
}

export function changedRangeIsOnScreen(range: VerticalExtent, region: VerticalExtent): boolean {
  if (!Number.isFinite(range.top) || !Number.isFinite(range.bottom)) return true;
  return range.bottom > region.top && range.top < region.bottom;
}

export function followPlacement(range: VerticalExtent, region: VerticalExtent): LandingPlacement {
  return range.bottom - range.top > region.bottom - region.top ? 'top' : 'center';
}

export function scrollTargetOf(range: VerticalExtent, container: ScrollOrigin): TargetMetrics {
  return {
    top: range.top - container.top + container.scrollTop,
    height: range.bottom - range.top,
  };
}
