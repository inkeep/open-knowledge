# Design rules for the app

These rules keep the UI in `packages/app` on one design system. Lint enforces part of them with [`@shadcn/lint`](https://github.com/shadcn-ui/lint). The rules and their scope live in [`oxlint.config.ts`](../../oxlint.config.ts), and every lint message names this file.

## Colors

Use a theme token for every color. A theme token follows the user's color theme and the light or dark mode.

- Surfaces and text: `bg-background`, `text-foreground`, `text-muted-foreground`, `border-border` and the other tokens in [`src/globals.css`](src/globals.css).
- Hover on a flat card or a card-like button: `bg-card-hover`. It is a little darker than `card` in light and dark mode, so it shows in every theme. In dark mode it moves away from the light text, so the text keeps its contrast. An elevated card, such as the project cards on Cloud Home, keeps its fill and shows `shadow-card-hover` on hover instead.
- Status: `success`, `warning`, `destructive` and `info`.
- Data categories: `chart-1` to `chart-5`.
- Items such as comment agent mentions and graph clusters: `identity-1` to `identity-4`. Avatars: `avatar-1` to `avatar-6`.
- Skill preview gradients combine the chart and identity palette with `decorative-accent` for purple stops. `chart-4` remains a chart category alias of the same purple palette color.
- Workspace plan badges: `workspace-personal` and `workspace-team`, each with its matching `-foreground` token.
- Text or icons on a surface with a fixed color: the `gray-50` to `gray-950` scale. This scale is the same in every theme and mode, so do not use it on a surface that follows the theme.

Do not use the raw Tailwind palette (`text-slate-700`, `bg-pink-500`) or a literal color in an SVG attribute (`fill="#4285f4"`). For an icon, use `fill="currentColor"` with a text color class.

Gates: `shadcn/no-raw-colors` in all of `src/`, and `ok/no-fixed-palette-color`, which also reads color classes in maps and helpers.

To test a screen, change the color theme and the mode in the settings. Every color on the screen must follow, except the fixed `gray-*` text and icons above. To see the Base UI components in `src/components/ui/` and the settings kit in `src/settings/kit/` in light, dark and each built-in color theme, run `pnpm storybook` in this package and pick a theme from its toolbar.

## Classes that Tailwind cannot generate

A class that makes no CSS is a typo or a stale name. Gate: `shadcn/no-unknown-classes` in all of `src/`.

A plain class name that only CSS selectors or tests read is a hook class. Give a new hook class the `ok-` prefix. The older hook names, such as `mermaid-*`, `math-*` and `tiptap`, are listed in `CSS_HOOK_CLASSES` in `oxlint.config.ts`.

## Reduced motion

Respect `prefers-reduced-motion: reduce` across CSS utilities, programmatic scrolling, and JS-driven motion:

- **Tailwind animation and smooth-scroll utilities:** prefix continuous motion utilities with `motion-safe:` (such as `motion-safe:animate-pulse`, `motion-safe:scroll-smooth`) or pair them with `motion-reduce:animate-none` / `motion-reduce:scroll-auto`. For loading spinners, use `<Spinner />` from `src/components/ui/spinner.tsx` instead of `animate-spin`.
- **Programmatic scrolling:** pass `behavior: smoothScrollBehavior()` from [`src/hooks/use-reduced-motion.ts`](src/hooks/use-reduced-motion.ts) instead of literal `behavior: 'smooth'`, so scrolling jumps immediately when reduced motion is enabled.
- **JS, canvas, timer, and stylesheet motion:** gate `requestAnimationFrame` loops, `Element.animate()`, rotating placeholder/hint timers, and canvas or graph camera/birth transitions (such as `GraphView`) with `useReducedMotion()` or `prefersReducedMotion()`, and wrap CSS `@keyframes` or non-essential transitions in `@media (prefers-reduced-motion: no-preference)` or `@media (prefers-reduced-motion: reduce)` overrides. Verify non-trivial motion with real Chromium browser tests using CDP `Emulation.setEmulatedMedia`.

Gates: `ok/require-reduced-motion-guard` in all of `src/` (catches unconditional `behavior: 'smooth'`, unguarded `animate-pulse`/`animate-bounce`/`animate-ping`, and unguarded `scroll-smooth`) and `ok/no-hand-rolled-spinner` (catches `animate-spin`). JS/canvas/timer and stylesheet motion cannot be decided statically and are enforced by review and tests. Full reach: [`lint-plugins/ok-rules/README.md`](../../lint-plugins/ok-rules/README.md#require-reduced-motion-guard).

## Buttons beside a primary

A text button in the same row as a primary button takes the primary's monospace capitals: `outline-mono` or `ghost-mono`, or `destructive` for a Delete, Remove or Revoke action. An icon-only button keeps `ghost`, and a row with no primary keeps regular type. A row whose buttons can gain a primary, such as a confirm step, uses the monospace variants all the time, so the buttons do not change width when the primary appears.

Two kinds of row need no monospace variant. A dialog footer sets every button inside it in monospace capitals itself. A primary that sets regular type on purpose, with `normal-case font-sans` as the agent permission prompts do, keeps the buttons beside it in regular type.

Gate: `ok/primary-sibling-variant` in all of `src/`. It cannot see a row built from props or a variant chosen at runtime, so those follow the rule by hand. Its full reach: [`lint-plugins/ok-rules/README.md`](../../lint-plugins/ok-rules/README.md#primary-sibling-variant).

## Links in settings pages and dialogs

Use [`TextLink`](src/components/ui/text-link.tsx) for anchors (`<a>` or TanStack Router `<Link>` via `render`) and `TextLinkButton` for inline link-styled actions in settings pages and dialogs. Do not use `<Button variant="link">` or ad-hoc `underline` classes in settings or dialogs.

- **Appearance:** neutral text (inheriting surrounding `text-foreground` or `text-muted-foreground`), always underlined at rest (`underline underline-offset-4 decoration-muted-foreground/60`), brightening to `text-foreground` and `decoration-foreground` on hover. Inline flow with zero button padding so links wrap cleanly inside sentences.
- **Popover triggers:** a `TextLinkButton` that opens a popover of explanation (such as `What's recorded` or `What changes?`) passes `underline="dotted"`, which draws a dotted underline at full `decoration-muted-foreground` so it keeps 3:1 contrast. Use the solid default for everything that navigates or acts. A trigger that stands on its own rather than inside a sentence adds `pointer-coarse:min-h-10`, a 40px minimum height that holds whatever line height the trigger inherits. A text size utility such as `text-1sm` overrides a separate `leading-*` class, so padding plus line height is not a reliable way to reach it.
- **Focus and disabled:** `focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-hidden` (keeps keyboard focus visible under Windows High Contrast). Inside an `overflow-hidden` / `truncate` wrapper, pass `focusRing="inset"` so neither the ring nor the forced-colors outline clips. Disabled inline actions render dimmed at `opacity-50`.
- **Action-slot buttons are not text links:** links placed in a `SettingsActionRow` right-hand action slot (such as `Release notes`, `Install`, `Manage billing`, `Manage`, `View`) remain buttons following [Buttons beside a primary](#buttons-beside-a-primary).
- **New-tab and external behavior:**
  - External `https://` destinations pass `external`: `TextLink` sets `target="_blank" rel="noopener noreferrer"`, routes clicks and middle-clicks through `dispatchExternalLinkClick` for desktop Electron, renders an inline `ArrowUpRight` icon (`aria-hidden`), and attaches a hidden `aria-describedby` screen-reader hint (`Opens in a new tab` in browser, `Opens in your browser` on desktop).
  - In-app routes and `mailto:` links omit `external` and `newTab`, staying in the current tab with no arrow icon. If an in-app link deliberately opens a new tab (for example, opening a shared document from settings), pass `newTab` so it carries the same arrow and screen-reader hint without calling `openExternal`.

Followed by hand; review enforces it. Legacy settings modal chrome (such as the footer version control in `SettingsDialogShell.tsx`) stays out of scope.

## New cloud web UI

These folders hold the new cloud web UI, so they follow stricter rules:

- `src/cloud-web/`
- `src/routes/`
- `src/settings/`

In these folders:

- Use scale values and tokens, not arbitrary values. Write `text-2xs` (11px) or `text-1sm` (13px), not `text-[11px]`. Write `p-3`, not `p-[13px]`. Gate: `shadcn/no-arbitrary-values`.
- Layout values (`w-[320px]`, `grid-cols-[...]`), arbitrary variants (`has-[...]`, `data-[...]`) and `transition-[...]` property lists are allowed.
- Style with classes, not the `style` prop. For a value known only at runtime, set a CSS custom property in the `style` prop and read it in a class: `className="w-(--panel-width)"` with `style={{ '--panel-width': panelWidth } as CSSProperties}`. The `CSSProperties` cast is required, because React's style type has no index for custom properties. Every other property goes in classes. Gate: `shadcn/no-inline-styles`.
- Change how a shared component looks through its variants, not through `className`. Layout classes, such as margin, width and position, are allowed. Gate: `shadcn/no-restyle`. Some components also take spacing, shape or elevation from the caller, such as padding on `PopoverContent` around a command list. The full list is `COMPONENT_CONTRACTS` in `oxlint.config.ts`. If no variant fits, ask for one in review, or mark an exception as described below.
- Give a shared component class strings that lint can read, not a variable or a computed value. To vary a width, put the width on a plain wrapper element. Gate: `shadcn/require-static-classes`.

When you add a top-level folder for the cloud web UI, add it to `CLOUD_WEB_UI_FOLDERS` in `lint-plugins/ok-rules/scope.mjs` in the same change. The shadcn rules above, through `CLOUD_WEB_UI_FILES` in `oxlint.config.ts`, and the settings rules such as `ok/microcopy-length` both take their folders from that list, except `ok/primary-sibling-variant`, which covers all of `src/` (see [Buttons beside a primary](#buttons-beside-a-primary)). Code that the cloud web UI will replace, such as the settings modal, stays out of this scope.

## Approved exceptions

- Icons in `src/components/icons/` are `.svg` files, imported as React components: `import GoogleIcon from '@/components/icons/google.svg?react'`. Only a vendor brand color or an SVG mask fill may stay literal in an icon file. Every other icon uses `fill="currentColor"`, as the Colors section says. oxlint does not read `.svg` files, so these colors need no directive, and review is the only check on them. Write `id`s as plain names: the svgr template in `vite.svgr.ts` gives each rendered copy its own prefix. The file's `<title>` is the icon's accessible name, and a `title` prop replaces it.
- Test files follow the same rules. A class that a test double needs only as a hook takes the `ok-` prefix.
- `src/cloud-web/ShellAvatar.tsx` builds the workspace and person avatars from the Avatar parts, so it styles those parts like a file in `src/components/ui/`. `shadcn/no-restyle` and `shadcn/require-static-classes` are off in it. The list is `CLOUD_DESIGN_SYSTEM_FILES` in `oxlint.config.ts`.

For any other exception, put a directive with a reason on the line just before the line that the lint error names. Inside a tag or a `cn()` call, use a line comment:

```tsx
<path
  d="M0 0"
  // oxlint-disable-next-line shadcn/no-raw-colors -- Partner brand color in the integrations list.
  fill="#4285f4"
/>
```

Between JSX children, use a JSX comment. It covers only the next line, so use it only when the whole tag fits on that line:

```tsx
{/* oxlint-disable-next-line shadcn/no-raw-colors -- Partner brand color in the integrations list. */}
<path d="M0 0" fill="#4285f4" />
```

A raw palette class with a color hue from `red` to `rose`, such as `bg-pink-500`, also fails `ok/no-fixed-palette-color`. For that class, name both rules in one directive: `oxlint-disable-next-line shadcn/no-raw-colors, ok/no-fixed-palette-color -- <reason>`. A neutral class, such as `text-slate-700`, fails only `shadcn/no-raw-colors`.

The reason is required, and review checks it. To list every exception directive, run this command from `public/openknowledge`. It does not list the literal colors in `.svg` icons, which have no directive:

```bash
rg "oxlint-disable.*(shadcn/|ok/no-fixed-palette-color)" packages/app/src
```
