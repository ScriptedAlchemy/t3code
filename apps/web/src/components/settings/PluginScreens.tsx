import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { pluginCommandProblem } from "@t3tools/client-runtime/pluginCatalog/actions";
import {
  extensionFormFields,
  extensionSettingsPatch,
} from "@t3tools/client-runtime/pluginCatalog/forms";
import {
  pluginHostSurface,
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
import { pluginPageLink } from "../plugins/pluginPageNavigation";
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
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { ScalarControl } from "./PluginSettingsForm";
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
  const pages = useUiCompositionValue((snapshot) => snapshot.pages).filter(
    (page) => page.pluginId === pluginId,
  );
  const { screens } = pluginHostSurface(serverConfig, pluginId);
  const listed = screens.filter(({ linkOnly }) => !linkOnly);
  const [stack, setStack] = useState<ReadonlyArray<OpenScreen>>([]);
  const [open, setOpen] = useState(false);
  if (pages.length === 0 && listed.length === 0) return null;
  const current = stack.at(-1);
  const screen = screens.find(({ localId }) => localId === current?.screenId);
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
                onClick={() => {
                  setStack([{ screenId: entry.localId, parameters: {} }]);
                  setOpen(true);
                }}
              >
                <T context="verb, opens a screen">Open</T>
              </Button>
            }
          />
        );
      })}
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogPopup className="max-w-2xl">
          {current && screen ? (
            <ScreenPanel
              // A link can open the same screen again with other parameters.
              key={`${stack.length}:${pluginScreenAccessKey(screen)}`}
              environmentId={environmentId}
              projectId={projectId}
              screen={screen}
              parameters={current.parameters}
              onParameters={(parameters) =>
                setStack([...stack.slice(0, -1), { ...current, parameters }])
              }
              onBack={stack.length > 1 ? () => setStack(stack.slice(0, -1)) : undefined}
              onClose={() => (stack.length > 1 ? setStack(stack.slice(0, -1)) : setOpen(false))}
              onLink={(next) => setStack([...stack, next])}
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
    </SettingsSection>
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
          input: {
            screen: {
              localId: screen.localId,
              operationId: screen.operationId,
              scope: screen.scope,
              source: screen.source,
            },
            projectId: screen.scope === "project" ? projectId : null,
            parameters,
            locale,
          },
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
                      item={item}
                      value={"id" in item ? (inputs[item.id] ?? item.value) : undefined}
                      // While it reads on, another search can take over.
                      pending={query.isPending && view.continues === undefined}
                      onChange={change}
                      onLink={onLink}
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
  item,
  value,
  pending,
  primary,
  onChange,
  onLink,
  onSubmit,
  onCommand,
}: {
  readonly item: PluginScreenItem;
  readonly value: string | boolean | undefined;
  readonly pending: boolean;
  /** Return in a field of the same section presses it. */
  readonly primary: boolean;
  readonly onChange: (id: string, value: string | boolean) => void;
  readonly onLink: (screen: OpenScreen) => void;
  readonly onSubmit: (parameters: PluginScreenParameters | undefined) => void;
  /** Undefined while it cannot run. */
  readonly onCommand: (() => void) | undefined;
}) {
  const id = useId();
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
          onClick={() => onLink({ screenId: item.screenId, parameters: item.parameters ?? {} })}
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
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <Label htmlFor={id}>{item.label}</Label>
            {item.detail ? <p className="text-xs text-muted-foreground">{item.detail}</p> : null}
          </div>
          <Switch
            id={id}
            checked={value === true}
            onCheckedChange={(checked) => onChange(item.id, checked)}
          />
        </div>
      );
    case "choice":
      return (
        <div className="flex items-center justify-between gap-3">
          <Label htmlFor={id}>{item.label}</Label>
          <Select
            items={item.options}
            value={typeof value === "string" ? value : item.value}
            onValueChange={(next) => next !== null && onChange(item.id, next)}
          >
            <SelectTrigger id={id} size="sm" className="w-auto min-w-40">
              <SelectValue />
            </SelectTrigger>
            <SelectPopup>
              {item.options.map((option) => (
                <SelectItem key={option.value} value={option.value}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>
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
