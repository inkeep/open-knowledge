import * as z from 'zod';
import { CLOUD_SIGN_OUT_PENDING_CHOICES } from '../desktop-bridge.ts';

export const SignInRequestSchema = z.strictObject({ signInId: z.string().min(1) });
export type SignInRequest = z.output<typeof SignInRequestSchema>;

const backgroundProcessNeedsYou = z.object({ kind: z.literal('background-process-needs-you') });

export const SignInAnswerSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('signed-in'), replacedOtherTerminalAccount: z.boolean() }),
  z.object({ kind: z.literal('not-signed-in') }),
  z.object({ kind: z.literal('stopped-waiting') }),
  z.object({ kind: z.literal('refused'), refusal: z.literal('account-deactivated') }),
  z.object({ kind: z.literal('failed') }),
  backgroundProcessNeedsYou,
]);
export type SignInAnswer = z.output<typeof SignInAnswerSchema>;

export const SignOutRequestSchema = z.strictObject({
  pending: z.enum(CLOUD_SIGN_OUT_PENDING_CHOICES).optional(),
});
export type SignOutRequest = z.output<typeof SignOutRequestSchema>;

export const SignOutPendingSchema = z.object({
  pending: z.number().int().nonnegative(),
  uploading: z.number().int().nonnegative(),
  online: z.boolean(),
});
export type SignOutPending = z.output<typeof SignOutPendingSchema>;

export const SignOutAnswerSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('signed-out'),
    serverConfirmed: z.boolean(),
    uploadsKept: z.boolean(),
  }),
  backgroundProcessNeedsYou.extend({ uploadsKept: z.boolean() }),
]);
export type SignOutAnswer = z.output<typeof SignOutAnswerSchema>;

export const AccountRequestSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('sign-in'), ...SignInRequestSchema.shape }),
  z.strictObject({ kind: z.literal('stop-waiting-for-sign-in'), ...SignInRequestSchema.shape }),
  z.strictObject({ kind: z.literal('sign-out'), ...SignOutRequestSchema.shape }),
  z.strictObject({ kind: z.literal('sign-out-pending') }),
]);
export type AccountRequest = z.output<typeof AccountRequestSchema>;
export type AccountRequestInput = z.input<typeof AccountRequestSchema>;

export const AccountResultSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('sign-in'), result: SignInAnswerSchema }),
  z.object({ kind: z.literal('stop-waiting-for-sign-in'), result: z.null() }),
  z.object({ kind: z.literal('sign-out'), result: SignOutAnswerSchema }),
  z.object({ kind: z.literal('sign-out-pending'), result: SignOutPendingSchema }),
]);
export type AccountResult = z.output<typeof AccountResultSchema>;
