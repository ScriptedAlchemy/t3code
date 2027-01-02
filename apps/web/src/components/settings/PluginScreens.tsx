import { useAtomValue } from "@effect/atom-react";
import { Link, useRouter } from "@tanstack/react-router";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { pluginCommandProblem } from "@t3tools/client-runtime/pluginCatalog/actions";
import {
  extensionFormFields,
  extensionSettingsPatch,
} from "@t3tools/client-runtime/pluginCatalog/forms";
import { pluginScreenQuery } from "@t3tools/client-runtime/pluginCatalog/screenRequest";
import {
  linkedPluginScreen,
  pluginHostSurface,
  pluginScreenForTarget,
  pluginSettingsTarget,
  type PluginScreenTarget,
  pluginScreenAccessKey,
  type PluginScreenAnswer,
  pluginScreenBesideError,
  pluginScreenReading,
  pluginScreenRecordKey,
  type PluginScreen,
  type PluginScreenChange,
  type PluginScreenOutcome,
  pluginScreenChangeOf,
  pluginScreenConfirmationText,
  pluginScreenHasCommands,
  unansweredChangeText,
  submittedScreenParameters,
} from "@t3tools/client-runtime/pluginCatalog/screens";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  PluginSettingsInputValue,
  PluginSettingsScalarField,
} from "@t3tools/contracts/pluginCatalog";
import type {
  PluginScreenItem,
  PluginScreenParameters,
  PluginScreenView,
  PluginSettingsPageFields,
} from "@t3tools/contracts/pluginScreens";
import { isSecretReference } from "@t3tools/contracts/settingsSecretValue";
import { T, useGT, useLocale, useMessages } from "gt-react";
import { ChevronLeftIcon, ChevronRightIcon } from "lucide-react";
import { useId, useState } from "react";

