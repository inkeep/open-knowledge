import { BrainAudienceSchema } from '@inkeep/openknowledge-core/public-api';
import { AliasSchema, brainAliasBase } from '@inkeep/openknowledge-core/public-api-alias';
import { z } from 'zod';

export const ConvertDestinationSchema = z.strictObject({
  userId: z.string().min(1),
  localBrainId: z.string().min(1),
  projectPath: z.string().min(1),
  origin: z.string().min(1),
  workspaceId: z.string().min(1),
  name: z.string().min(1),
  description: z.string(),
  alias: AliasSchema,
  audience: BrainAudienceSchema,
});

export type ConvertDestinationRequest = Readonly<z.infer<typeof ConvertDestinationSchema>>;

export type ConvertLeftover<Account> =
  | { readonly kind: 'none' }
  | {
      readonly kind: 'reusable';
      readonly request: ConvertDestinationRequest;
      readonly projectId: string;
      readonly projectUrl: string;
      readonly attemptId: string;
      readonly account: Account;
    }
  | {
      readonly kind: 'unconfirmed-create';
      readonly request: ConvertDestinationRequest;
      readonly projectId: string;
      readonly attemptId: string;
      readonly idempotencyKey: string;
    };

export type ConvertLeftoverClaim<Account> =
  | { readonly kind: 'nothing' }
  | { readonly kind: 'reuse'; readonly projectId: string; readonly projectUrl: string }
  | { readonly kind: 'resume-create'; readonly projectId: string; readonly idempotencyKey: string }
  | {
      readonly kind: 'remove';
      readonly projectId: string;
      readonly attemptId: string;
      readonly account: Account | null;
      readonly keepReady: boolean;
    };

export const NO_LEFTOVER = { kind: 'none' } as const satisfies ConvertLeftover<never>;

export function sameDestination(
  left: ConvertDestinationRequest,
  right: ConvertDestinationRequest,
  sameBody: boolean,
): boolean {
  return (
    left.userId === right.userId &&
    left.localBrainId === right.localBrainId &&
    left.projectPath === right.projectPath &&
    left.origin === right.origin &&
    left.workspaceId === right.workspaceId &&
    left.alias === right.alias &&
    left.audience === right.audience &&
    (!sameBody || (left.name === right.name && left.description === right.description))
  );
}

export function keepsAlias(
  request: ConvertDestinationRequest,
  wanted: Pick<
    ConvertDestinationRequest,
    'localBrainId' | 'projectPath' | 'origin' | 'workspaceId' | 'name'
  >,
): boolean {
  return (
    request.localBrainId === wanted.localBrainId &&
    request.projectPath === wanted.projectPath &&
    request.origin === wanted.origin &&
    request.workspaceId === wanted.workspaceId &&
    brainAliasBase(request.name) === brainAliasBase(wanted.name)
  );
}

export function claimConvertLeftover<Account>(
  leftover: ConvertLeftover<Account>,
  wanted: ConvertDestinationRequest,
): ConvertLeftoverClaim<Account> {
  if (leftover.kind !== 'none' && leftover.request.userId !== wanted.userId)
    return { kind: 'nothing' };
  switch (leftover.kind) {
    case 'none':
      return { kind: 'nothing' };
    case 'reusable':
      if (sameDestination(leftover.request, wanted, false))
        return { kind: 'reuse', projectId: leftover.projectId, projectUrl: leftover.projectUrl };
      return leftover.request.origin === wanted.origin
        ? {
            kind: 'remove',
            projectId: leftover.projectId,
            attemptId: leftover.attemptId,
            account: leftover.account,
            keepReady: false,
          }
        : { kind: 'nothing' };
    case 'unconfirmed-create':
      if (sameDestination(leftover.request, wanted, true))
        return {
          kind: 'resume-create',
          projectId: leftover.projectId,
          idempotencyKey: leftover.idempotencyKey,
        };
      return leftover.request.origin === wanted.origin
        ? {
            kind: 'remove',
            projectId: leftover.projectId,
            attemptId: leftover.attemptId,
            account: null,
            keepReady: true,
          }
        : { kind: 'nothing' };
  }
}
