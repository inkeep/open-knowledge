import { resolveCurrentNativeBinding } from '@inkeep/openknowledge-sqlite-storage/db/native-binding';

export interface NativeBindingOptions {
  readonly nativeBinding?: string;
  readonly nativeBindingRoot?: string;
}

export function nativeBindingFor(options: NativeBindingOptions): string | undefined {
  if (options.nativeBinding && options.nativeBindingRoot)
    throw new Error('Choose one native binding source');
  return options.nativeBindingRoot
    ? resolveCurrentNativeBinding(options.nativeBindingRoot)
    : options.nativeBinding;
}
