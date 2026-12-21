import { useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  PeekabooAccessError,
  type EnvironmentId,
  type NativePreviewPermission,
  type PeekabooAccessInput,
  type PeekabooAccessLevel,
  type PeekabooAccessStatus,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { T, useGT, Var } from "gt-react";
import { useState } from "react";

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

const isAccessError = Schema.is(PeekabooAccessError);

export function PeekabooAccessSettings({
  environmentId,
  environmentLabel,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
}) {
  const gt = useGT();
  const command = serverEnvironment.managePeekabooAccess;
  const canManage = useAtomValue(command.permissionAtom(environmentId));
  const manage = useAtomCommand(command, { reportFailure: false });
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<PeekabooAccessStatus>();
  const [pending, setPending] = useState<PeekabooAccessInput["action"]>();
  const [error, setError] = useState<string>();

  if (!canManage) return null;

  const run = async (input: PeekabooAccessInput) => {
    if (pending) return;
    setPending(input.action);
    setError(undefined);
    const result = await manage({ environmentId, input });
    setPending(undefined);
    if (result._tag === "Failure") {
      const cause = squashAtomCommandFailure(result);
      setError(isAccessError(cause) ? cause.message : gt`Could not update Peekaboo access.`);
      // The server may have narrowed access before a failed save. Show what it enforces now.
      if (input.action !== "status") void run({ action: "status" });
      return;
    }
    setStatus(result.value);
  };

  const busy = pending !== undefined;
  return (
    // oxlint-disable-next-line t3code/no-untranslated-copy -- Product name.
    <SettingsSection id="peekaboo-access" title="Peekaboo">
      <SettingsRow
        title={gt`Computer Use access`}
        description={gt`Let agents observe and click Mac app windows on this environment.`}
      >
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
      </SettingsRow>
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
              {error && (
                <p role="alert" className="text-destructive">
                  {error}
                </p>
              )}
              {pending === "status" && !status && (
                <p role="status">
                  <T>Loading…</T>
                </p>
              )}
              {status && (
                <PeekabooAccessDetails
                  status={status}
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
  status,
  busy,
  onRun,
}: {
  readonly status: PeekabooAccessStatus;
  readonly busy: boolean;
  readonly onRun: (input: PeekabooAccessInput) => void;
}) {
  const gt = useGT();
  const permissionName = (permission: NativePreviewPermission) =>
    permission === "screen-recording"
      ? gt`Screen Recording`
      : permission === "accessibility"
        ? gt`Accessibility`
        : gt`Event Synthesizing`;
  const unknownReason = (reason: string) => {
    switch (reason) {
      case "unsupported-host":
        return gt`Peekaboo runs only on macOS.`;
      case "peekaboo-not-installed":
        return gt`Peekaboo is not installed on this Mac. Enable its companion under Feature companions and install Peekaboo.app.`;
      case "peekaboo-bridge-unavailable":
        return gt`Open Peekaboo.app on this Mac so T3 Code can read its permissions.`;
      case "peekaboo-incompatible":
        return gt`This Peekaboo version is not supported.`;
      default:
        return gt`T3 Code could not read macOS permissions.`;
    }
  };

  const host = status.executionHost;
  return (
    <>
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
                <T>Access</T>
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
            {status.access ? (
              <>
                <RadioGroup
                  aria-label={gt`Peekaboo access level`}
                  disabled={busy}
                  value={status.access.level}
                  onValueChange={(level) =>
                    onRun({ action: "set-level", level: level as PeekabooAccessLevel })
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
            ) : (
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
            )}
            {status.companion !== "installed" && (
              <p className="text-muted-foreground">
                <T>
                  The Peekaboo companion is not active on this environment. Access applies once it
                  is enabled.
                </T>
              </p>
            )}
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
            {status.os.state === "ready" ? (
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
                  {status.os.permissions.map((permission) => (
                    <li key={permission}>{permissionName(permission)}</li>
                  ))}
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
