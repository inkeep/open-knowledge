import { createClearableDocExtensions, type DocExtensions } from './doc-extensions.ts';

const { docExtensions, clearRegisteredExtensions } = createClearableDocExtensions();

export const localDocExtensions: DocExtensions = docExtensions;

export function _resetDocExtensionsForTests(): void {
  clearRegisteredExtensions();
}
