import { createDeviceSettingsFixture } from './device-settings-fixture.test-helper';

export async function createSlidevSettingFixture(initial = false) {
  const device = createDeviceSettingsFixture();
  async function set(value: boolean) {
    await device.settings.update({ set: { 'slides.enabled': value } });
    device.endpoint.sendEvent('settings');
  }
  if (initial) await set(true);
  return { client: device.client, endpoint: device.endpoint, set, Wrapper: device.Wrapper };
}
