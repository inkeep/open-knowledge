import type { Extension as FromMarkdownExtension } from 'mdast-util-from-markdown';
import type { Extension, Tokenizer } from 'micromark-util-types';
import type { Processor } from 'unified';
import { isUserMentionId } from './user-mention-id.ts';

declare module 'micromark-util-types' {
  interface TokenTypeMap {
    userMention: 'userMention';
  }
}

const guardedOpeningAngle = 0xe000;
const escapedPunctuationMarker = 0xe102;

const tokenize: Tokenizer = function (effects, ok, nok) {
  const previous = this.previous;
  let value = '';
  return start;
  function start(code: number | null) {
    if ((code !== 60 && code !== guardedOpeningAngle) || previous === escapedPunctuationMarker)
      return nok(code);
    effects.enter('userMention');
    effects.consume(code);
    value = '<';
    return inside;
  }
  function inside(code: number | null): ReturnType<Tokenizer> | undefined {
    if (code === null || code < 0 || value.length > 18) return nok(code);
    value += String.fromCharCode(code);
    if (code === 62) {
      if (!value.startsWith('<@') || !isUserMentionId(value.slice(2, -1))) return nok(code);
      effects.consume(code);
      effects.exit('userMention');
      return ok;
    }
    if (!/[a-z0-9@_]/.test(String.fromCharCode(code))) return nok(code);
    effects.consume(code);
    return inside;
  }
};

const syntax: Extension = {
  text: {
    60: { name: 'userMention', tokenize },
    [guardedOpeningAngle]: { name: 'userMention', tokenize },
  },
};
const fromMarkdown: FromMarkdownExtension = {
  enter: {
    userMention(token) {
      this.enter({ type: 'userMention', userId: this.sliceSerialize(token).slice(2, -1) }, token);
    },
  },
  exit: {
    userMention(token) {
      this.exit(token);
    },
  },
};
export function remarkUserMention(this: Processor) {
  const data = this.data();
  data.micromarkExtensions ??= [];
  const syntaxExtensions = data.micromarkExtensions;
  data.fromMarkdownExtensions ??= [];
  const parseExtensions = data.fromMarkdownExtensions;
  if (!syntaxExtensions.includes(syntax)) syntaxExtensions.push(syntax);
  if (!parseExtensions.includes(fromMarkdown)) parseExtensions.push(fromMarkdown);
}
