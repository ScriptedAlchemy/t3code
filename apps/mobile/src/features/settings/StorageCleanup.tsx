import { useAtomValue } from "@effect/atom-react";
import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import {
  cleanupCouldNotRun,
  cleanupFailedOn,
  cleanupLastRunLine,
  cleanupLockPaths,
  cleanupRunTitle,
  environmentCleanupRules,
  hasCleanupRules,
  STORAGE_COPY,
} from "@t3tools/client-runtime/storage-cleanup";
import {
  cleanupChangeDeletesMore,
  mayRunCleanup,
} from "@t3tools/client-runtime/storage-cleanup-rules";
import {
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
  runAtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import type { StorageCleanupReport, StorageCleanupSettings } from "@t3tools/contracts/settings";
import { formatBytes } from "@t3tools/shared/formatBytes";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg, part, plural, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { Alert } from "react-native";

import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { appAtomRegistry } from "../../state/atom-registry";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSectionViews } from "./components/SettingsSectionViews";
import { SettingsSelectRow } from "./components/SettingsSelectRow";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";

/** Ages a rule can keep, in days, as one choice each; a saved age outside them is listed too. */
const AGES = [1, 3, 7, 14, 30, 60, 90, 180, 365] as const;

const ask = (title: string, message: string, confirm: string, cancel: string) =>
  new Promise<boolean>((resolve) =>
    Alert.alert(
      title,
      message,
      [
        { text: cancel, style: "cancel", onPress: () => resolve(false) },
        { text: confirm, style: "destructive", onPress: () => resolve(true) },
      ],
      { cancelable: true, onDismiss: () => resolve(false) },
    ),
  );

/**
 * One environment's storage cleanup, as web's Storage settings set it: retention for browser
 * artifacts and logs, the worktree rules, a manual run and its last report. Native controls only,
 * since they delete data: a change that deletes more than the saved rules, and every manual run,
 * waits for the user's confirmation, and access and state are read again when they confirm.
 */
export function StorageCleanup(props: {
  readonly environmentId: string | null;
  readonly label: string;
}) {
  if (props.environmentId === null) return null;
  return (
    <StorageCleanupForm
      key={props.environmentId}
      environmentId={EnvironmentId.make(props.environmentId)}
      label={props.label}
    />
  );
}

