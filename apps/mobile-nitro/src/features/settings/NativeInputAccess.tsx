import { useAtomValue } from "@effect/atom-react";
import {
  NATIVE_INPUT_COPY,
  nativeInputAccessOn,
  nativeInputAllowUnder,
  nativeInputFullAccessLets,
  nativeInputIntro,
  nativeInputNoHost,
  nativeInputPermissionsNote,
  nativeInputTitle,
  nativeInputTurnOn,
} from "@t3tools/client-runtime/pluginCatalog/nativeInputAccess";
import {
  nativeInputCanWiden,
  nativeInputMaySend,
  nativeInputPermissions,
  type NativeInputPluginState,
} from "@t3tools/client-runtime/pluginCatalog/nativeInputAccessRules";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { AuthNativeInputScope, AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  NativeInputAccessError,
  type NativeInputAccessAction,
  type NativeInputAccessStatus,
} from "@t3tools/contracts/nativeInputAccess";
import * as Schema from "effect/Schema";
import { useRef, useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import {
  readEnvironmentScope,
  serverEnvironment,
  useEnvironmentScope,
} from "../../state/server.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { useTheme } from "../../ui/theme.ts";
import { SelectRow } from "./PluginSelectRow.tsx";
import { SettingsSectionViews } from "./SettingsSectionViews.tsx";

const isAccessError = Schema.is(NativeInputAccessError);

/**
 * apps/mobile's NativeInputAccess: Computer Use access on one environment with native controls only;
 * a press that widens access is checked again against this connection's grants and the status.
 */
export function NativeInputAccess(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly pluginId: string;
  /** What the catalog calls the plugin. */
  readonly title: string;
  readonly plugin: NativeInputPluginState;
}) {
  const { environmentId, plugin, pluginId, title } = props;
  const m = useMessages();
  const theme = useTheme();
  const command = serverEnvironment.manageNativeInputAccess;
  const permission = command.permissionAtom(environmentId);
  const canManage = useAtomValue(permission);
  const writable = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const capable = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.environment.capabilities.nativeInputAccess === true,
  );
  const canGrant = useEnvironmentScope(environmentId, AuthNativeInputScope);
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<NativeInputAccessStatus>();
  const [pending, setPending] = useState<NativeInputAccessAction["action"]>();
  const [error, setError] = useState<string>();
  // The status the server reported last, which a press is checked against.
  const latest = useRef<NativeInputAccessStatus | undefined>(undefined);
  const show = (next: NativeInputAccessStatus | undefined) => {
    latest.current = next;
    setStatus(next);
  };
  if (!canManage || !writable || !capable) return null;

  const run = async (input: NativeInputAccessAction) => {
    if (pending) return;
    const live = {
      canManage: appAtomRegistry.get(permission),
      canGrant: readEnvironmentScope(environmentId, AuthNativeInputScope),
      status: latest.current,
      plugin,
    };
    if (!nativeInputMaySend(input, live)) return;
    setPending(input.action);
    const result = await runAtomCommand(appAtomRegistry, command, {
      environmentId,
      input: { ...input, pluginId },
    });
    if (result._tag === "Failure") {
      const cause = squashAtomCommandFailure(result);
      setError(isAccessError(cause) ? cause.message : m(NATIVE_INPUT_COPY.failed));
      if (input.action !== "status") {
        const refresh = await runAtomCommand(appAtomRegistry, command, {
          environmentId,
          input: { action: "status", pluginId },
        });
        show(refresh._tag === "Success" ? refresh.value : undefined);
      }
    } else {
      show(result.value);
      setError(undefined);
    }
    setPending(undefined);
  };
  const busy = pending !== undefined;
  const host = status?.executionHost ?? null;
  const access = status?.access ?? null;
  const canWiden = status !== undefined && nativeInputCanWiden(canGrant, status, plugin);
  const permissions = status === undefined ? null : nativeInputPermissions(status, plugin);
  const note = permissions === null ? null : nativeInputPermissionsNote(permissions, title);
  return (
    <SettingsSectionViews sectionId="native-input-access" environmentId={environmentId}>
      <GroupedSection
        key="plugin"
        title={title}
        footer={open ? m(nativeInputIntro(title)) : undefined}
      >
        <GroupedRow
          icon="desktopcomputer"
          title={m(NATIVE_INPUT_COPY.row)}
          subtitle={m(NATIVE_INPUT_COPY.rowDetail)}
          detail={m(NATIVE_INPUT_COPY.manage)}
          disabled={busy}
          onPress={() => {
            const next = !open;
            setOpen(next);
            if (!next) return;
            show(undefined);
            void run({ action: "status" });
          }}
        />
      </GroupedSection>
      {open ? (
        <GroupedSection
          key="native-input-access"
          title={m(nativeInputTitle(title, props.label))}
          problem={error && !status?.pendingRestriction ? error : undefined}
          footer={
            pending === "status" && !status
              ? m(NATIVE_INPUT_COPY.loading)
              : pending
                ? m(NATIVE_INPUT_COPY.saving)
                : undefined
          }
        >
          {error && !status && !busy ? (
            <GroupedRow
              key="recheck"
              title={m(NATIVE_INPUT_COPY.recheck)}
              onPress={() => void run({ action: "status" })}
            />
          ) : null}
          {status?.pendingRestriction ? (
            <GroupedRow
              key="retry"
              title={m(NATIVE_INPUT_COPY.retrySave)}
              subtitle={m(NATIVE_INPUT_COPY.unsaved)}
              tint={theme.danger}
              disabled={busy}
              onPress={() =>
                void run(
                  status.pendingRestriction === "observe"
                    ? { action: "set-level", level: "observe" }
                    : { action: "revoke" },
                )
              }
            />
          ) : null}
          {status && !host ? (
            <GroupedRow key="no-host" title={m(nativeInputNoHost(title))} />
          ) : null}
          {status && host ? (
            <>
              <GroupedRow
                key="level"
                title={m(nativeInputAccessOn(host.name))}
                detail={m(
                  access?.level === "full"
                    ? NATIVE_INPUT_COPY.full
                    : access
                      ? NATIVE_INPUT_COPY.observe
                      : NATIVE_INPUT_COPY.off,
                )}
                {...(!canGrant ? { subtitle: m(NATIVE_INPUT_COPY.scopes) } : {})}
              />
              {access && canWiden ? (
                <SelectRow
                  key="choose"
                  label={m(NATIVE_INPUT_COPY.level)}
                  selected={access.level}
                  disabled={busy}
                  options={[
                    { value: "full", label: m(NATIVE_INPUT_COPY.full) },
                    { value: "observe", label: m(NATIVE_INPUT_COPY.observe) },
                  ]}
                  onSelect={(level) =>
                    void run(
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
                />
              ) : access?.level === "full" ? (
                <GroupedRow
                  key="observe"
                  title={m(NATIVE_INPUT_COPY.observe)}
                  subtitle={m(NATIVE_INPUT_COPY.observeDetail)}
                  disabled={busy}
                  onPress={() => void run({ action: "set-level", level: "observe" })}
                />
              ) : null}
              {access ? (
                <GroupedRow
                  key="off"
                  title={m(NATIVE_INPUT_COPY.turnOff)}
                  tint={theme.danger}
                  disabled={busy}
                  onPress={() => void run({ action: "revoke" })}
                />
              ) : canWiden ? (
                <>
                  <GroupedRow
                    key="lets"
                    title={m(nativeInputFullAccessLets(host.name))}
                    subtitle={`${m(NATIVE_INPUT_COPY.covers)}\n${m(NATIVE_INPUT_COPY.limits)}`}
                  />
                  <GroupedRow
                    key="on"
                    title={m(nativeInputTurnOn(host.name))}
                    tint={theme.primary}
                    disabled={busy}
                    onPress={() =>
                      void run({
                        action: "enable",
                        environmentId: host.environmentId,
                        executionHost: host.id,
                      })
                    }
                  />
                </>
              ) : null}
            </>
          ) : null}
        </GroupedSection>
      ) : null}
      {open && status && host && permissions ? (
        <GroupedSection
          key="permissions"
          title={m(NATIVE_INPUT_COPY.permissions)}
          footer={permissions.kind === "missing" ? m(NATIVE_INPUT_COPY.neverChanges) : undefined}
        >
          {note ? (
            <GroupedRow key="note" title={m(note)} />
          ) : permissions.kind === "missing" ? (
            <GroupedRow
              key="missing"
              title={m(nativeInputAllowUnder(host.name, title))}
              subtitle={[
                ...(permissions.screen ? [m(NATIVE_INPUT_COPY.screen)] : []),
                ...(permissions.input ? [m(NATIVE_INPUT_COPY.input)] : []),
              ].join("\n")}
            />
          ) : null}
          <GroupedRow
            key="recheck"
            icon="arrow.clockwise"
            title={m(NATIVE_INPUT_COPY.recheck)}
            disabled={busy}
            onPress={() => void run({ action: "status" })}
          />
        </GroupedSection>
      ) : null}
    </SettingsSectionViews>
  );
}
