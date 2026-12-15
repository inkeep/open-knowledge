import type { LocalTransactionOrigin } from '@hocuspocus/server';
import type * as Y from 'yjs';
import { incrementEffectDiffCaptureFailures } from './metrics.ts';

const RING_BUFFER_LIMIT = 50;

export const MAX_EFFECT_DELTA_CHARS = 2048;

let _processInstanceNonce: string | undefined;

function processInstanceNonce(): string {
  _processInstanceNonce ??= globalThis.crypto.randomUUID().replaceAll('-', '').slice(0, 12);
  return _processInstanceNonce;
}

let _effectCounter = 0;

type EffectDelta = Y.YTextEvent['delta'];

function sumEffectDelta(delta: EffectDelta): { insertedChars: number; deletedChars: number } {
  let insertedChars = 0;
  let deletedChars = 0;
  for (const op of delta) {
    if (typeof op.insert === 'string') insertedChars += op.insert.length;
    else if (op.insert !== undefined) insertedChars += 1;
    if (typeof op.delete === 'number') deletedChars += op.delete;
  }
  return { insertedChars, deletedChars };
}

interface CappedEffectDelta {
  delta: EffectDelta;
  insertedChars: number;
  deletedChars: number;
  truncated: boolean;
}

function capEffectDelta(delta: EffectDelta): CappedEffectDelta {
  const totals = sumEffectDelta(delta);
  if (totals.insertedChars <= MAX_EFFECT_DELTA_CHARS) return { delta, ...totals, truncated: false };
  let left = MAX_EFFECT_DELTA_CHARS;
  const capped: EffectDelta = [];
  for (const op of delta) {
    if (typeof op.insert !== 'string') {
      capped.push(op);
      continue;
    }
    if (left === 0) continue;
    if (op.insert.length <= left) {
      capped.push(op);
      left -= op.insert.length;
    } else {
      capped.push({ insert: op.insert.slice(0, left) });
      left = 0;
    }
  }
  return { delta: capped, ...totals, truncated: true };
}

export function effectChars(
  effect: Pick<EffectValue, 'delta' | 'insertedChars' | 'deletedChars'>,
): { insertedChars: number; deletedChars: number } {
  if (effect.insertedChars !== undefined && effect.deletedChars !== undefined)
    return { insertedChars: effect.insertedChars, deletedChars: effect.deletedChars };
  return sumEffectDelta(effect.delta);
}

/** Typed origin for effect-capture writes to Y.Map('agent-effects') (precedent #typed-transaction-origins). */
const EFFECT_CAPTURE_ORIGIN: LocalTransactionOrigin = Object.freeze({
  source: 'local',
  skipStoreHooks: true,
  context: Object.freeze({ origin: 'effect-capture', paired: false }),
}) as LocalTransactionOrigin;

export interface EffectValue {
  sessionId: string;
  timestamp: number;
  delta: Y.YTextEvent['delta'];
  agent_type: string;
  color_seed: string;
  insertedChars?: number;
  deletedChars?: number;
  truncated?: boolean;
}

/**
 * The observer is ORIGIN-KEYED, not merely one-shot: it consumes only an event whose
 * `transaction.origin` is `writeOrigin` by identity (the same frozen per-session object
 * `Y.UndoManager` matches on, precedent #per-session-actor-identity).
 */
export function captureEffect(
  ytext: Y.Text,
  sessionId: string,
  writeOrigin: unknown,
  colorSeed?: string,
  agentType?: string,
): () => void {
  const doc = ytext.doc;
  if (!doc) return () => {};

  const transactIdx = ++_effectCounter;
  const effectsMap = doc.getMap<EffectValue>('agent-effects');

  let armed = true;
  const observer = (event: Y.YTextEvent) => {
    if (event.transaction.origin !== writeOrigin) return;
    disarm();
    const key = `${sessionId}:${processInstanceNonce()}:${transactIdx}`;
    const capped = capEffectDelta(event.delta);
    const value: EffectValue = {
      sessionId,
      timestamp: Date.now(),
      delta: capped.delta,
      agent_type: agentType ?? 'agent',
      color_seed: colorSeed ?? sessionId,
      insertedChars: capped.insertedChars,
      deletedChars: capped.deletedChars,
      truncated: capped.truncated,
    };
    try {
      doc.transact(() => {
        effectsMap.set(key, value);
        if (effectsMap.size > RING_BUFFER_LIMIT) {
          const sorted = ([...effectsMap.entries()] as [string, EffectValue][]).sort(
            (a, b) => a[1].timestamp - b[1].timestamp,
          );
          for (const [k] of sorted.slice(0, effectsMap.size - RING_BUFFER_LIMIT)) {
            effectsMap.delete(k);
          }
        }
      }, EFFECT_CAPTURE_ORIGIN);
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      console.warn(JSON.stringify({ event: 'effect-diff-capture-failed', sessionId, reason }));
      incrementEffectDiffCaptureFailures();
      if (process.env.NODE_ENV !== 'production') throw e;
    }
  };

  const disarm = () => {
    if (!armed) return;
    armed = false;
    ytext.unobserve(observer);
    doc.off('destroy', onDocDestroy);
  };
  const onDocDestroy = disarm;

  ytext.observe(observer);
  doc.once('destroy', onDocDestroy);

  return disarm;
}
