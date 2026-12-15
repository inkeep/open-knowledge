import { beforeAll, describe, expect, test } from 'vitest';
import { commands } from 'vitest/browser';
import type { BrowserFixtureRun } from '../../../tests/foundation/browser-fixture-run';
import { NESTED_RUN_TIMEOUT_MS } from '../../../tests/foundation/nested-run-budget';

const UNANSWERED = 'public-api-unanswered.fixture.ts';
const ANSWERED = 'public-api-answered.fixture.ts';
const CLEANUP = 'public-api-cleanup.fixture.ts';
const UNAWAITED = 'public-api-unawaited.fixture.ts';
const UNLOADABLE = 'public-api-contract-unloadable.fixture.ts';

const NO_FAKE_ANSWERS =
  'which no installed fake of the public API answers, so each got 501 and none reached the network.';

const HOW_TO_ANSWER =
  "Answer each operation in the test that makes it: install the public API fake that serves it (installSettingsApi, with installNotificationsApi called before it for the notification reads), add the operation to the settings fake in settings-api.test-helper.ts, or answer it from renderCloudWebAt's unrouted callback or the test's own fetch stub.";

const OUTSIDE_HOST_REQUESTED =
  'Error: The browser tier reaches only loopback hosts, and this test requested https://network-guard.example/data.json. Fake the dependency at its seam, or serve it from the test server.';

function failedWhileRunning(requests: string): string {
  return `Error: While this test ran, the page requested ${requests}, ${NO_FAKE_ANSWERS} Each request came from this test or from work that an earlier test in this file left running, such as a timer or a read that outlived that test. ${HOW_TO_ANSWER}`;
}

function contractDidNotLoad(when: string): string {
  return `${when} the page requested a path with /v1/ in it, and the check could not load the public API contract to tell whether it is an operation, so the request failed with this error: Error: the contract module did not load`;
}

let run: BrowserFixtureRun;

function nestedOutput(): string {
  return `${run.stdout}\n${run.stderr}`;
}

function outcome(fixture: string) {
  const file = run.files?.find((entry) => entry.file === fixture);
  return {
    status: file?.status,
    message: file?.message.split('\n')[0],
    tests: file?.tests.map(({ title, status, failureMessages }) => ({
      title,
      status,
      failures: failureMessages.map((message) => message.split('\n')[0]).toSorted(),
    })),
  };
}

