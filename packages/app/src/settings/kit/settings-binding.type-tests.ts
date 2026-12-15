import type { UseFormReturn } from 'react-hook-form';
import { acknowledgeSetting } from './settings-binding';

declare const form: UseFormReturn<{
  readonly name: string;
  readonly editor: { readonly wordWrap: boolean };
}>;

export const acknowledgedName = () => acknowledgeSetting(form, 'name', 'Docs');

export const acknowledgedWordWrap = () => acknowledgeSetting(form, 'editor.wordWrap', true);

export const acknowledgedWordWrapAsText = () =>
  // @ts-expect-error -- text cannot be acknowledged into a boolean field.
  acknowledgeSetting(form, 'editor.wordWrap', 'on');
