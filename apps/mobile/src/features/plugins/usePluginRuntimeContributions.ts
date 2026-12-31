import {
  readPluginRuntimeContributions,
  type PluginRuntimeContribution,
} from "@t3tools/client-runtime/pluginRuntime/contributions";
import type { PluginRuntimeSurface } from "@t3tools/client-runtime/pluginRuntime/protocol";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useAtomValue } from "@effect/atom-react";
import * as Option from "effect/Option";
import { useEffect, useState } from "react";

import { serverEnvironment } from "../../state/server";
import { usePreparedConnection } from "../../state/session";

const NONE: ReadonlyArray<PluginRuntimeContribution> = [];

/** The installed browser contributions this environment serves for one surface. */
export function usePluginRuntimeContributions(
  environmentId: EnvironmentId,
  surface: PluginRuntimeSurface,
): ReadonlyArray<PluginRuntimeContribution> {
  const connection = usePreparedConnection(environmentId);
  const httpBaseUrl = Option.isSome(connection) ? connection.value.httpBaseUrl : null;
  // A changed plugin selection reaches clients as new config, so read the selection again then.
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const [read, setRead] = useState<{
    readonly key: unknown;
    readonly contributions: ReadonlyArray<PluginRuntimeContribution>;
  }>({ key: null, contributions: NONE });
  const key = config?.featurePlugins;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the server's public plugin selection over HTTP
  useEffect(() => {
    if (httpBaseUrl === null) return;
    const controller = new AbortController();
    readPluginRuntimeContributions(httpBaseUrl, controller.signal).then(
      (contributions) => {
        if (!controller.signal.aborted) setRead({ key, contributions });
      },
      () => {
        if (!controller.signal.aborted) setRead({ key, contributions: NONE });
      },
    );
    return () => controller.abort();
  }, [httpBaseUrl, key]);
  return read.contributions.filter((contribution) => contribution.surface === surface);
}
