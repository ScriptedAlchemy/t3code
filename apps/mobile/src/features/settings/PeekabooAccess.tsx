import { useAtomValue } from "@effect/atom-react";
import {
  PEEKABOO_COPY,
  peekabooAccessOn,
  peekabooAllowUnder,
  peekabooFullAccessLets,
  peekabooPermissionsNote,
  peekabooTitle,
  peekabooTurnOn,
} from "@t3tools/client-runtime/pluginCatalog/peekabooAccess";
import {
  peekabooCanWiden,
  peekabooMaySend,
  peekabooPermissions,
  type PeekabooPluginState,
} from "@t3tools/client-runtime/pluginCatalog/peekabooAccessRules";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { AuthNativeInputScope, AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  PeekabooAccessError,
  type PeekabooAccessInput,
  type PeekabooAccessStatus,
} from "@t3tools/contracts/peekabooAccess";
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

const isAccessError = Schema.is(PeekabooAccessError);

/**
 * Peekaboo's Computer Use access on one environment, as web's plugin page manages it, with native
 * controls only: whether a press may widen access is read again when pressed, from this
 * connection's grants and the status the server last reported, and the server checks once more.
 */
export function PeekabooAccess(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly plugin: PeekabooPluginState;
}) {
  const { environmentId, plugin } = props;
  const m = useMessages();
  const command = serverEnvironment.managePeekabooAccess;
  const permission = command.permissionAtom(environmentId);
  const canManage = useAtomValue(permission);
  const writable = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const capable = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.environment.capabilities.peekabooAccess === true,
  );
  const canGrant = useEnvironmentScope(environmentId, AuthNativeInputScope);
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<PeekabooAccessStatus>();
  const [pending, setPending] = useState<PeekabooAccessInput["action"]>();
  const [error, setError] = useState<string>();
  // The status the server reported last, which a press is checked against.
  const latest = useRef<PeekabooAccessStatus | undefined>(undefined);
  const show = (next: PeekabooAccessStatus | undefined) => {
    latest.current = next;
    setStatus(next);
  };
  // As web lists the section: a connection that writes settings, on a server that offers it.
  if (!canManage || !writable || !capable) return null;

  const run = async (input: PeekabooAccessInput) => {
    if (pending) return;
    const live = {
      canManage: appAtomRegistry.get(permission),
      canGrant: readEnvironmentScope(environmentId, AuthNativeInputScope),
      status: latest.current,
      plugin,
    };
    if (!peekabooMaySend(input, live)) return;
    setPending(input.action);
    const result = await runAtomCommand(appAtomRegistry, command, { environmentId, input });
    if (result._tag === "Failure") {
      const cause = squashAtomCommandFailure(result);
      setError(isAccessError(cause) ? cause.message : m(PEEKABOO_COPY.failed));
      // Refresh the enforced level without clearing the failed change's warning.
      if (input.action !== "status") {
        const refresh = await runAtomCommand(appAtomRegistry, command, {
          environmentId,
          input: { action: "status" },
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
  const canWiden = status !== undefined && peekabooCanWiden(canGrant, status, plugin);
  const permissions = status === undefined ? null : peekabooPermissions(status, plugin);
  const note = permissions === null ? null : peekabooPermissionsNote(permissions);
  return (
    <SettingsSectionViews sectionId="peekaboo-access" environmentId={environmentId}>
      {/* oxlint-disable-next-line t3code/no-untranslated-copy -- Product name. */}
      <SettingsSection title="Peekaboo" footer={open ? m(PEEKABOO_COPY.intro) : undefined}>
        <ListActionRow
          icon="desktopcomputer"
          label={m(PEEKABOO_COPY.row)}
          description={m(PEEKABOO_COPY.rowDetail)}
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
          title={m(peekabooTitle(props.label))}
          problem={error && !status?.pendingRestriction ? error : undefined}
          footer={
            pending === "status" && !status
              ? m(PEEKABOO_COPY.loading)
              : pending
                ? m(PEEKABOO_COPY.saving)
                : undefined
          }
        >
          {error && !status && !busy ? (
            <ListActionRow
              label={m(PEEKABOO_COPY.recheck)}
              onPress={() => void run({ action: "status" })}
            />
          ) : null}
          {status?.pendingRestriction ? (
            <ListActionRow
              icon="exclamationmark.triangle"
              tone="danger"
              label={m(PEEKABOO_COPY.retrySave)}
              description={m(PEEKABOO_COPY.unsaved)}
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
          {status && !host ? <ListRowLayout label={m(PEEKABOO_COPY.noHost)} /> : null}
          {status && host ? (
            <>
              <ListRowLayout
                label={m(peekabooAccessOn(host.name))}
                detail={m(
                  access?.level === "full"
                    ? PEEKABOO_COPY.full
                    : access
                      ? PEEKABOO_COPY.observe
                      : PEEKABOO_COPY.off,
                )}
                {...(!canGrant ? { description: m(PEEKABOO_COPY.scopes) } : {})}
              />
              {access && canWiden ? (
                <SettingsSelectRow
                  wrap
                  label={m(PEEKABOO_COPY.level)}
                  value={m(access.level === "full" ? PEEKABOO_COPY.full : PEEKABOO_COPY.observe)}
                  actions={[
                    {
                      id: "full",
                      title: m(PEEKABOO_COPY.full),
                      subtitle: m(PEEKABOO_COPY.fullDetail),
                    },
                    {
                      id: "observe",
                      title: m(PEEKABOO_COPY.observe),
                      subtitle: m(PEEKABOO_COPY.observeDetail),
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
                  label={m(PEEKABOO_COPY.observe)}
                  disabled={busy}
                  onPress={() => void run({ action: "set-level", level: "observe" })}
                />
              ) : null}
              {access ? (
                <ListActionRow
                  tone="danger"
                  label={m(PEEKABOO_COPY.turnOff)}
                  disabled={busy}
                  onPress={() => void run({ action: "revoke" })}
                />
              ) : canWiden ? (
                <>
                  <ListRowLayout
                    label={m(peekabooFullAccessLets(host.name))}
                    description={`${m(PEEKABOO_COPY.covers)}\n${m(PEEKABOO_COPY.limits)}`}
                  />
                  <ListActionRow
                    label={m(peekabooTurnOn(host.name))}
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
          title={m(PEEKABOO_COPY.permissions)}
          footer={permissions.kind === "missing" ? m(PEEKABOO_COPY.neverChanges) : undefined}
        >
          {note ? (
            <ListRowLayout label={m(note)} />
          ) : permissions.kind === "missing" ? (
            <ListRowLayout
              label={m(peekabooAllowUnder(host.name))}
              description={[
                ...(permissions.screen ? [m(PEEKABOO_COPY.screen)] : []),
                ...(permissions.input ? [m(PEEKABOO_COPY.input)] : []),
              ].join("\n")}
            />
          ) : null}
          <ListActionRow
            icon="arrow.clockwise"
            label={m(PEEKABOO_COPY.recheck)}
            disabled={busy}
            onPress={() => void run({ action: "status" })}
          />
        </SettingsSection>
      ) : null}
    </SettingsSectionViews>
  );
}
