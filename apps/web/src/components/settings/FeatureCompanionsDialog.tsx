import { useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  FeatureCompanionManagementError,
  type EnvironmentId,
  type FeatureCompanionManagementInput,
  type FeatureCompanionManagementResult,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { T, useGT, Var } from "gt-react";
import { useState } from "react";

import { requestConfirmDialog } from "../../confirmDialog";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { SettingsRow, SettingsSection } from "./settingsLayout";

const isManagementError = Schema.is(FeatureCompanionManagementError);

type Dependent = NonNullable<FeatureCompanionManagementResult["dependents"]>[number];

function DependentStatus({
  companionPluginId,
  state,
}: Pick<Dependent, "companionPluginId" | "state">) {
  switch (state) {
    case "ready":
      return (
        <T>
          Companion <Var>{companionPluginId}</Var> is set up and verified.
        </T>
      );
    case "missing":
      return (
        <T>
          Needs the companion <Var>{companionPluginId}</Var>. Enable it if it is listed above, or
          run <code>t3 plugins feature companion</code> on this host.
        </T>
      );
    case "invalid":
      return (
        <T>
          Its companion is damaged or missing files. To repair it, run{" "}
          <code>t3 plugins feature companion</code> on this host.
        </T>
      );
    case "override":
      return <T>Uses the companion chosen when T3 Code was started on this host.</T>;
    case "partial-override":
      return (
        <T>
          Only some of its companion’s environment variables are set on this host. Set all of them
          or none, then restart T3 Code.
        </T>
      );
  }
}

export function FeatureCompanionsDialog({
  environmentId,
  environmentLabel,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
}) {
  const gt = useGT();
  const command = serverEnvironment.manageFeatureCompanions;
  const canManage = useAtomValue(command.permissionAtom(environmentId));
  const manage = useAtomCommand(command, { reportFailure: false });
  const [open, setOpen] = useState(false);
  const [saved, setSaved] = useState<FeatureCompanionManagementResult>();
  const [pending, setPending] = useState<FeatureCompanionManagementInput["action"]>();
  const [error, setError] = useState<string>();
  const [changed, setChanged] = useState(false);

  if (!canManage) return null;

  const run = async (input: FeatureCompanionManagementInput) => {
    if (pending) return;
    setPending(input.action);
    setError(undefined);
    const result = await manage({ environmentId, input });
    setPending(undefined);
    if (result._tag === "Failure") {
      const cause = squashAtomCommandFailure(result);
      const fallback =
        input.action === "status"
          ? gt`Could not read feature companions.`
          : gt`Could not change feature companions.`;
      setError(isManagementError(cause) ? cause.message : fallback);
      return;
    }
    setSaved(result.value);
    if (input.action !== "status") setChanged(true);
  };

  const uninstall = async (pluginId: string) => {
    const confirmed = await (requestConfirmDialog(
      gt`Uninstall ${{ pluginId }} from ${{ environmentLabel }}? Its files are deleted and rollback cannot restore it. Saved feature data stays.`,
      { variant: "destructive" },
    ) ?? false);
    if (confirmed) await run({ action: "uninstall", pluginId });
  };

  const busy = pending !== undefined;
  const readOnly = busy || saved?.overridden === true;
  return (
    <SettingsSection id="feature-companions" title={gt`Feature companions`}>
      <SettingsRow
        title={gt`Host releases`}
        description={gt`Enable, disable, uninstall, or roll back verified companions on this environment.`}
      >
        <Button
          size="xs"
          variant="outline"
          disabled={busy}
          onClick={() => {
            setOpen(true);
            setSaved(undefined);
            void run({ action: "status" });
          }}
        >
          <T>Manage companions</T>
        </Button>
      </SettingsRow>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogPopup className="max-w-lg">
          <DialogHeader>
            <DialogTitle>
              <T>Feature companions</T>
            </DialogTitle>
            <DialogDescription>
              <T>
                <Var>{environmentLabel}</Var> verifies and installs the releases its operator
                approves.
              </T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="grid gap-3">
              {error && (
                <p role="alert" className="text-sm text-destructive">
                  {error}
                </p>
              )}
              {pending === "status" && (
                <p role="status">
                  <T>Loading…</T>
                </p>
              )}
              {saved && (
                <>
                  {saved.releases.length === 0 && (
                    <p className="text-sm text-muted-foreground">
                      <T>No approved companion releases are listed on this host.</T>
                    </p>
                  )}
                  {saved.releases.length > 0 && (
                    <ul className="divide-y rounded-lg border px-3">
                      {saved.releases.map(({ title, manifestSha256 }) => (
                        <li
                          key={manifestSha256}
                          className="flex items-center justify-between gap-3 py-2.5 text-sm"
                        >
                          <span className="break-words font-medium">{title}</span>
                          <Button
                            size="xs"
                            variant="outline"
                            disabled={
                              readOnly ||
                              saved.companions.some(
                                (companion) =>
                                  companion.manifestSha256 === manifestSha256 && companion.enabled,
                              )
                            }
                            onClick={() => void run({ action: "enable", manifestSha256 })}
                          >
                            <T>Enable</T>
                          </Button>
                        </li>
                      ))}
                    </ul>
                  )}
                  {saved.companions.length > 0 && (
                    <ul className="divide-y rounded-lg border px-3">
                      {saved.companions.map(({ pluginId, releaseId, enabled, unavailable }) => (
                        <li
                          key={pluginId}
                          className="flex items-center justify-between gap-3 py-2.5 text-sm"
                        >
                          <div className="min-w-0 break-all">
                            <p className="font-medium">{pluginId}</p>
                            <p className="text-xs text-muted-foreground">{releaseId}</p>
                            {unavailable && (
                              <Badge variant="error">
                                <T>Unavailable</T>
                              </Badge>
                            )}
                          </div>
                          <div className="flex shrink-0 items-center gap-2">
                            {enabled || unavailable ? (
                              <Button
                                size="xs"
                                variant="outline"
                                disabled={readOnly}
                                onClick={() => void run({ action: "disable", pluginId })}
                              >
                                <T>Disable</T>
                              </Button>
                            ) : (
                              <Badge variant="outline">
                                <T>Disabled</T>
                              </Badge>
                            )}
                            {saved.canUninstall && (
                              <Button
                                size="xs"
                                variant="destructive-outline"
                                disabled={readOnly}
                                onClick={() => void uninstall(pluginId)}
                              >
                                <T>Uninstall</T>
                              </Button>
                            )}
                          </div>
                        </li>
                      ))}
                    </ul>
                  )}
                  {saved.dependents && saved.dependents.length > 0 && (
                    <ul className="divide-y rounded-lg border px-3">
                      {saved.dependents.map((dependent) => (
                        <li key={dependent.pluginId} className="py-2.5 text-sm">
                          <p className="break-all font-medium">{dependent.pluginId}</p>
                          <p className="break-words text-xs text-muted-foreground">
                            <DependentStatus {...dependent} />
                          </p>
                        </li>
                      ))}
                    </ul>
                  )}
                  {saved.overridden ? (
                    <p role="status" className="text-sm text-muted-foreground">
                      <T>The host overrides its saved feature selection.</T>
                    </p>
                  ) : changed ? (
                    <p role="status" className="text-sm text-muted-foreground">
                      <T>
                        Saved. Restart T3 Code on <Var>{environmentLabel}</Var> and reload the
                        browser to apply changes.
                      </T>
                    </p>
                  ) : null}
                </>
              )}
              {pending && pending !== "status" && (
                <p role="status">
                  <T>Saving…</T>
                </p>
              )}
            </div>
          </DialogPanel>
          <DialogFooter variant="bare">
            {saved?.canRollback && (
              <Button
                variant="outline"
                disabled={readOnly}
                onClick={() => void run({ action: "rollback" })}
              >
                <T>Roll back feature selection</T>
              </Button>
            )}
            <Button variant="outline" onClick={() => setOpen(false)}>
              <T>Done</T>
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </SettingsSection>
  );
}