import { useUiCompositionValue } from "../../federation/uiComposition";
import type { EnvironmentPresentation } from "../../state/environments";
import { pluginScreenChange, pluginScreenView } from "../../state/pluginScreens";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { pluginControls } from "../plugins/PluginControls";
import { openPluginScreen } from "../plugins/pluginScreenNavigation";
import { pluginPageLink } from "../plugins/pluginPageNavigation";
import { PluginRequestDialog } from "../plugins/PluginRequestDialog";
import { workspaceRuntimeRequestGeneration } from "../plugins/workspaceRuntimeRequests";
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
import { Dialog, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Spinner } from "../ui/spinner";
import { PluginPresentedItem, type PluginScreenLink } from "./PluginPresentedItem";
import { ScalarControl } from "./PluginSettingsForm";
import { usePluginScreenRequest } from "./usePluginScreenRequest";
import { SettingResetButton, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";

/** The checkout Settings has selected on this environment, or null for the whole environment. */
function useScopedProject(environmentId: EnvironmentId): ProjectId | null {
  const { targets } = useSettingsScope();
  const target = targets.length === 1 ? targets[0]! : null;
  return target?.environmentId === environmentId ? target.projectId : null;
}

interface OpenScreen {
  readonly screenId: string;
  readonly parameters: PluginScreenParameters;
}

/** What a running plugin lets the user open: its own pages, and the screens this app draws. */
export function PluginScreens({
  environment,
  pluginId,
}: {
  readonly environment: EnvironmentPresentation;
  readonly pluginId: string;
}) {
  const gt = useGT();
  const { environmentId, serverConfig } = environment;
  const projectId = useScopedProject(environmentId);
  const router = useRouter();
  const { screens } = pluginHostSurface(serverConfig, pluginId);
  const views = useUiCompositionValue((snapshot) => snapshot.screenViews);
  const pages = useUiCompositionValue((snapshot) => snapshot.pages).filter(
    (page) =>
      page.pluginId === pluginId &&
      // A screen's live view is listed once, under its screen.
      !views.some((view) => view.id === page.id) &&
      !screens.some(
        (screen) =>
          page.id === `${pluginId}/${screen.localId}` &&
          (screen.linkOnly || (screen.scope === "project" && projectId === null)),
      ) &&
      environment.connection.phase === "connected" &&
      workspaceRuntimeRequestGeneration(serverConfig, environment, page) !== null,
  );
  const listed = screens.filter(
    ({ linkOnly, localId }) =>
      !linkOnly && !pages.some((page) => page.id === `${pluginId}/${localId}`),
  );
  if (pages.length === 0 && listed.length === 0) return null;
  return (
    <SettingsSection id="plugin-screens" title={gt`Screens`}>
      {pages.map((page) => (
        <SettingsRow
          key={page.id}
          title={page.title}
          control={
            <Button
              size="xs"
              variant="outline"
              aria-label={gt`Open ${{ screen: page.title }}`}
              render={
                <Link
                  {...pluginPageLink(page, { environmentId, ...(projectId && { projectId }) })}
                />
              }
            >
              <T context="verb, opens a screen">Open</T>
            </Button>
          }
        />
      ))}
      {listed.map((entry) => {
        const needsProject = entry.scope === "project" && projectId === null;
        return (
          <SettingsRow
            key={entry.localId}
            title={entry.title}
            description={
              needsProject
                ? gt`Choose one project at the top of this page to open it.`
                : entry.description
            }
            control={
              <Button
                size="xs"
                variant="outline"
                disabled={needsProject}
                aria-label={gt`Open ${{ screen: entry.title }}`}
                onClick={() =>
                  openPluginScreen(pluginSettingsTarget(entry, environmentId, projectId), router)
                }
              >
                <T context="verb, opens a screen">Open</T>
              </Button>
            }
          />
        );
      })}
    </SettingsSection>
  );
}

export function PluginScreenDialog({
  target,
  onClose,
}: {
  readonly target: PluginScreenTarget;
  readonly onClose: () => void;
}) {
  const config = useAtomValue(serverEnvironment.configValueAtom(target.environmentId));
  const [stack, setStack] = useState<ReadonlyArray<PluginScreenTarget>>([target]);
  const current = stack.at(-1)!;
  const screen = pluginScreenForTarget(config, current);
  const back = stack.length > 1 ? () => setStack(stack.slice(0, -1)) : undefined;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup className="max-w-2xl">
        {screen ? (
          <ScreenPanel
            // A link can open the same screen again with other parameters.
            key={`${stack.length}:${pluginScreenAccessKey(screen)}`}
            environmentId={current.environmentId}
            projectId={current.projectId ?? null}
            screen={screen}
            parameters={current.parameters ?? {}}
            onParameters={(parameters) =>
              setStack([...stack.slice(0, -1), { ...current, parameters }])
            }
            onBack={back}
            onClose={back ?? onClose}
            onLink={(next) => setStack([...stack, linkedPluginScreen(current, screen, next)])}
          />
        ) : (
          <DialogHeader>
            <DialogTitle>
              <T>This screen isn't available. Check that the plugin is running.</T>
            </DialogTitle>
          </DialogHeader>
        )}
      </DialogPopup>
    </Dialog>
  );
}

