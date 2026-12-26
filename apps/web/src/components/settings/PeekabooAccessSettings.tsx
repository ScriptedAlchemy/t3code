import { useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { AuthNativeInputScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  PeekabooAccessError,
  type PeekabooAccessInput,
  type PeekabooAccessStatus,
} from "@t3tools/contracts/peekabooAccess";
import * as Schema from "effect/Schema";
import { T, useGT, Var } from "gt-react";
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

/** The saved plugin, which a running server follows only after a restart. */
export type PeekabooPluginState = "enabled" | "disabled" | "absent";

const isAccessError = Schema.is(PeekabooAccessError);

export function PeekabooAccessSettings({
  environmentId,
  environmentLabel,
  plugin,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  /** Absent for a server that can't list its plugins. */
  readonly plugin: PeekabooPluginState | undefined;
}) {
  const gt = useGT();
  const command = serverEnvironment.managePeekabooAccess;
  const canManage = useAtomValue(command.permissionAtom(environmentId));
  const canGrant = useEnvironmentScope(environmentId, AuthNativeInputScope);
  const manage = useAtomCommand(command, { reportFailure: false });
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<PeekabooAccessStatus>();
  const [pending, setPending] = useState<PeekabooAccessInput["action"]>();
  const [error, setError] = useState<string>();

  if (!canManage) return null;

  const run = async (input: PeekabooAccessInput) => {
    if (pending) return;
    setPending(input.action);
    const result = await manage({ environmentId, input });
    if (result._tag === "Failure") {
      const cause = squashAtomCommandFailure(result);
      setError(isAccessError(cause) ? cause.message : gt`Could not update Peekaboo access.`);
      // Refresh the enforced level without clearing the failed mutation's warning.
      if (input.action !== "status") {
        const refresh = await manage({ environmentId, input: { action: "status" } });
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
    // oxlint-disable-next-line t3code/no-untranslated-copy -- Product name.
    <SettingsSection id="peekaboo-access" title="Peekaboo">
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
                Peekaboo on <Var>{environmentLabel}</Var>
              </T>
            </DialogTitle>
            <DialogDescription>
              <T>
                Agents use Peekaboo through T3 Code on the Mac that runs their threads. You choose
                access once for that Mac and your macOS user.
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
                <PeekabooAccessDetails
                  canGrant={canGrant}
                  status={status}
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
export function PeekabooAccessDetails({
  canGrant,
  status,
  plugin,
  busy,
  onRun,
}: {
  readonly canGrant: boolean;
  readonly status: PeekabooAccessStatus;
  readonly plugin?: PeekabooPluginState | undefined;
  readonly busy: boolean;
  readonly onRun: (input: PeekabooAccessInput) => void;
}) {
  const gt = useGT();
  const unknownReason = (reason: string) => {
    switch (reason) {
      case "unsupported-host":
        return gt`Peekaboo runs only on macOS.`;
      case "peekaboo-not-installed":
        return gt`Install the Peekaboo CLI on this Mac, then recheck.`;
      case "peekaboo-bridge-unavailable":
        return gt`Open Peekaboo.app on this Mac and start its Bridge, then recheck.`;
      case "peekaboo-incompatible":
        return gt`This Peekaboo version is not supported.`;
      default:
        return gt`T3 Code could not read macOS permissions.`;
    }
  };

  const host = status.executionHost;
  const access = status.access;
  const running = status.companion === "installed" || status.companion === "unavailable";
  // Installing the plugin forgets earlier access, so access given without it would not last.
  const canWiden =
    canGrant &&
    !status.pendingRestriction &&
    status.companion !== "disabled" &&
    plugin !== "absent" &&
    plugin !== "disabled";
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
          <T>Peekaboo needs this environment to run on a Mac with a signed-in user.</T>
        </p>
      )}
      {host && (
        <>
          <section className="grid gap-2" aria-labelledby="peekaboo-access-level">
            <div className="flex items-center justify-between gap-3">
              <h3 id="peekaboo-access-level" className="font-medium">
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
                    aria-label={gt`Peekaboo access level`}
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
                    <T>Turn off Peekaboo access</T>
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
          <section className="grid gap-2" aria-labelledby="peekaboo-macos-permissions">
            <div className="flex items-center justify-between gap-3">
              <h3 id="peekaboo-macos-permissions" className="font-medium">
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
            {!running && plugin === "enabled" ? (
              <p className="text-muted-foreground">
                <T>Restart T3 Code to use the Peekaboo plugin.</T>
              </p>
            ) : plugin === "disabled" ||
              (status.companion === "disabled" && plugin !== "absent") ? (
              <p className="text-muted-foreground">
                <T>Enable the Peekaboo plugin and restart T3 Code to use it again.</T>
              </p>
            ) : !running || plugin === "absent" ? (
              <p className="text-muted-foreground">
                <T>Install and enable the Peekaboo plugin, then restart T3 Code.</T>
              </p>
            ) : status.companion === "unavailable" ||
              (status.os.state === "unknown" &&
                status.os.reason === "peekaboo-companion-unavailable") ? (
              <p className="text-muted-foreground">
                <T>
                  The Peekaboo plugin could not load. Check its installation and restart T3 Code.
                </T>
              </p>
            ) : status.os.state === "ready" ? (
              <p className="text-muted-foreground">
                <T>Peekaboo has the macOS permissions it needs.</T>
              </p>
            ) : status.os.state === "missing" ? (
              <div className="grid gap-1.5 text-muted-foreground">
                <p>
                  <T>
                    On <Var>{host.name}</Var>, open System Settings, then Privacy & Security, and
                    allow Peekaboo under:
                  </T>
                </p>
                <ul className="list-disc ps-5">
                  {status.os.permissions.includes("screen-recording") && (
                    <li>
                      <T>Screen Recording (Screen & System Audio Recording on macOS 15 or later)</T>
                    </li>
                  )}
                  {(status.os.permissions.includes("accessibility") ||
                    status.os.permissions.includes("event-synthesizing")) && (
                    <li>
                      <T>Accessibility (Device Control and Data Access on macOS 27 or later)</T>
                    </li>
                  )}
                </ul>
                <p>
                  <T>T3 Code never changes these settings. Recheck after you allow them.</T>
                </p>
              </div>
            ) : (
              <p className="text-muted-foreground">{unknownReason(status.os.reason)}</p>
            )}
          </section>
        </>
      )}
    </>
  );
}
