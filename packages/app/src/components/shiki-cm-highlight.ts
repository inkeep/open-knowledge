import {
  type Extension,
  RangeSetBuilder,
  StateEffect,
  StateField,
  type Text,
} from '@codemirror/state';
import {
  Decoration,
  type DecorationSet,
  EditorView,
  ViewPlugin,
  type ViewUpdate,
} from '@codemirror/view';
import type { HighlighterCore, ThemedToken } from 'shiki/core';
import { OK_SYNTAX_THEME_NAME, okSyntaxTheme } from '@/lib/ok-syntax-theme';

const RETOKENIZE_DELAY_MS = 150;
const RETOKENIZE_MAX_WAIT_MS = 1_000;
const MAX_HIGHLIGHTED_CHARS = 100_000;
const MAX_TOKENIZED_LINE_LENGTH = 1_000;
const FONT_STYLE_ITALIC = 1;
const FONT_STYLE_BOLD = 2;
const FONT_STYLE_UNDERLINE = 4;

// precedent #project-scope-as-one-unit app-wide: one Shiki highlighter shared by every text viewer and editor in the window.
let highlighterPromise: Promise<HighlighterCore> | null = null;

async function highlighter(): Promise<HighlighterCore> {
  highlighterPromise ??= Promise.all([import('shiki/core'), import('shiki/engine/javascript')])
    .then(([{ createHighlighterCore }, { createJavaScriptRegexEngine }]) =>
      createHighlighterCore({
        themes: [okSyntaxTheme],
        langs: [],
        engine: createJavaScriptRegexEngine({ forgiving: true }),
      }),
    )
    .catch((error: unknown) => {
      highlighterPromise = null;
      throw error;
    });
  return highlighterPromise;
}

async function loadedLanguage(language: string): Promise<HighlighterCore | null> {
  const { bundledLanguages } = await import('shiki/langs');
  if (!Object.hasOwn(bundledLanguages, language)) return null;
  const core = await highlighter();
  if (!core.getLoadedLanguages().includes(language)) {
    await core.loadLanguage(bundledLanguages[language as keyof typeof bundledLanguages]);
  }
  return core;
}

function tokenStyle(token: ThemedToken): string | null {
  const parts: string[] = [];
  if (token.color) parts.push(`color:${token.color}`);
  const fontStyle = token.fontStyle !== undefined && token.fontStyle > 0 ? token.fontStyle : 0;
  if ((fontStyle & FONT_STYLE_ITALIC) !== 0) parts.push('font-style:italic');
  if ((fontStyle & FONT_STYLE_BOLD) !== 0) parts.push('font-weight:600');
  if ((fontStyle & FONT_STYLE_UNDERLINE) !== 0) parts.push('text-decoration:underline');
  return parts.length === 0 ? null : parts.join(';');
}

function decorationsFor(core: HighlighterCore, language: string, doc: Text): DecorationSet {
  if (doc.length > MAX_HIGHLIGHTED_CHARS) return Decoration.none;
  const { tokens } = core.codeToTokens(doc.toString(), {
    lang: language,
    theme: OK_SYNTAX_THEME_NAME,
    tokenizeMaxLineLength: MAX_TOKENIZED_LINE_LENGTH,
  });
  const builder = new RangeSetBuilder<Decoration>();
  for (const lineTokens of tokens) {
    for (const token of lineTokens) {
      const style = tokenStyle(token);
      if (style === null) continue;
      const from = token.offset;
      const to = Math.min(doc.length, from + token.content.length);
      if (to > from) builder.add(from, to, Decoration.mark({ attributes: { style } }));
    }
  }
  return builder.finish();
}

const setHighlight = StateEffect.define<DecorationSet>();

const highlightField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(decorations, transaction) {
    for (const effect of transaction.effects) if (effect.is(setHighlight)) return effect.value;
    return decorations.map(transaction.changes);
  },
  provide: (field) => EditorView.decorations.from(field),
});

function highlightPlugin(core: HighlighterCore, language: string) {
  return ViewPlugin.fromClass(
    class {
      private timer: ReturnType<typeof setTimeout> | null = null;
      private pendingSince: number | null = null;
      private readonly view: EditorView;

      constructor(view: EditorView) {
        this.view = view;
        this.timer = setTimeout(() => this.highlight(), 0);
      }

      update(update: ViewUpdate): void {
        if (update.docChanged) this.scheduleAfterEdit();
      }

      destroy(): void {
        if (this.timer !== null) clearTimeout(this.timer);
      }

      private scheduleAfterEdit(): void {
        const now = performance.now();
        this.pendingSince ??= now;
        const untilMaxWait = this.pendingSince + RETOKENIZE_MAX_WAIT_MS - now;
        if (this.timer !== null) clearTimeout(this.timer);
        this.timer = setTimeout(
          () => this.highlight(),
          Math.max(0, Math.min(RETOKENIZE_DELAY_MS, untilMaxWait)),
        );
      }

      private highlight(): void {
        this.timer = null;
        this.pendingSince = null;
        this.view.dispatch({
          effects: setHighlight.of(decorationsFor(core, language, this.view.state.doc)),
        });
      }
    },
  );
}

export async function loadShikiHighlight(language: string): Promise<Extension | null> {
  const core = await loadedLanguage(language);
  if (core === null) return null;
  return [highlightField, highlightPlugin(core, language)];
}