function ScreenPanel({
  environmentId,
  projectId,
  screen,
  parameters,
  onParameters,
  onBack,
  onClose,
  onLink,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  readonly screen: PluginScreen;
  readonly parameters: PluginScreenParameters;
  readonly onParameters: (parameters: PluginScreenParameters) => void;
  readonly onBack: (() => void) | undefined;
  readonly onClose: () => void;
  readonly onLink: (screen: OpenScreen) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const [inputs, setInputs] = useState<PluginScreenParameters>({});
  const [stopped, setStopped] = useState(false);
  // Leaving the query ends its read.
  const query = useEnvironmentQuery(
    stopped
      ? null
      : pluginScreenView({
          environmentId,
          input: pluginScreenQuery(
            screen,
            screen.scope === "project" ? projectId : null,
            parameters,
            locale,
          ),
        }),
  );
  // The last answer stays up while the next one loads.
  const [answer, setAnswer] = useState<PluginScreenAnswer | null>(null);
  if (query.data && query.data !== answer?.view) {
    setAnswer({ view: query.data, parameters, locale });
    // While it reads on, the user can already type the next search.
    if (answer?.view.continues === undefined) setInputs({});
  }
  const change = (id: string, value: string | boolean) =>
    setInputs((current) => ({ ...current, [id]: value }));
  const submit = (shown: PluginScreenView, fixed: PluginScreenParameters | undefined) => {
    const next = submittedScreenParameters(shown, inputs, fixed);
    if (JSON.stringify(next) !== JSON.stringify(parameters)) onParameters(next);
    else if (!stopped) query.refresh();
    setStopped(false);
  };
  const recordKey = pluginScreenRecordKey(environmentId, screen, projectId, parameters);
  const canChange = useAtomValue(pluginScreenChange.permissionAtom(environmentId));
  const runChange = useAtomCommand(pluginScreenChange, { reportFailure: false });
  const [running, setRunning] = useState(false);
  const [outcome, setOutcome] = useState<PluginScreenOutcome | null>(null);
  const [asking, setAsking] = useState<{
    readonly change: PluginScreenChange;
    readonly text: string;
  } | null>(null);
  const [confirming, setConfirming] = useState(false);
  const run = async (change: PluginScreenChange) => {
    setConfirming(false);
    setRunning(true);
    const result = await runChange({ environmentId, input: change });
    setRunning(false);
    if (result._tag === "Failure") return;
    setOutcome(result.value);
    if (result.value.status === "failed") return;
    setInputs({});
    if (result.value.close) onClose();
  };
  /** Undefined when the plugin has no such command for this screen. */
  const pressCommand = (
    shown: PluginScreenView,
    item: Extract<PluginScreenItem, { readonly kind: "command" }>,
  ) => {
    const change = pluginScreenChangeOf(
      screen,
      projectId,
      item,
      submittedScreenParameters(shown, inputs, item.parameters),
      recordKey,
    );
    if (!change) return undefined;
    const { confirm: question } = change.command;
    return () => {
      if (!question) return void run(change);
      setAsking({ change, text: pluginScreenConfirmationText(item, question) });
      setConfirming(true);
    };
  };
  const confirm = asking?.change.command.confirm;
  // A screen that closes itself reads again on the way out, when what it showed may be gone.
  const problem = outcome?.status === "done" && outcome.close ? null : query.error;
  const last = answer?.view ?? null;
  const view = problem && last ? pluginScreenBesideError(screen, last) : last;
  const reading = pluginScreenReading(screen, {
    parameters,
    locale,
    answer,
    pending: query.isPending,
    stopped,
    failed: query.error !== null,
  });
  const unanswered = useAtomValue(pluginScreenChange.unansweredAtom(recordKey));
  const requests = usePluginScreenRequest({
    environmentId,
    projectId: screen.scope === "project" ? projectId : null,
    source: screen.source,
  });
  const followLink = ({ request, screenId, parameters: next = {} }: PluginScreenLink) => {
    if (request && requests.open) void requests.open(request);
    else onLink({ screenId, parameters: next });
  };
  return (
    <>
      <DialogHeader>
        <div className="flex items-center gap-2">
          {onBack ? (
            <Button size="icon-xs" variant="ghost" aria-label={gt`Back`} onClick={onBack}>
              <ChevronLeftIcon />
            </Button>
          ) : null}
          <DialogTitle>{view?.title ?? screen.title}</DialogTitle>
        </div>
      </DialogHeader>
      <DialogPanel>
        <div className="space-y-5">
          {problem ? (
            <div role="alert" className="flex items-center justify-between gap-3">
              <p className="text-sm text-destructive">{problem}</p>
              <Button size="xs" variant="outline" onClick={query.refresh}>
                <T>Try again</T>
              </Button>
            </div>
          ) : null}
          {unanswered ? (
            <div role="alert" className="flex items-center justify-between gap-3">
              <p className="text-sm text-destructive">
                <span className="block font-medium wrap-anywhere">{unanswered.change.title}</span>
                {m(unansweredChangeText)}
              </p>
              <Button
                size="xs"
                variant="outline"
                disabled={running}
                onClick={() => void run(unanswered.change)}
              >
                <T>Try again</T>
              </Button>
            </div>
          ) : outcome?.status === "failed" ? (
            <p role="alert" className="text-sm text-destructive">
              {errorDisplayMessage(outcome, m)}
            </p>
          ) : outcome ? (
            <p role="status" className="text-sm">
              {outcome.message ?? <T>Saved.</T>}
            </p>
          ) : null}
          {view === null ? (
            problem || stopped ? null : (
              <Spinner />
            )
          ) : (
            view.sections.map((section, index) => {
              const submits = section.items.filter((item) => item.kind === "submit");
              return (
                <form
                  // oxlint-disable-next-line react/no-array-index-key -- A new answer replaces every section; none moves.
                  key={index}
                  className="space-y-3"
                  onSubmit={(event) => {
                    event.preventDefault();
                    if (submits[0]) submit(view, submits[0].parameters);
                  }}
                >
                  {section.title ? <h3 className="text-sm font-medium">{section.title}</h3> : null}
                  {section.items.map((item, position) => (
                    <ScreenItem
                      // Validation messages can move a field or button without taking focus from it.
                      key={
                        "id" in item
                          ? item.id
                          : item.kind === "submit"
                            ? `submit:${submits.indexOf(item)}`
                            : position
                      }
                      environmentId={environmentId}
                      projectId={screen.scope === "project" ? projectId : null}
                      item={item}
                      value={"id" in item ? (inputs[item.id] ?? item.value) : undefined}
                      // While it reads on, another search can take over.
                      pending={query.isPending && view.continues === undefined}
                      onChange={change}
                      onLink={followLink}
                      onSubmit={(fixed) => submit(view, fixed)}
                      onCommand={
                        canChange && !running && item.kind === "command"
                          ? pressCommand(view, item)
                          : undefined
                      }
                      primary={item === submits[0]}
                    />
                  ))}
                  {section.footer ? (
                    <p className="text-xs text-muted-foreground">{section.footer}</p>
                  ) : null}
                </form>
              );
            })
          )}
          {reading ? (
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                if (reading.action === "resume") onParameters(reading.from);
                setStopped(reading.action === "stop");
              }}
            >
              {reading.action === "stop" ? gt`Stop` : gt`Resume`}
            </Button>
          ) : null}
          {view && !canChange && pluginScreenHasCommands(view) ? (
            <p className="text-xs text-muted-foreground">
              <T>This connection can't make changes with this plugin.</T>
            </p>
          ) : null}
        </div>
      </DialogPanel>
      {requests.shown ? <PluginRequestDialog request={requests.shown} /> : null}
      <AlertDialog open={confirming} onOpenChange={setConfirming}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>{confirm?.title}</AlertDialogTitle>
            <AlertDialogDescription className="wrap-anywhere whitespace-pre-line">
              {asking?.text}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button
              variant={confirm?.destructive ? "destructive" : "default"}
              onClick={() => asking && void run(asking.change)}
            >
              {confirm?.button}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}

