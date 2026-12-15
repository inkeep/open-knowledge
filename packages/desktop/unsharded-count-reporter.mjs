export default class UnshardedCountReporter {
  printsToStdio() {
    return false;
  }

  preprocess({ config, suite }) {
    if (config.shard) config.metadata.unshardedTestCount = suite.allTests().length;
  }
}
