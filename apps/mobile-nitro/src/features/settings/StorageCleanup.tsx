import { useAtomValue } from "@effect/atom-react";
import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import {
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
  runAtomCommand,
} from "@t3tools/client-runtime/state/runtime";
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
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import type { StorageCleanupReport, StorageCleanupSettings } from "@t3tools/contracts/settings";
import { formatBytes } from "@t3tools/shared/formatBytes";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg, part, plural } from "gt-i18n";
import { useRef, useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import {
  readEnvironmentScope,
  serverEnvironment,
  useEnvironmentScope,
} from "../../state/server.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { alert, confirmAlert } from "../../ui/uikit.ts";
import { ActionRow, ToggleRow } from "./controls.tsx";
import { SelectRow } from "./PluginSelectRow.tsx";
import { SettingsSectionViews } from "./SettingsSectionViews.tsx";

const AGES = [1, 3, 7, 14, 30, 60, 90, 180, 365] as const;

type RetentionKey =
  | "browserArtifactsAfterDays"
  | "logsAfterDays"
  | "worktreeAfterDays"
  | "worktreeSettledAfterDays";

/**
 * apps/mobile's StorageCleanup: one environment's retention rules, worktree rules, manual run and
 * last report, with native controls only. A change that deletes more than the saved rules, and
 * every manual run, waits for the user, and access and state are read again when they confirm.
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
        <GroupedSection key="storage-artifacts" title={m(STORAGE_COPY.artifacts)}>
          <GroupedRow
            title={m(
              msg(
                "Update the selected environments to use storage cleanup, or choose a machine that supports it.",
              ),
            )}
          />
        </GroupedSection>
      </SettingsSectionViews>
    );
  const settings = config.settings;
  const rules = environmentCleanupRules(settings);
  const canWrite = allowed && writable;
  const locked = (key: keyof StorageCleanupSettings) =>
    cleanupLockPaths(key).some((path) => isManagedSettingPath(config.managedPolicy, path));
  const days = (count: number) =>
    m(msg`${plural({ count }, { one: part`${{ count }} day`, other: part`${{ count }} days` })}`);

  const liveWritable = () =>
    appAtomRegistry.get(permission) && readEnvironmentScope(environmentId, AuthSettingsWriteScope);

  const save = async (patch: Partial<StorageCleanupSettings>, detail: string) => {
    if (saving || !liveWritable()) return;
    const live = appAtomRegistry.get(configAtom)?.settings;
    if (!live) return;
    if (cleanupChangeDeletesMore(environmentCleanupRules(live), patch)) {
      const yes = await confirmAlert({
        title: m(STORAGE_COPY.confirmRule),
        message: detail,
        confirmTitle: m(STORAGE_COPY.save),
        destructive: true,
      });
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
    const yes = await confirmAlert({
      title: m(cleanupRunTitle(label)),
      message: m(STORAGE_COPY.confirmRun),
      confirmTitle: m(STORAGE_COPY.deleteNow),
      destructive: true,
    });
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
      if (failure) alert(m(cleanupFailedOn(label)), failure.reason);
    } else if (!isAtomCommandInterrupted(result)) {
      alert(m(cleanupCouldNotRun(label)), atomCommandFailureMessage(result, m));
    }
  };

  const retention = (key: RetentionKey, title: string, detail: string, minimum: number) => {
    const value = rules[key];
    const ages: number[] = [...(minimum === 0 ? [0] : []), ...AGES];
    if (value !== null && !ages.includes(value)) ages.push(value);
    ages.sort((a, b) => a - b);
    return (
      <SelectRow
        key={key}
        label={title}
        selected={value === null ? "off" : String(value)}
        disabled={!canWrite || locked(key) || saving}
        options={[
          { value: "off", label: m(STORAGE_COPY.off) },
          ...ages.map((age) => ({ value: String(age), label: days(age) })),
        ]}
        onSelect={(id) => {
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
    <ToggleRow
      key={key}
      title={title}
      description={detail}
      value={rules[key]}
      disabled={!canWrite || locked(key) || saving}
      onChange={(next) => void save({ [key]: next }, detail)}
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
  const keepLabels = {
    "any-local-files": STORAGE_COPY.keepAny,
    "uncommitted-changes": STORAGE_COPY.keepUncommitted,
    "tracked-changes": STORAGE_COPY.keepTracked,
  } as const;
  const keepDetails = {
    "any-local-files": STORAGE_COPY.keepAnyDetail,
    "uncommitted-changes": STORAGE_COPY.keepUncommittedDetail,
    "tracked-changes": STORAGE_COPY.keepTrackedDetail,
  } as const;
  return (
    <>
      <SettingsSectionViews sectionId="storage-artifacts" environmentId={environmentId}>
        <GroupedSection key="storage-artifacts" title={m(STORAGE_COPY.artifacts)}>
          {retention(
            "browserArtifactsAfterDays",
            m(STORAGE_COPY.browserArtifacts),
            m(STORAGE_COPY.browserArtifactsDetail),
            1,
          )}
          {retention("logsAfterDays", m(STORAGE_COPY.logs), m(STORAGE_COPY.logsDetail), 1)}
        </GroupedSection>
      </SettingsSectionViews>
      {capabilities.storageCleanupRun === true ? (
        <SettingsSectionViews sectionId="storage-cleanup" environmentId={environmentId}>
          <GroupedSection key="storage-cleanup" title={m(STORAGE_COPY.cleanup)}>
            <ActionRow
              icon="trash"
              title={m(STORAGE_COPY.deleteNow)}
              busyTitle={m(STORAGE_COPY.deleting)}
              busy={running}
              destructive
              line={hasRules ? lastRunLine : m(STORAGE_COPY.noRules)}
              disabled={!hasRules || !runAllowed}
              onPress={() => void deleteNow()}
            />
          </GroupedSection>
        </SettingsSectionViews>
      ) : null}
      {report ? (
        <SettingsSectionViews sectionId="storage-cleanup-last-run" environmentId={environmentId}>
          <GroupedSection key="storage-cleanup-last-run" title={m(STORAGE_COPY.lastRun)}>
            <GroupedRow
              key="summary"
              title={lastRunLine}
              chevron
              onPress={() => setShowLastRun(!showLastRun)}
            />
            {showLastRun
              ? report.entries.map((entry, index) => (
                  <GroupedRow
                    key={`${entry.path ?? entry.kind}:${entry.threadId ?? index}`}
                    title={
                      entry.kind === "worktree"
                        ? (entry.path?.split(/[\\/]/).findLast(Boolean) ??
                          m(STORAGE_COPY.worktrees))
                        : entry.kind === "logs"
                          ? m(STORAGE_COPY.rotatedLogs)
                          : m(STORAGE_COPY.browserCaptures)
                    }
                    subtitle={[entry.reason, entry.threadTitle, entry.projectPath]
                      .filter(Boolean)
                      .join("\n")}
                    {...(entry.bytes !== null ? { detail: formatBytes(entry.bytes) } : {})}
                  />
                ))
              : null}
          </GroupedSection>
        </SettingsSectionViews>
      ) : null}
      <SettingsSectionViews sectionId="storage-worktrees" environmentId={environmentId}>
        <GroupedSection key="storage-worktrees" title={m(STORAGE_COPY.cleanup)}>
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
            <SelectRow
              key="keep-when"
              label={m(STORAGE_COPY.keepWhen)}
              selected={rules.worktreeKeepWhen}
              disabled={!canWrite || locked("worktreeKeepWhen") || saving}
              options={(["any-local-files", "uncommitted-changes", "tracked-changes"] as const).map(
                (id) => ({ value: id, label: m(keepLabels[id]) }),
              )}
              onSelect={(id) => {
                if (
                  (id === "any-local-files" ||
                    id === "uncommitted-changes" ||
                    id === "tracked-changes") &&
                  id !== rules.worktreeKeepWhen
                )
                  void save({ worktreeKeepWhen: id }, m(keepDetails[id]));
              }}
            />
          ) : null}
        </GroupedSection>
      </SettingsSectionViews>
    </>
  );
}
