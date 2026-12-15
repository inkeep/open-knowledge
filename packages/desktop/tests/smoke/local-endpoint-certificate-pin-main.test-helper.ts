import { app, BrowserWindow, session } from 'electron';
import { installLocalEndpointCertificatePin } from '../../src/main/local-endpoint-certificate-pin.ts';
import { PIN_LAUNCH_ENV } from './local-endpoint-certificate-pin-launch.test-helper.ts';

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') {
    throw new Error(`The certificate pin launch needs ${name}.`);
  }
  return value;
}

const fingerprint256 = requiredEnv(PIN_LAUNCH_ENV.deliveredFingerprint);
app.setPath('userData', requiredEnv(PIN_LAUNCH_ENV.userData));

void app.whenReady().then(async () => {
  const pinned = session.fromPartition('persist:local-endpoint-certificate-pin');
  installLocalEndpointCertificatePin(pinned, () => ({ fingerprint256 }));
  const window = new BrowserWindow({ show: false, webPreferences: { session: pinned } });
  await window.loadURL('about:blank');
});
