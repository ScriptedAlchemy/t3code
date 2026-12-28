import { define } from "rstack";
import { sharedConfig } from "../rstack.shared.ts";

define.extends([sharedConfig]);

// The feature types are generated in a setup hook. That takes 45 to 60 seconds on a busy CI machine.
define.test({ hookTimeout: 120_000 });
