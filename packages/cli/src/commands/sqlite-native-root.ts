import { fileURLToPath } from 'node:url';

export function bundledSqliteNativeRoot(): string {
  return (
    process.env.OK_SQLITE_NATIVE_ROOT ?? fileURLToPath(new URL('./sqlite-native/', import.meta.url))
  );
}
