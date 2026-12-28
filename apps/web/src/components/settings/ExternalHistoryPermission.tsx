import { useAtomValue } from "@effect/atom-react";
import { externalHistoryUpdateNotice } from "@t3tools/client-runtime/externalHistory";
import { externalHistoryNeedsUpdate } from "@t3tools/client-runtime/pluginCatalog/screens";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import { useGT, useMessages } from "gt-react";
import { TriangleAlertIcon } from "lucide-react";
import { useState } from "react";

import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Alert, AlertDescription } from "../ui/alert";
import { Switch } from "../ui/switch";
import { SettingsRow, SettingsSection } from "./settingsLayout";

/** The host's own permission: the server refuses every search and read while it is off. */
export function ExternalHistoryPermission({
  environmentId,
}: {
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const m = useMessages();
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const canWrite = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const update = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (config?.environment.capabilities.externalHistory !== 1) return null;
  const policy = config.managedPolicy;
  const locked = isManagedSettingPath(policy, "externalHistory.enabled")
    ? gt`Managed by ${{ organization: policy?.organization }}.`
    : canWrite
      ? undefined
      : gt`This connection cannot change environment settings.`;
  const save = async (enabled: boolean) => {
    setPending(true);
    setError(null);
    const result = await update({
      environmentId,
      input: { patch: { externalHistory: { enabled } } },
    });
    setPending(false);
    if (result._tag === "Failure") setError(String(squashAtomCommandFailure(result)));
  };
  const label = gt`Allow external history search`;
  return (
    <>
      {externalHistoryNeedsUpdate(config) ? (
        <Alert variant="warning">
          <TriangleAlertIcon />
          <AlertDescription>{m(externalHistoryUpdateNotice)}</AlertDescription>
        </Alert>
      ) : null}
      <SettingsSection id="external-history-permission" title={gt`External history`}>
        <SettingsRow
          title={label}
          description={gt`Makes these sources available to this environment's connected clients and agents with thread access. Source files stay in their existing locations.`}
          status={
            error ? (
              <span role="alert" className="text-destructive">
                {error}
              </span>
            ) : null
          }
          managed={locked}
          control={
            <Switch
              aria-label={label}
              checked={config.settings.externalHistory.enabled}
              disabled={pending || locked !== undefined}
              onCheckedChange={(enabled) => void save(enabled)}
            />
          }
        />
      </SettingsSection>
    </>
  );
}
