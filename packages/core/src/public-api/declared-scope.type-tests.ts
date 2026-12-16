import { expectTypeOf } from 'vitest';
import type * as z from 'zod';
import type { publicApiContract } from './contract.ts';
import type { DeclaresMemberRefusal, DeclaresScope } from './declared-scope.ts';

type ErrorCodes<P> = P extends { readonly '~orpc': { readonly errorMap: infer M } }
  ? keyof M
  : never;

expectTypeOf<
  DeclaresScope<{
    readonly requires: {
      readonly kind: 'workspace-relation';
      readonly requirement: { readonly object: 'workspace'; readonly relation: 'can_view_admin' };
    };
  }>
>().toEqualTypeOf<true>();
expectTypeOf<
  DeclaresScope<{
    readonly requires: { readonly kind: 'action'; readonly resource: 'brain' };
  }>
>().toEqualTypeOf<false>();
expectTypeOf<DeclaresScope<{ readonly exempt: string }>>().toEqualTypeOf<false>();

expectTypeOf<ErrorCodes<typeof publicApiContract.workspaces.members.list>>().toExtend<
  | 'NOT_FOUND'
  | 'FORBIDDEN'
  | 'BAD_REQUEST'
  | 'UNAUTHORIZED'
  | 'SERVICE_UNAVAILABLE'
  | 'INSUFFICIENT_ROLE'
  | 'MEMBERSHIP_PENDING'
>();
expectTypeOf<'INSUFFICIENT_ROLE' | 'MEMBERSHIP_PENDING'>().toExtend<
  ErrorCodes<typeof publicApiContract.workspaces.members.list>
>();
expectTypeOf<'INSUFFICIENT_ROLE'>().not.toExtend<ErrorCodes<typeof publicApiContract.me.get>>();
expectTypeOf<'NOT_FOUND'>().toExtend<
  ErrorCodes<typeof publicApiContract.workspaces.members.list>
>();
expectTypeOf<'NOT_FOUND'>().toExtend<ErrorCodes<typeof publicApiContract.brains.transfer>>();
expectTypeOf<'NOT_FOUND'>().not.toExtend<ErrorCodes<typeof publicApiContract.me.get>>();

type ErrorData<P, Code extends string> = P extends {
  readonly '~orpc': { readonly errorMap: infer M };
}
  ? M extends Record<Code, { readonly data: infer D extends z.ZodType }>
    ? NonNullable<z.output<D>>
    : never
  : never;

expectTypeOf<
  ErrorData<typeof publicApiContract.workspaces.members.list, 'INSUFFICIENT_ROLE'>
>().toHaveProperty('reasons');
expectTypeOf<
  ErrorData<typeof publicApiContract.workspaces.trial.get, 'NOT_FOUND'>
>().not.toBeNever();
expectTypeOf<
  Extract<
    ErrorData<typeof publicApiContract.workspaces.trial.get, 'NOT_FOUND'>,
    { readonly resource: unknown }
  >
>().toHaveProperty('resource');
expectTypeOf<ErrorData<typeof publicApiContract.workspaces.trial.get, 'NOT_FOUND'>>().not.toExtend<{
  readonly resource: unknown;
}>();
expectTypeOf<
  Extract<
    ErrorData<typeof publicApiContract.workspaces.trial.get, 'NOT_FOUND'>,
    { readonly resource: unknown }
  >
>().toHaveProperty('type');
expectTypeOf<
  DeclaresMemberRefusal<{
    readonly requires: {
      readonly kind: 'workspace-relation';
      readonly requirement: { readonly object: 'workspace'; readonly relation: 'can_discover' };
    };
  }>
>().toEqualTypeOf<false>();
expectTypeOf<
  DeclaresMemberRefusal<{
    readonly requires: {
      readonly kind: 'workspace-relation';
      readonly requirement: { readonly object: 'workspace'; readonly relation: 'can_view_admin' };
    };
  }>
>().toEqualTypeOf<true>();

expectTypeOf<
  ErrorData<typeof publicApiContract.workspaces.companyDomains.approve, 'FORBIDDEN'>
>().toBeNever();
expectTypeOf<
  ErrorData<typeof publicApiContract.workspaces.companyDomains.approve, 'INSUFFICIENT_ROLE'>
>().toHaveProperty('reasons');

expectTypeOf<ErrorData<typeof publicApiContract.workspaces.delete, 'FORBIDDEN'>>().toBeNever();
expectTypeOf<
  ErrorData<typeof publicApiContract.workspaces.delete, 'INSUFFICIENT_ROLE'>
>().toHaveProperty('reasons');
expectTypeOf<
  ErrorData<typeof publicApiContract.workspaces.delete, 'DELETION_INCOMPLETE'>
>().toHaveProperty('subscriptionCancelled');

type DeleteNotFound = ErrorData<typeof publicApiContract.workspaces.delete, 'NOT_FOUND'>;
expectTypeOf<DeleteNotFound>().not.toExtend<{ readonly resource: unknown }>();
expectTypeOf<{ readonly type: string }>().toExtend<DeleteNotFound>();
expectTypeOf<Extract<DeleteNotFound, { readonly subscriptionCancelled: unknown }>>().toHaveProperty(
  'subscriptionCancelled',
);
expectTypeOf<Extract<DeleteNotFound, { readonly resource: string }>>().toHaveProperty('resource');
expectTypeOf<Extract<DeleteNotFound, { readonly resource: string }>>().toHaveProperty('type');

expectTypeOf<
  ErrorData<typeof publicApiContract.workspaces.invitations.update, 'FORBIDDEN'>
>().toBeNever();
expectTypeOf<
  ErrorData<typeof publicApiContract.workspaces.invitations.update, 'INSUFFICIENT_ROLE'>
>().toHaveProperty('reasons');
