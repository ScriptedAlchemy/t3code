import * as NodeWorkerThreads from "node:worker_threads";

import { hasLegacyIndexFiles, removeLegacyIndexFromCheckout } from "./codeIndexLocks.ts";
import {
  buildIndexInWorker,
  inspectCodeInWorker,
  type CodeIndexBuildInput,
  type CodeIntelligenceWorkerInput,
} from "./codeIntelligenceWorker.ts";

export type CodeIntelligenceCommand =
  | { readonly type: "legacy"; readonly paths: ReadonlyArray<string> }
  | { readonly type: "query"; readonly input: CodeIntelligenceWorkerInput }
  | { readonly type: "build"; readonly input: CodeIndexBuildInput };

const port = NodeWorkerThreads.parentPort;
if (port !== null) {
  port.once("message", (command: CodeIntelligenceCommand) => {
    if (command.type === "legacy") {
      let found = false;
      const remaining: string[] = [];
      for (const path of command.paths) {
        if (!hasLegacyIndexFiles(path)) continue;
        found = true;
        try {
          removeLegacyIndexFromCheckout(path);
        } catch {
          // Reported below, as is a removal another build's lock deferred.
        }
        if (hasLegacyIndexFiles(path)) remaining.push(path);
      }
      port.postMessage({ legacy: { found, remaining } });
      port.close();
      return;
    }
    const run =
      command.type === "query"
        ? inspectCodeInWorker(command.input).then((result) => ({ result }))
        : buildIndexInWorker(command.input, (progress) => {
            port.postMessage({ progress });
          }).then((built) => ({ built }));
    void run
      .then(
        (reply) => port.postMessage(reply),
        (error: unknown) =>
          port.postMessage({
            error: error instanceof Error ? error.message : "code graph analysis failed",
          }),
      )
      .finally(() => port.close());
  });
}
