import type { BrainTransaction } from '../db/contract.ts';

export interface BrainFeedTarget {
  readonly feedId: string;
  readonly throughPos: number;
}

export interface BrainFeedDelivery extends BrainFeedTarget {
  readonly consumer: string;
  readonly retryAt: number;
  readonly revision: number;
  readonly attempts: number;
}

export function parseBrainFeedTarget(input: unknown): BrainFeedTarget {
  if (typeof input !== 'object' || input === null) throw new TypeError('A feed target is required');
  const { feedId, throughPos } = input as Record<string, unknown>;
  if (typeof feedId !== 'string' || feedId.length === 0 || feedId.length > 64)
    throw new TypeError('A feed target needs a feed id');
  if (typeof throughPos !== 'number' || !Number.isSafeInteger(throughPos) || throughPos < 0)
    throw new TypeError('A feed target needs a nonnegative whole position');
  return { feedId, throughPos };
}

export function subscribeBrainFeed(
  tx: BrainTransaction,
  subscription: { readonly name: string; readonly role: string; readonly gen: number },
): void {
  tx.query(
    `INSERT INTO brain_feed_subscriptions (name, role, gen) VALUES (?, ?, ?)
     ON CONFLICT(name) DO NOTHING`,
    [subscription.name, subscription.role, subscription.gen],
  );
}

export function retireBrainFeedSubscriptions(
  tx: BrainTransaction,
  role: string,
  keep: string,
): void {
  tx.query('DELETE FROM brain_feed_subscriptions WHERE role = ? AND name <> ?', [role, keep]);
}

export function clearBrainFeedSubscriptions(tx: BrainTransaction): void {
  tx.query('DELETE FROM brain_feed_subscriptions');
}

export function hasDueBrainFeedDelivery(
  tx: { query(text: string, params: readonly unknown[]): { readonly rows: readonly unknown[] } },
  at: number,
): boolean {
  return (
    tx.query('SELECT 1 FROM brain_feed_deliveries WHERE retry_at <= ? LIMIT 1', [at]).rows.length >
    0
  );
}

export function readBrainFeedDeliveries(tx: BrainTransaction, at: number): BrainFeedDelivery[] {
  return tx
    .query<{
      consumer: string;
      feed_id: string;
      through_pos: number;
      retry_at: number;
      revision: number;
      attempts: number;
    }>(
      `SELECT consumer, feed_id, through_pos, retry_at, revision, attempts FROM brain_feed_deliveries
     WHERE retry_at <= ? ORDER BY retry_at, consumer LIMIT 32`,
      [at],
    )
    .rows.map((row) => ({
      consumer: row.consumer,
      feedId: row.feed_id,
      throughPos: Number(row.through_pos),
      retryAt: Number(row.retry_at),
      revision: Number(row.revision),
      attempts: Number(row.attempts),
    }));
}

export function acknowledgeBrainFeedDelivery(
  tx: BrainTransaction,
  consumer: string,
  accepted: BrainFeedTarget,
  revision: number,
): void {
  tx.query(
    'DELETE FROM brain_feed_deliveries WHERE consumer = ? AND feed_id = ? AND through_pos <= ? AND revision = ?',
    [consumer, accepted.feedId, accepted.throughPos, revision],
  );
  tx.query('UPDATE brain_feed_deliveries SET attempts = 0 WHERE consumer = ? AND attempts > 0', [
    consumer,
  ]);
}

export function recordBrainFeedDeliveryFailure(
  tx: BrainTransaction,
  delivery: BrainFeedDelivery,
  retryAt: number,
): void {
  tx.query(
    'UPDATE brain_feed_subscriptions SET next_delivery_at = MAX(next_delivery_at, ?) WHERE name = ?',
    [retryAt, delivery.consumer],
  );
  tx.query(
    'UPDATE brain_feed_deliveries SET attempts = ?, retry_at = MAX(retry_at, ?) WHERE consumer = ?',
    [delivery.attempts + 1, retryAt, delivery.consumer],
  );
}

export function deferBrainFeedDelivery(
  tx: BrainTransaction,
  delivery: BrainFeedDelivery,
  retryAt: number,
): void {
  tx.query('UPDATE brain_feed_subscriptions SET next_delivery_at = ? WHERE name = ?', [
    retryAt,
    delivery.consumer,
  ]);
  tx.query('UPDATE brain_feed_deliveries SET retry_at = MAX(retry_at, ?) WHERE consumer = ?', [
    retryAt,
    delivery.consumer,
  ]);
}

export function brainFeedDeliveryDueQuery() {
  return {
    tables: ['brain_feed_deliveries'],
    due: 'SELECT retry_at AS due FROM brain_feed_deliveries',
  };
}
