import type { ComponentProps } from 'react';
import type { LiveRegion } from './LiveAnnouncement';

declare function liveRegion(props: ComponentProps<typeof LiveRegion>): void;

liveRegion({ role: 'status' });
liveRegion({ 'aria-live': 'polite', className: 'text-sm' });

// @ts-expect-error -- a region with no live semantics would hide its first render for nothing.
liveRegion({ className: 'text-sm' });

// @ts-expect-error -- aria-live="off" is not a live region.
liveRegion({ 'aria-live': 'off' });

// @ts-expect-error -- role and aria-live together leave the politeness ambiguous.
liveRegion({ role: 'status', 'aria-live': 'assertive' });
