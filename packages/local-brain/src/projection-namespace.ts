import { Buffer } from 'node:buffer';
import type { BrainTransaction as ProjectTransaction } from '@inkeep/openknowledge-sqlite-storage/db/contract';
import { portablePathKey } from '@inkeep/openknowledge-sqlite-storage/registry/catalog/portable-name';

export interface NameClash {
  readonly relPath: string;
  readonly clashesWith: string;
}

interface Claim {
  readonly key: string;
  readonly owner: string;
  readonly path: string;
}

interface Claimant {
  readonly docId: string;
  readonly relPath: string;
  readonly mapped: boolean;
  readonly claims: readonly Claim[];
  readonly sortPath: Buffer;
  readonly sortId: Buffer;
}

interface KeyScan {
  readonly order: readonly Claimant[];
  next: number;
  holder: Claimant | undefined;
}

const MAPPED = `EXISTS (SELECT 1 FROM doc_mapping m
  WHERE m.workspace_id = o.binding_id || ':' || o.generation || ':' || o.binding_epoch
    AND m.doc_id = o.doc_id AND m.rel_path = o.rel_path)`;

const LATEST = `o.operation_id = (SELECT MAX(latest.operation_id) FROM local_projection_obligations latest
  WHERE latest.binding_id = o.binding_id AND latest.doc_id = o.doc_id)`;

function claimsOf(docId: string, relPath: string): readonly Claim[] {
  const claims = [{ path: relPath, owner: docId }];
  const parts = relPath.replace(/\.mdx?$/, '').split('/');
  parts.pop();
  for (; parts.length > 0; parts.pop()) {
    const directory = parts.join('/');
    claims.push({ path: directory, owner: `folder:${directory}` });
  }
  return claims.map((claim) => ({ ...claim, key: portablePathKey(claim.path) }));
}

function compareRank(a: Claimant, b: Claimant): number {
  if (a.mapped !== b.mapped) return a.mapped ? -1 : 1;
  return Buffer.compare(a.sortPath, b.sortPath) || Buffer.compare(a.sortId, b.sortId);
}

export const PENDING_PROJECTION_DOCS_SQL = `SELECT doc_id FROM local_projection_obligations
  WHERE binding_id = ? AND settled_at IS NULL AND superseded_by IS NULL`;

export function pendingProjectionDocs(tx: ProjectTransaction, bindingId: string): string[] {
  const rows = tx.query<{ doc_id: string }>(PENDING_PROJECTION_DOCS_SQL, [bindingId]).rows;
  return [...new Set(rows.map((row) => row.doc_id))];
}

export function wholeNamespaceClashes(
  tx: ProjectTransaction,
  bindingId: string,
): Map<string, NameClash> {
  const namespace = tx.query<{ doc_id: string; rel_path: string }>(
    `SELECT o.doc_id, o.rel_path FROM local_projection_obligations o
    WHERE o.binding_id = ? AND o.deleted = 0 AND ${LATEST}
    ORDER BY ${MAPPED} DESC, o.rel_path, o.doc_id`,
    [bindingId],
  );
  const names = new Map<string, Claim>();
  const clashing = new Map<string, NameClash>();
  for (const entry of namespace.rows) {
    const keyed = claimsOf(entry.doc_id, entry.rel_path);
    const clash = keyed
      .map(({ key }) => names.get(key))
      .find((existing, index) => existing !== undefined && existing.owner !== keyed[index]?.owner);
    if (clash !== undefined) {
      clashing.set(entry.doc_id, { relPath: entry.rel_path, clashesWith: clash.path });
      continue;
    }
    for (const claim of keyed) if (!names.has(claim.key)) names.set(claim.key, claim);
  }
  return clashing;
}

class NamespaceSnapshot {
  readonly #tx: ProjectTransaction;
  readonly #bindingId: string;
  readonly #owners: ReadonlyMap<string, ReadonlyMap<string, ReadonlySet<string>>>;
  readonly #claimants = new Map<string, Claimant | null>();
  readonly #answers = new Map<string, NameClash | null>();
  readonly #scans = new Map<string, KeyScan>();

  constructor(
    tx: ProjectTransaction,
    bindingId: string,
    owners: ReadonlyMap<string, ReadonlyMap<string, ReadonlySet<string>>>,
  ) {
    this.#tx = tx;
    this.#bindingId = bindingId;
    this.#owners = owners;
  }

  clash(docId: string): NameClash | undefined {
    const known = this.#answers.get(docId);
    if (known !== undefined) return known ?? undefined;
    const claimant = this.#claimant(docId);
    const answer = claimant === null ? null : this.#decide(claimant);
    this.#answers.set(docId, answer);
    return answer ?? undefined;
  }

  #decide(claimant: Claimant): NameClash | null {
    for (const claim of claimant.claims) {
      if ((this.#owners.get(claim.key)?.size ?? 0) < 2) continue;
      const holder = this.#holderBefore(claim.key, claimant);
      if (holder !== undefined && holder.owner !== claim.owner)
        return { relPath: claimant.relPath, clashesWith: holder.path };
    }
    return null;
  }

  #holderBefore(key: string, before: Claimant): Claim | undefined {
    const scan = this.#scan(key);
    if (scan.holder === undefined) {
      for (; scan.next < scan.order.length; scan.next++) {
        const candidate = scan.order[scan.next];
        if (candidate === undefined || compareRank(candidate, before) >= 0) return undefined;
        if (this.clash(candidate.docId) === undefined) {
          scan.holder = candidate;
          break;
        }
      }
    }
    const holder = scan.holder;
    if (holder === undefined || compareRank(holder, before) >= 0) return undefined;
    return holder.claims.find((claim) => claim.key === key);
  }

