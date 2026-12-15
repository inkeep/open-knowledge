import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from '@tanstack/react-router';
import { expect, test } from 'vitest';
import { openBrainSettingsFor } from './brain-switch';

function routerAt(address: string) {
  const root = createRootRoute();
  const router = createRouter({
    routeTree: root.addChildren([createRoute({ getParentRoute: () => root, path: '$' })]),
    history: createMemoryHistory({ initialEntries: [address] }),
    trailingSlash: 'preserve',
  });
  return router;
}

function shown(router: ReturnType<typeof routerAt>): string {
  const { pathname, searchStr, hash } = router.state.location;
  return `${pathname}${searchStr}${hash === '' ? '' : `#${hash}`}`;
}

test('settings for the brain on screen open over the note it shows, as an entry Close can go back from', async () => {
  const router = routerAt('/this-device/atlas/#/notes');
  await router.load();

  await openBrainSettingsFor(
    router,
    { workspace: 'this-device', brain: 'atlas', name: 'Atlas', refreshBrains: () => undefined },
    'preferences',
  );

  expect(shown(router)).toBe('/this-device/atlas/?settings=preferences#/notes');
  expect(router.history.location.state.brainSettingsOpenedHere).toBe(true);
});
