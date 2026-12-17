import { CLOUD_FOLDER_HOLD_ORDER } from '@inkeep/openknowledge-core/desktop-bridge';

export const SAFETY_HOLD_KINDS = CLOUD_FOLDER_HOLD_ORDER;

export type SafetyHoldKind = (typeof SAFETY_HOLD_KINDS)[number];

const SAFETY_HOLD_KIND_SET: ReadonlySet<string> = new Set(SAFETY_HOLD_KINDS);

export function isSafetyHoldKind(value: unknown): value is SafetyHoldKind {
  return typeof value === 'string' && SAFETY_HOLD_KIND_SET.has(value);
}

export const ROOT_HOLD_KINDS: ReadonlySet<SafetyHoldKind> = new Set([
  'root-missing',
  'root-replaced',
]);

export const GRANT_PASSABLE_HOLD_KINDS: ReadonlySet<SafetyHoldKind> = new Set([
  'bulk-review-required',
  'batch-interrupted',
]);

const SAFETY_PHASES = ['checking', 'settling', 'ready', 'applying', 'pausing', 'paused'] as const;

export type SafetyPhase = (typeof SAFETY_PHASES)[number];

const SAFETY_EFFECT_KINDS = [
  'remote-document-send',
  'remote-document-create',
  'remote-document-delete',
  'remote-document-rename',
  'asset-upload-start',
  'asset-publication',
  'asset-upload-end',
  'remote-asset-delete',
  'remote-asset-rename',
  'remote-symlink-create',
  'remote-symlink-delete',
  'remote-folder-delete',
  'local-landing',
  'derived-write',
  'baseline-advance',
  'staging-cleanup',
] as const;

export type SafetyEffectKind = (typeof SAFETY_EFFECT_KINDS)[number];

type SafetyDetailValue = string | number | boolean | null;

export type SafetyHoldDetail = Readonly<Record<string, SafetyDetailValue>>;

export interface SafetyHold {
  readonly causes?: readonly { readonly since: number; readonly detail: SafetyHoldDetail }[];
  readonly kind: SafetyHoldKind;
  readonly since: number;
  readonly detail: SafetyHoldDetail;
}

export interface SafetyScope {
  readonly docId?: string;
  readonly documentPath?: string;
  readonly relPath?: string;
  readonly cleanIncoming?: boolean;
}

const SETTLING_ADMITTED_EFFECTS: ReadonlySet<SafetyEffectKind> = new Set([
  'baseline-advance',
  'staging-cleanup',
]);

export function admittedWhileSettling(effect: SafetyEffectKind, scope: SafetyScope): boolean {
  if (SETTLING_ADMITTED_EFFECTS.has(effect)) return true;
  return effect === 'local-landing' && scope.cleanIncoming === true;
}

export function revokedByActivity(effect: SafetyEffectKind): boolean {
  return effect !== 'local-landing' && !SETTLING_ADMITTED_EFFECTS.has(effect);
}

export interface SafetyStatus {
  readonly bindingId: string | null;
  readonly phase: SafetyPhase;
  readonly generation: number;
  readonly holds: readonly SafetyHold[];
  readonly rescanRequired: boolean;
}

type SafetyRefusalReason = 'checking' | 'held' | 'revoked' | 'phase' | 'grant-stale';

export interface SafetyRefusal {
  readonly reason: SafetyRefusalReason;
  readonly effect: SafetyEffectKind;
  readonly generation: number;
  readonly phase: SafetyPhase;
  readonly holds: readonly SafetyHoldKind[];
}

export class SafetyRefusedError extends Error {
  readonly refusal: SafetyRefusal;

  constructor(refusal: SafetyRefusal) {
    super(
      refusal.holds.length > 0
        ? `folder sync is paused (${refusal.holds.join(', ')}); ${refusal.effect} did not run`
        : `folder sync is not admitting changes (${refusal.reason}); ${refusal.effect} did not run`,
    );
    this.name = 'SafetyRefusedError';
    this.refusal = refusal;
  }
}

export function isSafetyRefusal(error: unknown): error is SafetyRefusedError {
  return error instanceof SafetyRefusedError;
}

export interface SafetyGrant {
  readonly id: string;
  readonly generation: number;
  covers(effect: SafetyEffectKind, scope: SafetyScope): boolean;
}

export const GRANTABLE_EFFECT_KINDS: ReadonlySet<SafetyEffectKind> = new Set([
  'remote-document-send',
  'remote-document-create',
  'remote-document-delete',
  'remote-document-rename',
  'asset-upload-start',
  'asset-publication',
  'asset-upload-end',
  'remote-asset-delete',
  'remote-asset-rename',
  'remote-symlink-create',
  'remote-symlink-delete',
  'remote-folder-delete',
  'local-landing',
  'baseline-advance',
  'derived-write',
]);

export interface SafetyGrantRequest {
  readonly bindingId: string;
  readonly generation: number;
  readonly batchKey: string;
  readonly paths: readonly string[];
}

type SafetyGrantRefusalReason = 'wrong-binding' | 'stale' | 'checking' | 'held' | 'busy';

export type SafetyGrantIssue =
  | { readonly kind: 'granted'; readonly grant: SafetyGrant }
  | {
      readonly kind: 'refused';
      readonly reason: SafetyGrantRefusalReason;
      readonly holds: readonly SafetyHoldKind[];
    };

export interface SafetyAdmitOptions {
  readonly grant?: SafetyGrant;
}

export interface SafetyPermit {
  readonly effect: SafetyEffectKind;
  readonly scope: SafetyScope;
  readonly generation: number;
  recheck(): SafetyRefusal | null;
  settlingRefusal(): SafetyRefusal | null;
  readmit(signal: AbortSignal): Promise<boolean>;
  cross<T>(effect: () => T): T;
}

export type SafetyAdmission =
  | { readonly kind: 'permit'; readonly permit: SafetyPermit }
  | { readonly kind: 'refused'; readonly refusal: SafetyRefusal };

export interface EffectGate {
  readonly rootPath: string;
  admit(
    effect: SafetyEffectKind,
    scope?: SafetyScope,
    options?: SafetyAdmitOptions,
  ): SafetyAdmission;
  require(
    effect: SafetyEffectKind,
    scope?: SafetyScope,
    options?: SafetyAdmitOptions,
  ): SafetyPermit;
  isOpen(): boolean;
}

export function crossWith<T>(permit: SafetyPermit | undefined, effect: () => T): T {
  return permit === undefined ? effect() : permit.cross(effect);
}

export function crossAll<T>(permits: readonly SafetyPermit[], effect: () => T): T {
  const [first, ...rest] = permits;
  return first === undefined ? effect() : first.cross(() => crossAll(rest, effect));
}
