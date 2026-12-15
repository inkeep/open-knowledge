import { type UseMutationOptions, useMutation } from '@tanstack/react-query';
import { type BrainActionDefinition, brainActionOptions } from './brain-action';
import { useSettingsPlace } from './settings-root';

export function useBrainAction<TInput, TResult, TRead>(
  definition: BrainActionDefinition<TInput, TResult, TRead>,
  handlers: Pick<UseMutationOptions<TResult | undefined, Error, TInput>, 'onSuccess' | 'onError'>,
) {
  return useMutation({ ...brainActionOptions(useSettingsPlace(), definition), ...handlers });
}
