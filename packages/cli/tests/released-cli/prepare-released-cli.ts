import { prepareReleasedClis, RELEASED_CLI_SETUP_DEADLINE_MS } from './released-cli.test-helper.ts';

try {
  const configuredDeadline = process.env.OK_RELEASED_CLI_SETUP_DEADLINE_MS;
  if (configuredDeadline === undefined) {
    await prepareReleasedClis();
  } else {
    const deadlineMs = Number(configuredDeadline);
    if (
      !Number.isFinite(deadlineMs) ||
      deadlineMs <= 0 ||
      deadlineMs > RELEASED_CLI_SETUP_DEADLINE_MS
    ) {
      throw new Error(
        `OK_RELEASED_CLI_SETUP_DEADLINE_MS must be between 1 and ${RELEASED_CLI_SETUP_DEADLINE_MS}`,
      );
    }
    await prepareReleasedClis(deadlineMs);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