function StorageCleanupForm(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}) {
  const { environmentId, label } = props;
  const m = useMessages();
  const configAtom = serverEnvironment.configValueAtom(environmentId);
  const config = useAtomValue(configAtom);
  const permission = serverEnvironment.updateSettings.permissionAtom(environmentId);
  const runPermission = serverEnvironment.runStorageCleanup.permissionAtom(environmentId);
  const allowed = useAtomValue(permission);
  const writable = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const runAllowed = useAtomValue(runPermission);
  const reportResult = useAtomValue(
    serverEnvironment.storageCleanupReport({ environmentId, input: {} }),
  );
  const [saving, setSaving] = useState(false);
  const [running, setRunning] = useState(false);
  const runningRef = useRef(false);
  const [showLastRun, setShowLastRun] = useState(false);
  if (!config) return null;
  const capabilities = config.environment.capabilities;
  if (capabilities.storageCleanup !== true)
    return (
      <SettingsSectionViews sectionId="storage-artifacts" environmentId={environmentId}>
        <SettingsSection title={m(STORAGE_COPY.artifacts)}>
          <ListRowLayout
            label={m(
              msg(
                "Update the selected environments to use storage cleanup, or choose a machine that supports it.",
              ),
            )}
          />
        </SettingsSection>
      </SettingsSectionViews>
    );
  const settings = config.settings;
  const rules = environmentCleanupRules(settings);
  const canWrite = allowed && writable;
  const locked = (key: keyof StorageCleanupSettings) =>
    cleanupLockPaths(key).some((path) => isManagedSettingPath(config.managedPolicy, path));
  const days = (count: number) =>
    m(msg`${plural({ count }, { one: part`${{ count }} day`, other: part`${{ count }} days` })}`);
  const ageLabel = (value: number | null) => (value === null ? m(STORAGE_COPY.off) : days(value));

  const liveWritable = () =>
    appAtomRegistry.get(permission) && readEnvironmentScope(environmentId, AuthSettingsWriteScope);

  /** Saves a rule; one that deletes more than the saved rules waits for the user first. */
  const save = async (patch: Partial<StorageCleanupSettings>, detail: string) => {
    if (saving || !liveWritable()) return;
    const live = appAtomRegistry.get(configAtom)?.settings;
    if (!live) return;
    if (cleanupChangeDeletesMore(environmentCleanupRules(live), patch)) {
      const yes = await ask(
        m(STORAGE_COPY.confirmRule),
        detail,
        m(STORAGE_COPY.save),
        m(msg("Cancel")),
      );
      // Access can go while the question is open.
      if (!yes || !liveWritable()) return;
    }
    setSaving(true);
    await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.updateSettings,
      { environmentId, input: { patch: { storageCleanup: patch } } },
      { label: "storage cleanup rule" },
    );
    setSaving(false);
  };

  const liveRun = () => {
    const live = appAtomRegistry.get(configAtom);
    return {
      canRun:
        appAtomRegistry.get(runPermission) &&
        live?.environment.capabilities.storageCleanupRun === true,
      hasRules: live ? hasCleanupRules(live.settings) : false,
      running: runningRef.current,
    };
  };

  const deleteNow = async () => {
    if (!mayRunCleanup(liveRun())) return;
    const yes = await ask(
      m(cleanupRunTitle(label)),
      m(STORAGE_COPY.confirmRun),
      m(STORAGE_COPY.deleteNow),
      m(msg("Cancel")),
    );
    // The rules, access or another run may have changed while the question was open.
    if (!yes || !mayRunCleanup(liveRun())) return;
    runningRef.current = true;
    setRunning(true);
    const result = await runAtomCommand(appAtomRegistry, serverEnvironment.runStorageCleanup, {
      environmentId,
      input: {},
    });
    runningRef.current = false;
    setRunning(false);
    if (result._tag === "Success") {
      const failure = result.value.entries.find((entry) => entry.outcome === "failed");
      if (failure) Alert.alert(m(cleanupFailedOn(label)), failure.reason);
    } else if (!isAtomCommandInterrupted(result)) {
      Alert.alert(m(cleanupCouldNotRun(label)), atomCommandFailureMessage(result, m));
    }
  };

  const retention = (
    key:
      | "browserArtifactsAfterDays"
      | "logsAfterDays"
      | "worktreeAfterDays"
      | "worktreeSettledAfterDays",
    title: string,
    detail: string,
    minimum: number,
  ) => {
    const value = rules[key];
    const ages = [...AGES.filter((age) => age >= minimum), ...(minimum === 0 ? [0] : [])];
    const choices = value === null || ages.includes(value) ? ages : [...ages, value];
    return (
      <SettingsSelectRow
        wrap
        label={title}
        value={ageLabel(value)}
        actions={[
          { id: "off", title: m(STORAGE_COPY.off) },
          ...[...choices]
            .sort((a, b) => a - b)
            .map((age) => ({ id: String(age), title: days(age) })),
        ]}
        onSelect={(id) => {
          if (!canWrite || locked(key) || saving) return;
          const next = id === "off" ? null : Number(id);
          if (next !== value) void save({ [key]: next }, detail);
        }}
      />
    );
  };

  const toggle = (
    key: "worktreeOnDelete" | "worktreeOnMerge" | "worktreeUnchanged",
    title: string,
    detail: string,
  ) => (
    <SettingsSwitchRow
      label={title}
      subtitle={detail}
      value={rules[key]}
      disabled={!canWrite || locked(key) || saving}
      onValueChange={(next) => void save({ [key]: next }, detail)}
    />
  );

  const report: StorageCleanupReport | null = AsyncResult.isSuccess(reportResult)
    ? reportResult.value
    : null;
  const lastRunLine = report
    ? m(
        cleanupLastRunLine(
          formatRelativeTimeLabel(report.finishedAt, m),
          formatBytes(report.bytesFreed),
        ),
      )
    : reportResult._tag === "Failure"
      ? m(STORAGE_COPY.loadFailed)
      : reportResult.waiting
        ? m(STORAGE_COPY.loading)
        : m(STORAGE_COPY.notYet);
  const hasRules = hasCleanupRules(settings);
  const keepDetails = {
    "any-local-files": STORAGE_COPY.keepAnyDetail,
    "uncommitted-changes": STORAGE_COPY.keepUncommittedDetail,
    "tracked-changes": STORAGE_COPY.keepTrackedDetail,
  } as const;
  const keepLabels = {
    "any-local-files": STORAGE_COPY.keepAny,
    "uncommitted-changes": STORAGE_COPY.keepUncommitted,
    "tracked-changes": STORAGE_COPY.keepTracked,
  } as const;
  return (
    <>
      <SettingsSectionViews sectionId="storage-artifacts" environmentId={environmentId}>
        <SettingsSection title={m(STORAGE_COPY.artifacts)}>
          {retention(
            "browserArtifactsAfterDays",
            m(STORAGE_COPY.browserArtifacts),
            m(STORAGE_COPY.browserArtifactsDetail),
            1,
          )}
          {retention("logsAfterDays", m(STORAGE_COPY.logs), m(STORAGE_COPY.logsDetail), 1)}
        </SettingsSection>
      </SettingsSectionViews>
      {capabilities.storageCleanupRun === true ? (
        <SettingsSectionViews sectionId="storage-cleanup" environmentId={environmentId}>
          <SettingsSection title={m(STORAGE_COPY.cleanup)}>
            <ListActionRow
              icon="trash"
              tone="danger"
              label={m(running ? STORAGE_COPY.deleting : STORAGE_COPY.deleteNow)}
              description={hasRules ? lastRunLine : m(STORAGE_COPY.noRules)}
              loading={running}
              disabled={!hasRules || !runAllowed}
              onPress={() => void deleteNow()}
            />
          </SettingsSection>
        </SettingsSectionViews>
      ) : null}
      {report ? (
        <SettingsSectionViews sectionId="storage-cleanup-last-run" environmentId={environmentId}>
          <SettingsSection title={m(STORAGE_COPY.lastRun)}>
            <ListActionRow
              label={lastRunLine}
              expanded={showLastRun}
              onPress={() => setShowLastRun(!showLastRun)}
            />
            {showLastRun
              ? report.entries.map((entry, index) => (
                  <ListRowLayout
                    key={`${entry.path ?? entry.kind}:${entry.threadId ?? index}`}
                    label={
                      entry.kind === "worktree"
                        ? (entry.path?.split(/[\\/]/).findLast(Boolean) ??
                          m(STORAGE_COPY.worktrees))
                        : entry.kind === "logs"
                          ? m(STORAGE_COPY.rotatedLogs)
                          : m(STORAGE_COPY.browserCaptures)
                    }
                    description={[entry.reason, entry.threadTitle, entry.projectPath]
                      .filter(Boolean)
                      .join("\n")}
                    {...(entry.outcome === "failed" ? { problem: entry.reason } : {})}
                    {...(entry.bytes !== null ? { detail: formatBytes(entry.bytes) } : {})}
                  />
                ))
              : null}
          </SettingsSection>
        </SettingsSectionViews>
      ) : null}
      <SettingsSectionViews sectionId="storage-worktrees" environmentId={environmentId}>
        <SettingsSection title={m(STORAGE_COPY.cleanup)}>
          {toggle("worktreeOnDelete", m(STORAGE_COPY.onDelete), m(STORAGE_COPY.onDeleteDetail))}
          {toggle("worktreeOnMerge", m(STORAGE_COPY.onMerge), m(STORAGE_COPY.onMergeDetail))}
          {retention(
            "worktreeAfterDays",
            m(STORAGE_COPY.afterDays),
            m(STORAGE_COPY.afterDaysDetail),
            1,
          )}
          {capabilities.settledWorktreeCleanup === true
            ? retention(
                "worktreeSettledAfterDays",
                m(STORAGE_COPY.settled),
                m(STORAGE_COPY.settledDetail),
                0,
              )
            : null}
          {toggle("worktreeUnchanged", m(STORAGE_COPY.unchanged), m(STORAGE_COPY.unchangedDetail))}
          {capabilities.storageCleanupRun === true ? (
            <SettingsSelectRow
              wrap
              label={`${m(STORAGE_COPY.keepWhen)}\n${m(keepDetails[rules.worktreeKeepWhen])}`}
              value={m(keepLabels[rules.worktreeKeepWhen])}
              actions={(["any-local-files", "uncommitted-changes", "tracked-changes"] as const).map(
                (id) => ({ id, title: m(keepLabels[id]) }),
              )}
              onSelect={(id) => {
                if (!canWrite || locked("worktreeKeepWhen") || saving) return;
                if (
                  id === "any-local-files" ||
                  id === "uncommitted-changes" ||
                  id === "tracked-changes"
                )
                  if (id !== rules.worktreeKeepWhen)
                    void save({ worktreeKeepWhen: id }, m(keepDetails[id]));
              }}
            />
          ) : null}
        </SettingsSection>
      </SettingsSectionViews>
    </>
  );
}
