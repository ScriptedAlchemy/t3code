import { useAtomValue } from "@effect/atom-react";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";
import { part, plural, T, useGT, Var } from "gt-react";
import { RotateCwIcon } from "lucide-react";
import { useState } from "react";

import { useEnvironments } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { environmentThreadShells } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "../ui/alert";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { useCommandResult } from "./pluginCatalog";

const runningAgentsAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      get(environmentThreadShells.environmentThreadRefsAtom(environmentId)).filter((ref) =>
        threadRuntimeIsActive(get(environmentThreadShells.threadShellAtom(ref))?.runtime),
      ).length,
  ).pipe(Atom.withLabel(`web-plugin-restart-running-agents:${environmentId}`)),
);

export function ServerRestartingNotice({
  environmentLabel,
}: {
  readonly environmentLabel: string;
}) {
  return (
    <Alert variant="info" role="status">
      <Spinner />
      <AlertTitle>
        <T>
          Restarting T3 Code on <Var>{environmentLabel}</Var>…
        </T>
      </AlertTitle>
      <AlertDescription>
        <T>This page reconnects by itself.</T>
      </AlertDescription>
    </Alert>
  );
}

/** Offers the restart that plugin changes wait for, or says how to do it on that machine. */
export function PluginRestartNotice({
  environmentId,
  environmentLabel,
  busy,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  /** A plugin change is still being written. */
  readonly busy: boolean;
}) {
  const gt = useGT();
  const toResult = useCommandResult();
  const [confirming, setConfirming] = useState(false);
  const restart = useAtomCommand(serverEnvironment.restartServer, { reportFailure: false });
  const allowed = useAtomValue(serverEnvironment.restartServer.permissionAtom(environmentId));
  const restarting = useAtomValue(serverEnvironment.restartingAtom(environmentId));
  const supported = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.environment.capabilities.serverRestart === true,
  );
  const start = async () => {
    setConfirming(false);
    const settled = await restart({ environmentId, input: {} });
    if (isAtomCommandInterrupted(settled)) return;
    const result = toResult(settled);
    toastManager.add(
      result.ok
        ? { type: "success", title: gt`T3 Code restarted on ${{ environment: environmentLabel }}` }
        : {
            type: "error",
            title: gt`Could not restart T3 Code on ${{ environment: environmentLabel }}`,
            description: result.message,
          },
    );
  };
  if (restarting) {
    return <ServerRestartingNotice environmentLabel={environmentLabel} />;
  }
  return (
    <Alert variant="info">
      <RotateCwIcon />
      <AlertTitle>
        <T>
          Restart T3 Code on <Var>{environmentLabel}</Var> to finish
        </T>
      </AlertTitle>
      <AlertDescription>
        <p>
          <T>Plugin changes start after the restart. Restarting stops running agents.</T>
        </p>
        {supported ? null : (
          <p>
            <RestartSteps environmentId={environmentId} environmentLabel={environmentLabel} />
          </p>
        )}
      </AlertDescription>
      {supported && allowed ? (
        <AlertAction>
          <Button size="xs" disabled={busy} onClick={() => setConfirming(true)}>
            <T context="verb, restarts the server">Restart</T>
          </Button>
        </AlertAction>
      ) : null}
      <AlertDialog open={confirming} onOpenChange={setConfirming}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <T>
                Restart T3 Code on <Var>{environmentLabel}</Var>?
              </T>
            </AlertDialogTitle>
            <AlertDialogDescription>
              <RestartImpact environmentId={environmentId} />
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button onClick={() => void start()}>
              <T context="verb, restarts the server">Restart</T>
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </Alert>
  );
}

function RestartImpact({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const running = useAtomValue(runningAgentsAtom(environmentId));
  const continues = useAtomValue(
    serverEnvironment.settingsValueAtom(environmentId),
    (settings) => settings?.continueThreadsAfterServerUpdate === true,
  );
  return (
    <>
      {running === 0 ? (
        <T>No agents are running there.</T>
      ) : (
        gt`${plural({ count: running }, { one: part`${{ count: running }} running agent will stop.`, other: part`${{ count: running }} running agents will stop.` })}`
      )}{" "}
      {running > 0 && continues ? (
        <>
          <T>T3 Code continues interrupted threads after the restart where it can.</T>{" "}
        </>
      ) : null}
      <T>Commands in terminals there stop too.</T>
    </>
  );
}

/** Nothing starts these servers again after they stop, so a button would leave them down. */
function RestartSteps({
  environmentId,
  environmentLabel,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
}) {
  const managedBy = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.environment.capabilities.serverSelfUpdate,
  );
  const target = useEnvironments().presentationById.get(environmentId)?.entry.target;
  // Servers from before the button also report what manages them.
  if (managedBy === "desktop-managed") {
    return (
      <T>
        On <Var>{environmentLabel}</Var>, quit the T3 Code desktop app and open it again.
      </T>
    );
  }
  if (managedBy === "boot-service") {
    return (
      <T>
        On <Var>{environmentLabel}</Var>, run <code>t3 service restart</code>.
      </T>
    );
  }
  if (target?._tag === "SshConnectionTarget") {
    return (
      <T>
        If this app started T3 Code there over SSH, quit the app and open it again. Otherwise, stop
        T3 Code on <Var>{environmentLabel}</Var> and start it with the same command as before.
      </T>
    );
  }
  return (
    <T>
      In the terminal that runs T3 Code on <Var>{environmentLabel}</Var>, press <kbd>Ctrl+C</kbd>.
      Then run the same command as before.
    </T>
  );
}
