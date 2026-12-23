import { defineConfig } from "vite-plus";

export default defineConfig({
  run: {
    tasks: {
      test: {
        command: "rs test run",
        cache: {
          input: [
            { auto: true },
            "!**/node_modules/.cache/rstest/**",
            "!**/node_modules/.cache/.rstest-results/**",
          ],
          output: [],
        },
      },
    },
  },
});
