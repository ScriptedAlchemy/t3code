import { define } from "rstack";

// The Vitest run used only this include, with no setup files or shared timeouts; keep that and skip sharedConfig.
define.test({ testEnvironment: "node", include: ["src/**/*.test.ts"] });
