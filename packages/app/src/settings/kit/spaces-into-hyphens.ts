import type { RefObject } from 'react';

const SPACE = /\s/;
const SPACE_RUN = /\s+/g;

interface Insertion {
  readonly text: string;
  readonly typed: boolean;
}

function hyphenated({ text, typed }: Insertion, before: string, after: string): string {
  return text.replace(SPACE_RUN, (run: string, offset: number) => {
    const end = offset + run.length;
    const previous = offset === 0 ? before : text.charAt(offset - 1);
    const next = end === text.length ? after : text.charAt(end);
    if (previous === '' || previous === '-' || next === '-') return '';
    return next === '' && !typed ? '' : '-';
  });
}

function insertionOf(event: InputEvent): Insertion | null {
  if (event.isComposing || event.data === null || !SPACE.test(event.data)) return null;
  if (event.inputType === 'insertText') return { text: event.data, typed: true };
  if (event.inputType === 'insertFromPaste') return { text: event.data, typed: false };
  return null;
}

function replaceSelection(input: HTMLInputElement, replacement: string, selected: boolean) {
  if (replacement === '' && !selected) return;
  // oxlint-disable-next-line typescript/no-deprecated -- execCommand is the only way to edit an input that keeps the browser's undo history
  input.ownerDocument.execCommand(replacement === '' ? 'delete' : 'insertText', false, replacement);
}

function joinsHyphen(before: string, after: string): boolean {
  return after === '-' && (before === '' || before === '-');
}

export function turnSpacesIntoHyphens(input: HTMLInputElement): () => void {
  const onBeforeInput = (event: InputEvent) => {
    const insertion = insertionOf(event);
    const start = input.selectionStart;
    const end = input.selectionEnd;
    if (insertion === null || start === null || end === null) return;
    event.preventDefault();
    const value = input.value;
    const before = value.charAt(start - 1);
    const after = value.charAt(end);
    const replacement = hyphenated(insertion, before, after);
    const selected = start !== end;
    if (replacement === '' && selected && joinsHyphen(before, after)) {
      input.setSelectionRange(start, end + 1);
    }
    replaceSelection(input, replacement, selected);
  };
  input.addEventListener('beforeinput', onBeforeInput);
  return () => input.removeEventListener('beforeinput', onBeforeInput);
}

export function spacesAsHyphensRef(target: RefObject<HTMLInputElement | null>) {
  return (input: HTMLInputElement | null) => {
    if (input === null) return undefined;
    target.current = input;
    const stop = turnSpacesIntoHyphens(input);
    return () => {
      stop();
      target.current = null;
    };
  };
}