describe('public API requests in browser tests, each side a nested controlled run', () => {
  beforeAll(async () => {
    run = await commands.runBrowserFixture({
      files: [UNANSWERED, ANSWERED, CLEANUP, UNAWAITED, UNLOADABLE],
    });
  }, NESTED_RUN_TIMEOUT_MS);

  test('a request no installed fake answers fails the test that makes it, with or without a fake, whichever fake hands it on, wherever that fake was installed and even after the test removed its fakes mid-test, and one made outside any test fails the file without blaming the test before it', () => {
    expect(outcome(UNANSWERED), nestedOutput()).toEqual({
      status: 'failed',
      message: `Outside any test, the page requested GET /v1/me/notifications (me_notifications_list) 2 times, GET /brains/prj_handbook/v1/brains/local/comments (brains_comments_list), ${NO_FAKE_ANSWERS} Each request came from a beforeAll or afterAll hook, or from work that a finished test left running. ${HOW_TO_ANSWER}`,
      tests: [
        {
          title:
            'requests an operation that the notifications fake, installed alone, hands on and no fake answers',
          status: 'failed',
          failures: [failedWhileRunning('GET /v1/me/sessions (me_sessions_list)')],
        },
        {
          title:
            'requests a public API operation with no fake installed, after a test removed its stubs',
          status: 'failed',
          failures: [failedWhileRunning('GET /v1/me/notifications (me_notifications_list)')],
        },
        {
          title: 'requests a public API operation in its body after removing its fakes mid-test',
          status: 'failed',
          failures: [failedWhileRunning('GET /v1/me/notifications (me_notifications_list)')],
        },
        {
          title: 'requests public API operations that no installed fake answers',
          status: 'failed',
          failures: [
            failedWhileRunning(
              'GET /v1/me/notifications (me_notifications_list), GET /brains/prj_handbook/v1/brains/local/comments (brains_comments_list)',
            ),
          ],
        },
        {
          title: 'makes a public API request in its own onTestFinished',
          status: 'failed',
          failures: [failedWhileRunning('GET /v1/me/notifications (me_notifications_list)')],
        },
        {
          title:
            'runs after that test and leaves work running that requests the public API once the test is over',
          status: 'passed',
          failures: [],
        },
        {
          title: 'runs after the requests made outside any test, and removes its stubs',
          status: 'passed',
          failures: [],
        },
        {
          title: 'requests an operation that the fake installed in beforeAll does not answer',
          status: 'failed',
          failures: [failedWhileRunning('GET /v1/me/notifications (me_notifications_list)')],
        },
        {
          title:
            'requests, in a later test of its group, an operation that the fake installed in beforeAll answers',
          status: 'passed',
          failures: [],
        },
      ],
    });
  });

  test("requests a fake or the test's own stub answers, loopback requests outside the public API, requests a test's teardown makes after its stubs were removed and an aborted request pass", () => {
    expect(outcome(ANSWERED), nestedOutput()).toEqual({
      status: 'passed',
      message: '',
      tests: [
        {
          title: 'a public API operation the settings fake answers',
          status: 'passed',
          failures: [],
        },
        {
          title: 'a public API operation another fake answers beneath the settings fake',
          status: 'passed',
          failures: [],
        },
        {
          title:
            "a public API operation the test's own fetch stub answers beneath the settings fake",
          status: 'passed',
          failures: [],
        },
        {
          title: 'loopback requests that are not operations of the public API',
          status: 'passed',
          failures: [],
        },
        {
          title:
            'the server reads every open brain makes, with no fake installed, are refused, not counted',
          status: 'passed',
          failures: [],
        },
        {
          title:
            'a public API request made in its own onTestFinished, after its teardown removed its fakes, is refused, not counted',
          status: 'passed',
          failures: [],
        },
        {
          title: 'a public API request its teardown makes after that is refused, not counted',
          status: 'passed',
          failures: [],
        },
        {
          title:
            'a public API request whose signal was already aborted is left to the browser, which sends nothing',
          status: 'passed',
          failures: [],
        },
      ],
    });
  });

  test('a test the check fails is cleaned up like any other: it is charged with its own outside request, and the test after it finds nothing it left and passes', () => {
    expect(outcome(CLEANUP), nestedOutput()).toEqual({
      status: 'failed',
      message: '',
      tests: [
        {
          title:
            'renders, opens a database and requests an outside host, then leaves a public API request unanswered',
          status: 'failed',
          failures: [
            OUTSIDE_HOST_REQUESTED,
            failedWhileRunning('GET /v1/me/notifications (me_notifications_list)'),
          ],
        },
        {
          title: 'runs after it and finds nothing that test left',
          status: 'passed',
          failures: [],
        },
      ],
    });
  });

  test('a request the test made and did not wait for counts for it, even while the check is still telling which operation it is', () => {
    expect(outcome(UNAWAITED), nestedOutput()).toEqual({
      status: 'failed',
      message: '',
      tests: [
        {
          title: 'ends while the first public API request of its file is still on its way',
          status: 'failed',
          failures: [failedWhileRunning('GET /v1/me/notifications (me_notifications_list)')],
        },
        {
          title: 'runs after that test',
          status: 'passed',
          failures: [],
        },
      ],
    });
  });

  test('when the contract fails to load, each request that needed it fails the test that made it, or the file for one made outside any test, even after the failure was already settled', () => {
    expect(outcome(UNLOADABLE), nestedOutput()).toEqual({
      status: 'failed',
      message: contractDidNotLoad('Outside any test,'),
      tests: [
        {
          title:
            'requests a public API operation, ignores the failure, and ends after the contract failed to load',
          status: 'failed',
          failures: [`Error: ${contractDidNotLoad('While this test ran,')}`],
        },
        {
          title: 'makes no public API request',
          status: 'passed',
          failures: [],
        },
      ],
    });
  });
});
