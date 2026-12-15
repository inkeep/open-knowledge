// FIXTURE — drives `no-bare-text-beside-conditional.uncached.test.mjs` via
// oxlint. Not part of the main lint: `__fixtures__/` is in
// `oxlint.config.ts#ignorePatterns`, and `__fixtures__/oxlint.fixtures.json`
// re-enables the rules for the test.
//
// Positive cases crash React once a browser has translated the page; each
// shape was reproduced in Chromium with `translateTextLikeChrome`. Negative
// cases are the nearest shapes that do not crash.

import { Plural, Trans } from '@lingui/react/macro';

declare const busy: boolean;
declare const open: boolean;
declare const count: number;
declare const label: string;
declare const t: (strings: TemplateStringsArray, ...values: unknown[]) => string;
declare const Button: (props: { children?: unknown }) => unknown;
declare const Spinner: (props: Record<string, unknown>) => unknown;
declare const Select: (props: { children?: unknown }) => unknown;
declare const ChevronDown: () => unknown;
declare const ChevronRight: () => unknown;

// === Positive cases: text after a conditional element (insertBefore) ===

// (1) `<Trans>` after a conditional spinner.
export function AfterTrans() {
  return (
    <Button>
      {busy ? <Spinner /> : null}
      <Trans>Save</Trans>
    </Button>
  );
}

// (2) Plain JSX text after `&&`.
export function AfterLiteralText() {
  return <p>{busy && <Spinner />}Save</p>;
}

// (3) A `t` template after an icon swap: the element type changes, so React inserts.
export function AfterIconSwap() {
  return (
    <button type="button">
      {open ? <ChevronDown /> : <ChevronRight />}
      {t`Thinking`}
    </button>
  );
}

// (4) A text-only conditional after a conditional element.
export function AfterTextConditional() {
  return (
    <Button>
      {busy ? <Spinner /> : null}
      {busy ? <Trans>Saving</Trans> : <Trans>Save</Trans>}
    </Button>
  );
}

// === Positive cases: a conditional that removes bare text (removeChild) ===

// (5) A `<Trans>` branch beside nothing, even as the only child.
export function BranchSoleTrans() {
  return <p>{busy ? null : <Trans>Failed</Trans>}</p>;
}

// (6) A `<Trans>` branch swapped with an element.
export function BranchTransToElement() {
  return <Button>{busy ? <Spinner /> : <Trans>Save</Trans>}</Button>;
}

// (7) A string branch with a sibling: React keeps a text node for it.
export function BranchStringWithSibling() {
  return (
    <p>
      <b>{label}</b>
      {busy ? ` · ${t`busy`}` : null}
    </p>
  );
}

// (8) A Lingui `<Plural>` behind `&&`.
export function BranchPlural() {
  return <span>{count > 0 && <Plural value={count} one="# file" other="# files" />}</span>;
}

// (9) Text inside a fragment branch: removing the fragment removes its text node.
export function BranchFragmentText() {
  return (
    <Button>
      {busy ? (
        <>
          <Spinner />
          <Trans>Saving</Trans>
        </>
      ) : (
        <span>
          <Trans>Save</Trans>
        </span>
      )}
    </Button>
  );
}

// === Positive case: a string swapped for a Lingui component (removeChild) ===

// (10) Even as the only child of its own span.
export function SwapStringForTrans() {
  return <span>{busy ? t`Saving` : <Trans>Save</Trans>}</span>;
}

// (11) Same-tag wrappers are reused, so the swap happens inside the span.
export function SwapInsideReusedWrapper() {
  return (
    <p>
      {busy ? (
        <span>{t`Saving`}</span>
      ) : (
        <span>
          <Trans>Save</Trans>
        </span>
      )}
    </p>
  );
}

// (12) Fragments have no DOM node, so a fragment for a fragment still inserts against the text.
export function AfterFragmentSwap() {
  return (
    <button type="button">
      {open ? (
        <>
          <Spinner />
          <ChevronDown />
        </>
      ) : (
        <>
          <ChevronDown />
        </>
      )}
      <Trans>Save</Trans>
    </button>
  );
}

// === Negative cases: must NOT fire ===

// An element swapped for one of the same type and key is updated in place, never inserted.
export function SameTypeSwap() {
  return (
    <button type="button">
      {open ? <Spinner /> : <Spinner data-closed />}
      {t`Thinking`}
    </button>
  );
}

// Keyed wrappers are replaced whole, so React never touches the text inside them.
export function KeyedWrappers() {
  return (
    <p>
      {busy ? (
        <span key="saving">{t`Saving`}</span>
      ) : (
        <span key="save">
          <Trans>Save</Trans>
        </span>
      )}
    </p>
  );
}

// Every Lingui JSX macro compiles to the same runtime `Trans`, so React updates it in place.
export function TransForPlural() {
  return (
    <p>
      <b>{label}</b>
      {busy ? <Trans>Saving</Trans> : <Plural value={count} one="# file" other="# files" />}
    </p>
  );
}

// The fix shape for a fragment branch.
export function WrappedFragmentText() {
  return (
    <Button>
      {busy ? (
        <>
          <Spinner />
          <span>
            <Trans>Saving</Trans>
          </span>
        </>
      ) : null}
    </Button>
  );
}

// The fix shape: the label sits in its own element.
export function WrappedLabel() {
  return (
    <Button>
      {busy ? <Spinner /> : null}
      <span>
        <Trans>Save</Trans>
      </span>
    </Button>
  );
}

// The fix shape for a branch.
export function WrappedBranch() {
  return <p>{busy ? null : <span><Trans>Failed</Trans></span>}</p>;
}

// Text before the conditional: React appends after it, never against it.
export function TextBeforeConditional() {
  return (
    <Button>
      <Trans>Save</Trans>
      {busy ? <Spinner /> : null}
    </Button>
  );
}

// A sole string branch: React writes the host's textContent, with no text node to lose.
export function SoleStringBranch() {
  return <p>{busy ? null : t`Failed`}</p>;
}

// Text swapped for text: React updates the node it already holds.
export function TextToText() {
  return (
    <p>
      <b>{label}</b>
      {busy ? t`Saving` : t`Save`}
    </p>
  );
}

// A static element between the conditional and the text is React's reference node.
export function StaticElementBetween() {
  return (
    <Button>
      {busy ? <Spinner /> : null}
      <Spinner data-static />
      <Trans>Save</Trans>
    </Button>
  );
}

// Boundary: a `Select` that is not Lingui's is an element, not text.
export function NotLinguiSelect() {
  return (
    <div>
      {busy ? <Spinner /> : null}
      <Select>{label}</Select>
    </div>
  );
}
