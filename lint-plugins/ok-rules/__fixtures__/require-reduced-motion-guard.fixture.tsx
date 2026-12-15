// FIXTURE — drives `require-reduced-motion-guard.uncached.test.ts` via shell-out
// to oxlint. Not part of the main lint: `__fixtures__/` is in
// `oxlint.config.ts#ignorePatterns`.

declare const cn: (...parts: unknown[]) => string;
declare const clsx: (...parts: unknown[]) => string;
declare const cva: (base: string, config?: Record<string, unknown>) => string;
declare const twMerge: (...parts: unknown[]) => string;
declare const smoothScrollBehavior: () => ScrollBehavior;
declare const reduceMotion: boolean;
declare const unread: boolean;
declare const el: HTMLElement;

// === Positive cases — must fire ===

// (1) Unconditional behavior: 'smooth' on scrollIntoView.
export function positiveScrollIntoView() {
  el.scrollIntoView({ block: 'center', behavior: 'smooth' });
}

// (2) Unconditional behavior: `smooth` template literal on scrollTo.
export function positiveScrollToTemplate() {
  el.scrollTo({ top: 0, behavior: `smooth` });
}

// (3) Bare animate-pulse in JSX className.
export function PositiveBarePulseJsx() {
  return <span className="size-2 animate-pulse" />;
}

// (4) Bare animate-pulse inside a lookup map (outside JSX).
export const POSITIVE_STATE_MAP = {
  working: 'bg-info animate-pulse',
};

// (5) Bare animate-pulse inside cn() with no motion-reduce override.
export function PositivePulseInCn() {
  return <span className={cn('size-2', unread && 'animate-pulse')} />;
}

// (6) Variant-prefixed animate-bounce without motion-safe:.
export function PositiveHoverBounce() {
  return <span className="hover:animate-bounce" />;
}

// (7) Bare animate-ping in a template literal.
export function positivePingTemplate(base: string) {
  return `${base} animate-ping`;
}

// (8) Inverted motion-reduce:animate-pulse enables animation under reduced motion.
export function PositiveMotionReducePulse() {
  return <span className="motion-reduce:animate-pulse" />;
}

// (9) Bare scroll-smooth utility without motion-safe or motion-reduce:scroll-auto.
export function PositiveScrollSmoothClass() {
  return <div className="overflow-y-auto scroll-smooth" />;
}

// (10) Inverted motion-reduce:scroll-smooth enables smooth scroll under reduced motion.
export function PositiveMotionReduceScrollSmooth() {
  return <div className="overflow-y-auto motion-reduce:scroll-smooth" />;
}

// === Negative cases — must NOT fire ===

// (1) Shared helper for scroll behavior.
export function negativeHelperScroll() {
  el.scrollIntoView({ block: 'center', behavior: smoothScrollBehavior() });
}

// (2) Explicit reduced-motion ternary.
export function negativeTernaryScroll() {
  el.scrollTo({ top: 0, behavior: reduceMotion ? 'auto' : 'smooth' });
}

// (3) motion-safe: variant prefix on animate-pulse.
export function NegativeMotionSafePulse() {
  return <span className="size-2 motion-safe:animate-pulse" />;
}

// (4) Stacked variant prefix containing motion-safe:.
export function NegativeStackedMotionSafe() {
  return <span className="dark:motion-safe:animate-pulse" />;
}

// (5) Same-string motion-reduce:animate-none override.
export function NegativeSameStringOverride() {
  return <span className="animate-pulse rounded-md motion-reduce:animate-none" />;
}

// (6) Sibling motion-reduce:animate-none override across cn, clsx, cva, twMerge, and arrays.
export function NegativeHelperSiblingOverrides() {
  const fromArray = [unread ? 'animate-pulse' : '', 'motion-reduce:animate-none'].join(' ');
  const fromCva = cva('animate-pulse motion-reduce:animate-none');
  return (
    <>
      <span className={cn(unread && 'animate-pulse', 'motion-reduce:animate-none')} />
      <span className={clsx('animate-pulse', 'motion-reduce:animate-none')} />
      <span className={twMerge('animate-pulse', 'motion-reduce:animate-none')} />
      <span className={fromArray} />
      <span className={fromCva} />
    </>
  );
}

// (7) Template literal with motion-reduce:animate-none.
export function negativeTemplateOverride(base: string) {
  return `${base} animate-pulse motion-reduce:animate-none`;
}

// (8) motion-safe:scroll-smooth and scroll-smooth with motion-reduce:scroll-auto.
export function NegativeScrollSmoothGuarded() {
  return (
    <>
      <div className="overflow-y-auto motion-safe:scroll-smooth" />
      <div className="overflow-y-auto scroll-smooth motion-reduce:scroll-auto" />
    </>
  );
}

// (9) Longer non-utility token and animate-spin (owned by ok/no-hand-rolled-spinner).
export function NegativeUnrelatedTokens() {
  return <div className="animate-pulser animate-spin" />;
}
