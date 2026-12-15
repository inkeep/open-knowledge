import { setupSlideAdmissionHost } from '../../utility/slide-admission-host.ts';

setupSlideAdmissionHost({
  on: (_event, handler) => process.on('message', (data) => handler({ data })),
  postMessage: (value) => process.send?.(value),
});
