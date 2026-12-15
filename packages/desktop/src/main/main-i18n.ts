import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type Messages, setupI18n } from '@lingui/core';
import { compileMessage } from '@lingui/message-utils/compileMessage';
import { generateMessageId } from '@lingui/message-utils/generateMessageId';
import { getLogger } from './desktop-logger.ts';
import type { MenuTranslator } from './menu-translator.ts';

interface CompiledCatalogFile {
  readonly messages?: Messages;
}

interface MenuCatalogDirDeps {
  readonly isPackaged: boolean;
  readonly resourcesPath: string;
  readonly mainDir: string;
}

export function resolveMenuCatalogDir(deps: MenuCatalogDirDeps): string {
  if (deps.isPackaged) return join(deps.resourcesPath, 'locales');
  return join(deps.mainDir, '..', '..', '..', 'app', 'src', 'locales');
}

type CatalogWarning = (fields: { err: unknown; locale: string; catalogDir: string }) => void;

const logCatalogWarning: CatalogWarning = (fields) =>
  getLogger('main-i18n').warn(
    fields,
    'compiled catalog unreadable; native menus fall back to English',
  );

export function loadCompiledCatalog(
  catalogDir: string,
  locale: string,
  warn: CatalogWarning = logCatalogWarning,
): Messages | null {
  try {
    const raw = readFileSync(join(catalogDir, locale, 'messages.json'), 'utf8');
    const parsed = JSON.parse(raw) as CompiledCatalogFile;
    return parsed.messages ?? null;
  } catch (err) {
    warn({ err, locale, catalogDir });
    return null;
  }
}

export function createMenuTranslator(
  catalogDir: string,
  locale: string,
  warn: CatalogWarning = logCatalogWarning,
): MenuTranslator {
  const messages = loadCompiledCatalog(catalogDir, locale, warn) ?? {};
  const i18n = setupI18n({ locale, messages: { [locale]: messages } });
  i18n.setMessagesCompiler(compileMessage);
  return (message, values, context) =>
    i18n._(generateMessageId(message, context), values ?? {}, { message });
}