  #scan(key: string): KeyScan {
    const existing = this.#scans.get(key);
    if (existing !== undefined) return existing;
    const docs = new Set<string>();
    for (const members of this.#owners.get(key)?.values() ?? [])
      for (const doc of members) docs.add(doc);
    const order = [...docs]
      .flatMap((doc) => {
        const claimant = this.#claimant(doc);
        return claimant?.claims.some((claim) => claim.key === key) === true ? [claimant] : [];
      })
      .sort(compareRank);
    const scan: KeyScan = { order, next: 0, holder: undefined };
    this.#scans.set(key, scan);
    return scan;
  }

  #claimant(docId: string): Claimant | null {
    const known = this.#claimants.get(docId);
    if (known !== undefined) return known;
    const row = this.#tx.query<{ rel_path: string; deleted: number; mapped: number }>(
      `SELECT o.rel_path, o.deleted, ${MAPPED} AS mapped FROM local_projection_obligations o
      WHERE o.binding_id = ? AND o.doc_id = ? ORDER BY o.operation_id DESC LIMIT 1`,
      [this.#bindingId, docId],
    ).rows[0];
    const claimant =
      row === undefined || row.deleted !== 0
        ? null
        : {
            docId,
            relPath: row.rel_path,
            mapped: row.mapped !== 0,
            claims: claimsOf(docId, row.rel_path),
            sortPath: Buffer.from(row.rel_path, 'utf8'),
            sortId: Buffer.from(docId, 'utf8'),
          };
    this.#claimants.set(docId, claimant);
    return claimant;
  }
}

export class ProjectionNamespace {
  readonly #bindingId: string;
  #watermark: number | undefined;
  readonly #live = new Map<string, readonly Claim[]>();
  readonly #owners = new Map<string, Map<string, Set<string>>>();

  constructor(bindingId: string) {
    this.#bindingId = bindingId;
  }

  get watermark(): number {
    return this.#watermark ?? 0;
  }

  claimedUnderAnotherSpelling(
    tx: ProjectTransaction,
    docId: string,
    relPath: string,
  ): NameClash | undefined {
    this.#advance(tx);
    const key = portablePathKey(relPath);
    if (this.#live.get(docId)?.some((claim) => claim.key === key && claim.owner === docId) === true)
      return undefined;
    for (const [owner, members] of this.#owners.get(key) ?? []) {
      if (owner === docId) continue;
      for (const member of members) {
        const claim = this.#live
          .get(member)
          ?.find((held) => held.key === key && held.path !== relPath);
        if (claim !== undefined) return { relPath, clashesWith: claim.path };
      }
    }
    return undefined;
  }

  clashes(tx: ProjectTransaction, docIds: Iterable<string>): Map<string, NameClash | undefined> {
    this.#advance(tx);
    const snapshot = new NamespaceSnapshot(tx, this.#bindingId, this.#owners);
    const answers = new Map<string, NameClash | undefined>();
    for (const docId of docIds) answers.set(docId, snapshot.clash(docId));
    return answers;
  }

  #advance(tx: ProjectTransaction): void {
    const rows =
      this.#watermark === undefined
        ? tx.query<{ operation_id: number; doc_id: string; rel_path: string; deleted: number }>(
            `SELECT o.operation_id, o.doc_id, o.rel_path, o.deleted
            FROM local_projection_obligations o WHERE o.binding_id = ? AND ${LATEST}
            ORDER BY o.operation_id`,
            [this.#bindingId],
          ).rows
        : tx.query<{ operation_id: number; doc_id: string; rel_path: string; deleted: number }>(
            `SELECT operation_id, doc_id, rel_path, deleted
            FROM local_projection_obligations NOT INDEXED
            WHERE operation_id > ? AND binding_id = ? ORDER BY operation_id`,
            [this.#watermark, this.#bindingId],
          ).rows;
    const changes = rows.map((row) => ({
      docId: row.doc_id,
      claims: row.deleted === 0 ? claimsOf(row.doc_id, row.rel_path) : undefined,
    }));
    for (const { docId, claims } of changes) {
      for (const claim of this.#live.get(docId) ?? []) this.#release(claim, docId);
      if (claims === undefined) this.#live.delete(docId);
      else {
        this.#live.set(docId, claims);
        for (const claim of claims) this.#claim(claim, docId);
      }
    }
    this.#watermark = rows.at(-1)?.operation_id ?? this.#watermark ?? 0;
  }

  #claim(claim: Claim, docId: string): void {
    let owners = this.#owners.get(claim.key);
    if (owners === undefined) {
      owners = new Map();
      this.#owners.set(claim.key, owners);
    }
    let members = owners.get(claim.owner);
    if (members === undefined) {
      members = new Set();
      owners.set(claim.owner, members);
    }
    members.add(docId);
  }

  #release(claim: Claim, docId: string): void {
    const owners = this.#owners.get(claim.key);
    const members = owners?.get(claim.owner);
    if (owners === undefined || members === undefined) return;
    members.delete(docId);
    if (members.size > 0) return;
    owners.delete(claim.owner);
    if (owners.size === 0) this.#owners.delete(claim.key);
  }
}