function ScreenItem({
  environmentId,
  projectId,
  item,
  value,
  pending,
  primary,
  onChange,
  onLink,
  onSubmit,
  onCommand,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  readonly item: PluginScreenItem;
  readonly value: string | boolean | undefined;
  readonly pending: boolean;
  /** Return in a field of the same section presses it. */
  readonly primary: boolean;
  readonly onChange: (id: string, value: string | boolean) => void;
  readonly onLink: (link: PluginScreenLink) => void;
  readonly onSubmit: (parameters: PluginScreenParameters | undefined) => void;
  /** Undefined while it cannot run. */
  readonly onCommand: (() => void) | undefined;
}) {
  const id = useId();
  if ((item.kind === "text" || item.kind === "link") && item.presentation) {
    return <PluginPresentedItem item={item} presentation={item.presentation} onLink={onLink} />;
  }
  switch (item.kind) {
    case "text":
      return (
        <p
          className={
            item.tone === "danger"
              ? "text-sm wrap-anywhere whitespace-pre-wrap text-destructive"
              : item.tone === "muted"
                ? "text-sm wrap-anywhere whitespace-pre-wrap text-muted-foreground"
                : "text-sm wrap-anywhere whitespace-pre-wrap"
          }
        >
          {item.text}
        </p>
      );
    case "link":
      return (
        <button
          type="button"
          className="flex w-full items-center gap-3 rounded-md border px-3 py-2 text-left hover:bg-accent"
          onClick={() => onLink(item)}
        >
          <span className="min-w-0 flex-1">
            <span className="block text-sm wrap-anywhere">{item.label}</span>
            {item.detail ? (
              <span className="block text-xs wrap-anywhere text-muted-foreground">
                {item.detail}
              </span>
            ) : null}
          </span>
          <ChevronRightIcon className="size-4 shrink-0 text-muted-foreground" />
        </button>
      );
    case "text-input":
      return (
        <div className="space-y-1.5">
          <Label htmlFor={id}>{item.label}</Label>
          <Input
            id={id}
            value={typeof value === "string" ? value : ""}
            placeholder={item.placeholder}
            onChange={(event) => onChange(item.id, event.target.value)}
          />
        </div>
      );
    case "toggle":
      return (
        <pluginControls.Switch
          label={item.label}
          detail={item.detail}
          checked={value === true}
          onCheckedChange={(checked) => onChange(item.id, checked)}
        />
      );
    case "choice":
      return (
        <pluginControls.GenerationModelPicker
          scope={{ environmentId, ...(projectId && { projectId }) }}
          label={item.label}
          options={item.options}
          value={typeof value === "string" ? value : item.value}
          onValueChange={(next) => onChange(item.id, next)}
        />
      );
    case "submit":
      return (
        <Button
          size="sm"
          type={primary ? "submit" : "button"}
          // A disabled button would lose focus while its answer loads.
          aria-disabled={pending}
          onClick={(event) => {
            if (pending) event.preventDefault();
            else if (!primary) onSubmit(item.parameters);
          }}
        >
          {item.label}
        </Button>
      );
    case "command":
      return (
        <Button size="sm" variant="outline" disabled={!onCommand} onClick={onCommand}>
          {item.label}
        </Button>
      );
  }
}

