import { useAtomValue } from "@effect/atom-react";
import {
  NATIVE_INPUT_COPY,
  nativeInputAllowUnder,
  nativeInputPermissionsNote,
} from "@t3tools/client-runtime/pluginCatalog/nativeInputAccess";
import {
  nativeInputCanWiden,
  nativeInputPermissions,
  type NativeInputPluginState,
} from "@t3tools/client-runtime/pluginCatalog/nativeInputAccessRules";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { AuthNativeInputScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  NativeInputAccessError,
  type NativeInputAccessAction,
  type NativeInputAccessStatus,
} from "@t3tools/contracts/nativeInputAccess";
import * as Schema from "effect/Schema";
import { T, useGT, useMessages, Var } from "gt-react";
import { useState } from "react";

import { useEnvironmentScope } from "../../state/session";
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
import { Radio, RadioGroup } from "../ui/radio-group";
import { SettingsRow, SettingsSection } from "./settingsLayout";

export type { NativeInputPluginState };

const isAccessError = Schema.is(NativeInputAccessError);

/** Computer Use access on one environment, on the page of a plugin that declares native input. */
export function NativeInputAccessSettings({
  environmentId,
  environmentLabel,
  pluginId,
  title,
  plugin,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly pluginId: string;
  /** What the catalog calls the plugin. */
  readonly title: string;
  /** Absent for a server that can't list its plugins. */
  readonly plugin: NativeInputPluginState | undefined;
}) {
  const gt = useGT();
  const command = serverEnvironment.manageNativeInputAccess;
  const canManage = useAtomValue(command.permissionAtom(environmentId));
  const canGrant = useEnvironmentScope(environmentId, AuthNativeInputScope);
  const manage = useAtomCommand(command, { reportFailure: false });
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<NativeInputAccessStatus>();
  const [pending, setPending] = useState<NativeInputAccessAction["action"]>();
  const [error, setError] = useState<string>();

  if (!canManage) return null;

  const run = async (input: NativeInputAccessAction) => {
    if (pending) return;
    setPending(input.action);
    const result = await manage({ environmentId, input: { ...input, pluginId } });
    if (result._tag === "Failure") {
      const cause = squashAtomCommandFailure(result);
      setError(isAccessError(cause) ? cause.message : gt`Could not update Computer Use access.`);
      // Refresh the enforced level without clearing the failed mutation's warning.
      if (input.action !== "status") {
        const refresh = await manage({ environmentId, input: { action: "status", pluginId } });
        setStatus(refresh._tag === "Success" ? refresh.value : undefined);
      }
    } else {
      setStatus(result.value);
      setError(undefined);
    }
    setPending(undefined);
  };

  const busy = pending !== undefined;
  return (
    <SettingsSection id="native-input-access" title={title}>
      <SettingsRow
        title={gt`Computer Use access`}
        description={gt`Let agents observe and click Mac app windows on this environment.`}
        control={
          <Button
            size="xs"
            variant="outline"
            disabled={busy}
            onClick={() => {
              setOpen(true);
              setStatus(undefined);
              void run({ action: "status" });
            }}
          >
            <T>Manage access</T>
          </Button>
        }
      />
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogPopup className="max-w-lg">
          <DialogHeader>
            <DialogTitle>
              <T>
                <Var>{title}</Var> on <Var>{environmentLabel}</Var>
              </T>
            </DialogTitle>
            <DialogDescription>
              <T>
                Agents use <Var>{title}</Var> through T3 Code on the Mac that runs their threads.
                You choose access once for that Mac and your macOS user.
              </T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="grid gap-4 text-sm">
              {error && !status?.pendingRestriction && (
                <p role="alert" className="text-destructive">
                  {error}
                </p>
              )}
              {error && !status && !busy && (
                <Button variant="outline" onClick={() => void run({ action: "status" })}>
                  <T>Recheck</T>
                </Button>
              )}
              {pending === "status" && !status && (
                <p role="status">
                  <T>Loading…</T>
                </p>
              )}
              {status && (
                <NativeInputAccessDetails
                  canGrant={canGrant}
                  status={status}
                  title={title}
                  plugin={plugin}
                  busy={busy}
                  onRun={(input) => void run(input)}
                />
              )}
              {pending && pending !== "status" && (
                <p role="status">
                  <T>Saving…</T>
                </p>
              )}
            </div>
          </DialogPanel>
          <DialogFooter variant="bare">
            <Button variant="outline" onClick={() => setOpen(false)}>
              <T>Done</T>
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </SettingsSection>
  );
}

