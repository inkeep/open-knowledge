import { useEffect, useRef, useState } from 'react';
import { scheduleClipboardWrite } from '@/lib/share/clipboard-adapter';

const COPIED_RESET_MS = 1500;

export type CopyText = string | (() => string | Promise<string>);

export type CopyState =
  | { readonly phase: 'idle' }
  | { readonly phase: 'copied' | 'failed'; readonly attempt: number };

const IDLE: CopyState = { phase: 'idle' };

interface CopyResult {
  readonly state: CopyState;
  readonly textKey: string | null;
}

interface CopyOptions {
  readonly onFailed: () => void;
}

function textNodesOf(element: Element): Text[] {
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    if (node instanceof Text) nodes.push(node);
  }
  return nodes;
}

export function selectForManualCopy(element: Element | null): void {
  if (element === null) return;
  if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
    element.focus();
    element.select();
    return;
  }
  const nodes = textNodesOf(element);
  const first = nodes.at(0);
  const last = nodes.at(-1);
  if (first === undefined || last === undefined) return;
  const range = document.createRange();
  range.setStart(first, 0);
  range.setEnd(last, last.length);
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
}

function keyOf(text: CopyText): string | null {
  return typeof text === 'string' ? text : null;
}

function write(text: CopyText): Promise<void> {
  try {
    const value = typeof text === 'function' ? text() : text;
    return typeof value === 'string'
      ? scheduleClipboardWrite(value)
      : value.then(scheduleClipboardWrite);
  } catch (error) {
    return Promise.reject(error);
  }
}

export function useCopy(text: CopyText, { onFailed }: CopyOptions) {
  const [result, setResult] = useState<CopyResult | null>(null);
  const latestAttempt = useRef(0);
  const textKey = keyOf(text);
  const latestTextKey = useRef(textKey);
  if (result !== null && result.textKey !== textKey) setResult(null);

  useEffect(() => {
    latestTextKey.current = textKey;
  });

  useEffect(() => {
    if (result?.state.phase !== 'copied') return;
    const timer = setTimeout(() => setResult(null), COPIED_RESET_MS);
    return () => clearTimeout(timer);
  }, [result]);

  function copy() {
    latestAttempt.current += 1;
    const attempt = latestAttempt.current;
    const stillCurrent = () =>
      attempt === latestAttempt.current && textKey === latestTextKey.current;
    write(text).then(
      () => {
        if (stillCurrent()) setResult({ state: { phase: 'copied', attempt }, textKey });
      },
      (error: unknown) => {
        console.warn('[copy] copy failed:', error);
        if (!stillCurrent()) return;
        setResult({ state: { phase: 'failed', attempt }, textKey });
        onFailed();
      },
    );
  }

  const state = result?.state ?? IDLE;
  function reset() {
    latestAttempt.current += 1;
    setResult(null);
  }
  return { state, copy, reset };
}

export interface CopyAction {
  readonly state: CopyState;
  readonly copy: () => void;
  readonly selects: boolean;
}

export interface CopyActionOptions {
  readonly valueId?: string;
  readonly onFailed?: () => void;
}

export function useCopyAction(text: CopyText, { valueId, onFailed }: CopyActionOptions = {}) {
  const result = useCopy(text, {
    onFailed: () => {
      onFailed?.();
      if (valueId !== undefined) selectForManualCopy(document.getElementById(valueId));
    },
  });
  return { ...result, selects: valueId !== undefined };
}
