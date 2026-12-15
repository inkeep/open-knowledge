export const ROUND_READS = {
  test: './e2e-stop-rules.test.ts',
  reads: 'the app package.json and the predev prerequisites script it runs',
  include: [
    'packages/app/package.json',
    'packages/app/scripts/build-prerequisites-unless-turbo.sh',
  ],
};
