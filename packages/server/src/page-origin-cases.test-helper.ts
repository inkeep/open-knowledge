export const APP_PAGE_ORIGIN = 'ok-app://localhost';

export const REFUSED_PAGE_ORIGINS: readonly string[] = [
  'ok-app://evil',
  'ok-app://localhost:8080',
  'tauri://localhost',
  'capacitor://127.0.0.1',
  'null',
  'file://',
  'file://127.0.0.1',
  'https://example.com',
];

export const OTHER_PORT_PAGE_ORIGINS: readonly string[] = [
  'http://localhost:5173',
  'http://127.0.0.1:4100',
  'https://[::1]:8443',
];

export function ownPageOrigins(port: number): readonly string[] {
  return [`http://127.0.0.1:${port}`, `http://localhost:${port}`];
}