/** The access and macOS sections, for one status the server reported. */
export function NativeInputAccessDetails({
  canGrant,
  status,
  title,
  plugin,
  busy,
  onRun,
}: {
  readonly canGrant: boolean;
  readonly status: NativeInputAccessStatus;
  /** What the catalog calls the plugin. */
  readonly title: string;
  readonly plugin?: NativeInputPluginState | undefined;
  readonly busy: boolean;
  readonly onRun: (input: NativeInputAccessAction) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const host = status.executionHost;
  const access = status.access;
  const canWiden = nativeInputCanWiden(canGrant, status, plugin);
  const permissions = nativeInputPermissions(status, plugin);
  const note = nativeInputPermissionsNote(permissions, title);
  return (
    <>
      {status.pendingRestriction && (
        <div className="grid gap-2" role="alert">
          <p className="text-destructive">
            <T>
              The restriction is active, but could not be saved. Retry before restarting T3 Code.
            </T>
          </p>
          <Button
            variant="outline"
            disabled={busy}
            onClick={() =>
              onRun(
                status.pendingRestriction === "observe"
                  ? { action: "set-level", level: "observe" }
                  : { action: "revoke" },
              )
            }
          >
            <T>Retry save</T>
          </Button>
        </div>
      )}
      {!host && (
        <p className="text-muted-foreground">
          <T>
            <Var>{title}</Var> needs this environment to run on a Mac with a signed-in user.
          </T>
        </p>
      )}
      {host && (
        <>
          <section className="grid gap-2" aria-labelledby="native-input-access-level">
            <div className="flex items-center justify-between gap-3">
              <h3 id="native-input-access-level" className="font-medium">
                <T>
                  Access on <Var>{host.name}</Var>
                </T>
              </h3>
              <Badge variant={status.access ? "success" : "outline"}>
                {status.access?.level === "full" ? (
                  <T>Full access</T>
                ) : status.access ? (
                  <T>Observe only</T>
                ) : (
                  <T>Off</T>
                )}
              </Badge>
            </div>
            {!canGrant && (
              <p className="text-muted-foreground">
                <T>
                  This connection has Change environment settings (settings:write). Full access also
                  requires Control native previews (native:input). macOS permissions are separate.
                </T>
              </p>
            )}
            {access ? (
              <>
                {canWiden ? (
                  <RadioGroup
                    aria-label={gt`Computer Use access level`}
                    disabled={busy}
                    value={access.level}
                    onValueChange={(level) =>
                      onRun(
                        level === "full"
                          ? {
                              action: "set-level",
                              level,
                              environmentId: host.environmentId,
                              executionHost: host.id,
                              grantId: access.id,
                            }
                          : { action: "set-level", level: "observe" },
                      )
                    }
                  >
                    <label className="flex cursor-pointer items-start gap-3 rounded-lg border px-3 py-2.5">
                      <Radio value="full" className="mt-0.5" />
                      <span>
                        <span className="block font-medium">
                          <T>Full access</T>
                        </span>
                        <span className="text-muted-foreground">
                          <T>Observe windows and click in them.</T>
                        </span>
                      </span>
                    </label>
                    <label className="flex cursor-pointer items-start gap-3 rounded-lg border px-3 py-2.5">
                      <Radio value="observe" className="mt-0.5" />
                      <span>
                        <span className="block font-medium">
                          <T>Observe only</T>
                        </span>
                        <span className="text-muted-foreground">
                          <T>Capture windows without clicking.</T>
                        </span>
                      </span>
                    </label>
                  </RadioGroup>
                ) : access.level === "full" ? (
                  <Button
                    variant="outline"
                    disabled={busy}
                    onClick={() => onRun({ action: "set-level", level: "observe" })}
                  >
                    <T>Observe only</T>
                  </Button>
                ) : null}
                <div>
                  <Button
                    size="xs"
                    variant="destructive-outline"
                    disabled={busy}
                    onClick={() => onRun({ action: "revoke" })}
                  >
                    <T>Turn off Computer Use access</T>
                  </Button>
                </div>
              </>
            ) : canWiden ? (
              <>
                <ul className="list-disc space-y-1 ps-5 text-muted-foreground">
                  <li>
                    <T>
                      Full access lets agents list apps and windows on <Var>{host.name}</Var>,
                      capture the window they choose and click in it.
                    </T>
                  </li>
                  <li>
                    <T>
                      It covers every thread on this Mac for your macOS user, and lasts until you
                      change it here. T3 Code does not ask again.
                    </T>
                  </li>
                  <li>
                    <T>
                      Thread permission modes, host policy and macOS privacy settings still apply.
                      Linked environments and other Macs get no access.
                    </T>
                  </li>
                </ul>
                <div>
                  <Button
                    size="sm"
                    disabled={busy}
                    onClick={() =>
                      onRun({
                        action: "enable",
                        environmentId: host.environmentId,
                        executionHost: host.id,
                      })
                    }
                  >
                    <T>
                      Turn on full access for <Var>{host.name}</Var>
                    </T>
                  </Button>
                </div>
              </>
            ) : null}
          </section>
          <section className="grid gap-2" aria-labelledby="native-input-macos-permissions">
            <div className="flex items-center justify-between gap-3">
              <h3 id="native-input-macos-permissions" className="font-medium">
                <T>macOS permissions</T>
              </h3>
              <Button
                size="xs"
                variant="outline"
                disabled={busy}
                onClick={() => onRun({ action: "status" })}
              >
                <T>Recheck</T>
              </Button>
            </div>
            {note ? (
              <p className="text-muted-foreground">{m(note)}</p>
            ) : permissions.kind === "missing" ? (
              <div className="grid gap-1.5 text-muted-foreground">
                <p>{m(nativeInputAllowUnder(host.name, title))}</p>
                <ul className="list-disc ps-5">
                  {permissions.screen && <li>{m(NATIVE_INPUT_COPY.screen)}</li>}
                  {permissions.input && <li>{m(NATIVE_INPUT_COPY.input)}</li>}
                </ul>
                <p>{m(NATIVE_INPUT_COPY.neverChanges)}</p>
              </div>
            ) : null}
          </section>
        </>
      )}
    </>
  );
}
