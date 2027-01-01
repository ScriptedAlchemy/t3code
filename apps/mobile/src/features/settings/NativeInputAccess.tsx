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
import { useMessages } from "gt-react-native";
import { useRef, useState } from "react";

import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { appAtomRegistry } from "../../state/atom-registry";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSectionViews } from "./components/SettingsSectionViews";
import { SettingsSelectRow } from "./components/SettingsSelectRow";

const isAccessError = Schema.is(NativeInputAccessError);

/**
 * Computer Use access on one environment, as web's plugin page manages it for a plugin that
 * declares native input, with native controls only: whether a press may widen access is read
 * again when pressed, from this connection's grants and the status the server last reported, and
 * the server checks once more.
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
  // As web lists the section: a connection that writes settings, on a server that offers it.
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
      // Refresh the enforced level without clearing the failed change's warning.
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
      <SettingsSection title={title} footer={open ? m(nativeInputIntro(title)) : undefined}>
        <ListActionRow
          icon="desktopcomputer"
          label={m(NATIVE_INPUT_COPY.row)}
          description={m(NATIVE_INPUT_COPY.rowDetail)}
          expanded={open}
          disabled={busy}
          onPress={() => {
            const next = !open;
            setOpen(next);
            if (!next) return;
            show(undefined);
            void run({ action: "status" });
          }}
        />
      </SettingsSection>
      {open ? (
        <SettingsSection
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
            <ListActionRow
              label={m(NATIVE_INPUT_COPY.recheck)}
              onPress={() => void run({ action: "status" })}
            />
          ) : null}
          {status?.pendingRestriction ? (
            <ListActionRow
              icon="exclamationmark.triangle"
              tone="danger"
              label={m(NATIVE_INPUT_COPY.retrySave)}
              description={m(NATIVE_INPUT_COPY.unsaved)}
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
          {status && !host ? <ListRowLayout label={m(nativeInputNoHost(title))} /> : null}
          {status && host ? (
            <>
              <ListRowLayout
                label={m(nativeInputAccessOn(host.name))}
                detail={m(
                  access?.level === "full"
                    ? NATIVE_INPUT_COPY.full
                    : access
                      ? NATIVE_INPUT_COPY.observe
                      : NATIVE_INPUT_COPY.off,
                )}
                {...(!canGrant ? { description: m(NATIVE_INPUT_COPY.scopes) } : {})}
              />
              {access && canWiden ? (
                <SettingsSelectRow
                  wrap
                  label={m(NATIVE_INPUT_COPY.level)}
                  value={m(
                    access.level === "full" ? NATIVE_INPUT_COPY.full : NATIVE_INPUT_COPY.observe,
                  )}
                  actions={[
                    {
                      id: "full",
                      title: m(NATIVE_INPUT_COPY.full),
                      subtitle: m(NATIVE_INPUT_COPY.fullDetail),
                    },
                    {
                      id: "observe",
                      title: m(NATIVE_INPUT_COPY.observe),
                      subtitle: m(NATIVE_INPUT_COPY.observeDetail),
                    },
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
                <ListActionRow
                  label={m(NATIVE_INPUT_COPY.observe)}
                  disabled={busy}
                  onPress={() => void run({ action: "set-level", level: "observe" })}
                />
              ) : null}
              {access ? (
                <ListActionRow
                  tone="danger"
                  label={m(NATIVE_INPUT_COPY.turnOff)}
                  disabled={busy}
                  onPress={() => void run({ action: "revoke" })}
                />
              ) : canWiden ? (
                <>
                  <ListRowLayout
                    label={m(nativeInputFullAccessLets(host.name))}
                    description={`${m(NATIVE_INPUT_COPY.covers)}\n${m(NATIVE_INPUT_COPY.limits)}`}
                  />
                  <ListActionRow
                    label={m(nativeInputTurnOn(host.name))}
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
        </SettingsSection>
      ) : null}
      {open && status && host && permissions ? (
        <SettingsSection
          title={m(NATIVE_INPUT_COPY.permissions)}
          footer={permissions.kind === "missing" ? m(NATIVE_INPUT_COPY.neverChanges) : undefined}
        >
          {note ? (
            <ListRowLayout label={m(note)} />
          ) : permissions.kind === "missing" ? (
            <ListRowLayout
              label={m(nativeInputAllowUnder(host.name, title))}
              description={[
                ...(permissions.screen ? [m(NATIVE_INPUT_COPY.screen)] : []),
                ...(permissions.input ? [m(NATIVE_INPUT_COPY.input)] : []),
              ].join("\n")}
            />
          ) : null}
          <ListActionRow
            icon="arrow.clockwise"
            label={m(NATIVE_INPUT_COPY.recheck)}
            disabled={busy}
            onPress={() => void run({ action: "status" })}
          />
        </SettingsSection>
      ) : null}
    </SettingsSectionViews>
  );
}
