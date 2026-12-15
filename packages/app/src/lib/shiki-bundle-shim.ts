import {
  createBundledHighlighter,
  createSingletonShorthands,
  guessEmbeddedLanguages,
} from 'shiki/core';
import { createJavaScriptRegexEngine } from 'shiki/engine/javascript';
import { type BundledLanguage, bundledLanguages } from 'shiki/langs';

export * from 'shiki/core';
export { createJavaScriptRegexEngine } from 'shiki/engine/javascript';
export { bundledLanguages } from 'shiki/langs';

export const bundledThemes: Record<string, never> = {};

export const createHighlighter = createBundledHighlighter<BundledLanguage, string>({
  langs: bundledLanguages,
  themes: bundledThemes,
  engine: () => createJavaScriptRegexEngine(),
});

export const {
  codeToHtml,
  codeToHast,
  codeToTokens,
  codeToTokensBase,
  codeToTokensWithThemes,
  getSingletonHighlighter,
  getLastGrammarState,
} = createSingletonShorthands(createHighlighter, { guessEmbeddedLanguages });

export function createOnigurumaEngine(): never {
  throw new Error(
    'The oniguruma engine is not bundled: @pierre/diffs runs on the JavaScript regex engine here.',
  );
}
