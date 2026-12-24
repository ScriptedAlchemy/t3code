import { define } from "rstack";

// These tests need no setup files or longer timeouts, so they skip sharedConfig.
define.test({ testEnvironment: "node" });
