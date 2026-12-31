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
  return usePluginRuntimeSelection(environmentId).contributions.filter(
    (contribution) => contribution.surface === surface,
  );
}

/**
 * Every contribution this environment serves, with whether that list answers for the current
 * connection and selection: `loading` until it does, `disconnected` without a connection.
 */
export function usePluginRuntimeSelection(environmentId: EnvironmentId): {
  readonly status: "loading" | "disconnected" | "read";
  readonly contributions: ReadonlyArray<PluginRuntimeContribution>;
} {
  const connection = usePreparedConnection(environmentId);
  const httpBaseUrl = Option.isSome(connection) ? connection.value.httpBaseUrl : null;
  // A changed plugin selection reaches clients as new config, so read the selection again then.
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const [read, setRead] = useState<{
    readonly key: unknown;
    readonly url: string | null;
    readonly contributions: ReadonlyArray<PluginRuntimeContribution>;
  }>({ key: null, url: null, contributions: NONE });
  const key = config?.featurePlugins;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the server's public plugin selection over HTTP
  useEffect(() => {
    if (httpBaseUrl === null) return;
    const controller = new AbortController();
    readPluginRuntimeContributions(httpBaseUrl, controller.signal).then(
      (contributions) => {
        if (!controller.signal.aborted) setRead({ key, url: httpBaseUrl, contributions });
      },
      () => {
        if (!controller.signal.aborted) setRead({ key, url: httpBaseUrl, contributions: NONE });
      },
    );
    return () => controller.abort();
  }, [httpBaseUrl, key]);
  // Lists keep showing the last read while a new one loads; a single lookup waits for it.
  const status =
    httpBaseUrl === null
      ? "disconnected"
      : read.key !== key || read.url !== httpBaseUrl
        ? "loading"
        : "read";
  return { status, contributions: read.contributions };
}
