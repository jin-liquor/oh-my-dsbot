import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Several suites create real git repositories and serialize state writes.
    // Under a Windows worker pool the default 5 s cap measures scheduler
    // contention rather than the behavior under test, so give those suites
    // room while keeping a bound that still fails a genuine hang.
    testTimeout: 20_000,
    hookTimeout: 20_000,
    exclude: [
      "**/node_modules/**",
      "**/dist/**",
      "**/.oh-my-team/**",
      "**/.opencode-team/**",
      // packages/dsh ships plain ESM modules verified by `node --test`; its
      // node:test imports are not vitest tests, so vitest cannot collect them.
      "packages/dsh/**",
    ],
  },
});
