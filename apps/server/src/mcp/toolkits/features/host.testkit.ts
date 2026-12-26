import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as DomainCommit from "../../../plugins/DomainCommit.ts";
import * as DomainRegistry from "../../../plugins/DomainRegistry.ts";
import * as DomainStore from "../../../plugins/DomainStore.ts";

export const layerCommits = (host: ExecutionEnvironmentDescriptor) =>
  DomainCommit.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        DomainRegistry.layer,
        DomainStore.layer,
        Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
          getEnvironmentId: Effect.succeed(host.environmentId),
        }),
      ),
    ),
  );