/**
 * A settings page of a plugin whose own page this app has not loaded, such as one that only another
 * machine has installed. It saves the same values the page would.
 */
export function HostDrawnSettingsPage({
  environmentId,
  page,
  onProblem,
}: {
  readonly environmentId: EnvironmentId;
  readonly page: PluginSettingsPageFields;
  readonly onProblem: (message: string) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const projectId = useScopedProject(environmentId);
  const saved = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const canWrite = useAtomValue(serverEnvironment.updateSettings.permissionAtom(environmentId));
  const update = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  if (!saved) return null;
  const fields = extensionFormFields(page, projectId, saved.extensionSettings);
  if (fields.length === 0) return null;
  const save = async (fieldId: string, value: PluginSettingsInputValue) => {
    const problem = pluginCommandProblem(
      await update({
        environmentId,
        input: { patch: extensionSettingsPatch(page.id, projectId, { [fieldId]: value }) },
      }),
      m,
    );
    if (problem !== null) onProblem(problem);
  };
  return (
    <SettingsSection title={page.title}>
      {fields.map((field) => {
        const scalar: PluginSettingsScalarField = {
          key: field.key,
          label: field.label,
          type: field.kind,
        };
        return (
          <SettingsRow
            key={field.key}
            title={field.label}
            resetAction={
              field.clearable && canWrite ? (
                <SettingResetButton
                  ariaLabel={gt`Reset ${{ setting: field.label }}`}
                  onClick={() => void save(field.key, null)}
                />
              ) : null
            }
            control={
              <ScalarControl
                environmentId={environmentId}
                field={scalar}
                value={field.saved}
                disabled={!canWrite}
                onSave={(value) =>
                  field.referenceOnly && value !== null && !isSecretReference(value)
                    ? onProblem(gt`Enter a valid secret reference.`)
                    : void save(field.key, value)
                }
              />
            }
          />
        );
      })}
    </SettingsSection>
  );
}
