import { useAtomValue } from "@effect/atom-react";
import { browserNavigationPolicy } from "@t3tools/client-runtime/pluginRuntime/browser";
import {
  readSharedPluginRuntimeSelection,
  type PluginRuntimeContribution,
  type PluginRuntimeSelection,
} from "@t3tools/client-runtime/pluginRuntime/contributions";
import type { PluginRuntimeSurface } from "@t3tools/client-runtime/pluginRuntime/protocol";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import { useEffect, useState } from "react";

import { environmentSession, serverEnvironment } from "../../state/server.ts";

const NONE: ReadonlyArray<PluginRuntimeContribution> = [];
/** Until a selection is read, or when it cannot be, no address passes the deny rules. */
const UNREAD = browserNavigationPolicy(undefined);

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
  readonly navigation: PluginRuntimeSelection["navigation"];
} {
  const connection = Option.getOrNull(
    useAtomValue(environmentSession.preparedConnectionValueAtom(environmentId)),
  );
  const httpBaseUrl = connection?.httpBaseUrl ?? null;
  // A changed plugin selection reaches clients as new config, so read the selection again then.
  const key = useAtomValue(serverEnvironment.configValueAtom(environmentId))?.featurePlugins;
  const [read, setRead] = useState<{
    readonly key: unknown;
    readonly url: string | null;
    readonly contributions: ReadonlyArray<PluginRuntimeContribution>;
    readonly navigation: PluginRuntimeSelection["navigation"];
  }>({ key: null, url: null, contributions: NONE, navigation: UNREAD });
  // Reads the server's public plugin selection over HTTP.
  useEffect(() => {
    if (httpBaseUrl === null) return;
    let current = true;
    // Shared with every other view on this server, so one config change is one read.
    readSharedPluginRuntimeSelection(httpBaseUrl, key).then(
      ({ contributions, navigation }) => {
        if (current) setRead({ key, url: httpBaseUrl, contributions, navigation });
      },
      () => {
        if (current) setRead({ key, url: httpBaseUrl, contributions: NONE, navigation: UNREAD });
      },
    );
    return () => {
      current = false;
    };
  }, [httpBaseUrl, key]);
  // Lists keep showing the last read while a new one loads; a single lookup waits for it.
  const status =
    httpBaseUrl === null
      ? "disconnected"
      : read.key !== key || read.url !== httpBaseUrl
        ? "loading"
        : "read";
  // A stale read's rules may be another selection's, so none apply until the current one is read.
  return {
    status,
    contributions: read.contributions,
    navigation: status === "read" ? read.navigation : UNREAD,
  };
}
