import { useAtomValue } from "@effect/atom-react";
import {
  readPluginRuntimeContributions,
  type PluginRuntimeContribution,
} from "@t3tools/client-runtime/pluginRuntime/contributions";
import type { PluginRuntimeSurface } from "@t3tools/client-runtime/pluginRuntime/protocol";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import { useEffect, useState } from "react";

import { environmentSession, serverEnvironment } from "../../state/server.ts";

const NONE: ReadonlyArray<PluginRuntimeContribution> = [];

/** The installed browser contributions this environment serves for one surface. */
export function usePluginRuntimeContributions(
  environmentId: EnvironmentId,
  surface: PluginRuntimeSurface,
): ReadonlyArray<PluginRuntimeContribution> {
  const connection = Option.getOrNull(
    useAtomValue(environmentSession.preparedConnectionValueAtom(environmentId)),
  );
  const httpBaseUrl = connection?.httpBaseUrl ?? null;
  // A changed plugin selection reaches clients as new config, so read the selection again then.
  const key = useAtomValue(serverEnvironment.configValueAtom(environmentId))?.featurePlugins;
  const [read, setRead] = useState<{
    readonly key: unknown;
    readonly contributions: ReadonlyArray<PluginRuntimeContribution>;
  }>({ key: null, contributions: NONE });
  // Reads the server's public plugin selection over HTTP.
  useEffect(() => {
    if (httpBaseUrl === null) return;
    const controller = new AbortController();
    readPluginRuntimeContributions(httpBaseUrl, controller.signal).then(
      (next) => {
        if (!controller.signal.aborted) setRead({ key, contributions: next });
      },
      () => {
        if (!controller.signal.aborted) setRead({ key, contributions: NONE });
      },
    );
    return () => controller.abort();
  }, [httpBaseUrl, key]);
  return read.contributions.filter((contribution) => contribution.surface === surface);
}
