import { define } from "rstack";

// The Vitest run used defaults (no setup files, no shared timeouts); keep that and skip sharedConfig.
define.test({ testEnvironment: "node" });
