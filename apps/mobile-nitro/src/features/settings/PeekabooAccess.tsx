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

const isAccessError = Schema.is(PeekabooAccessError);
/** The product name, which stays in English. */
const PRODUCT = "Peekaboo";

/**
 * apps/mobile's PeekabooAccess: Computer Use access on one environment with native controls only;
 * a press that widens access is checked again against this connection's grants and the status.
 */
export function PeekabooAccess(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly plugin: PeekabooPluginState;
}) {
  const { environmentId, plugin } = props;
  const m = useMessages();
  const theme = useTheme();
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
      <GroupedSection
        key="peekaboo"
        title={PRODUCT}
        footer={open ? m(PEEKABOO_COPY.intro) : undefined}
      >
        <GroupedRow
          icon="desktopcomputer"
          title={m(PEEKABOO_COPY.row)}
          subtitle={m(PEEKABOO_COPY.rowDetail)}
          detail={m(PEEKABOO_COPY.manage)}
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
          key="peekaboo-access"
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
            <GroupedRow
              key="recheck"
              title={m(PEEKABOO_COPY.recheck)}
              onPress={() => void run({ action: "status" })}
            />
          ) : null}
          {status?.pendingRestriction ? (
            <GroupedRow
              key="retry"
              title={m(PEEKABOO_COPY.retrySave)}
              subtitle={m(PEEKABOO_COPY.unsaved)}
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
          {status && !host ? <GroupedRow key="no-host" title={m(PEEKABOO_COPY.noHost)} /> : null}
          {status && host ? (
            <>
              <GroupedRow
                key="level"
                title={m(peekabooAccessOn(host.name))}
                detail={m(
                  access?.level === "full"
                    ? PEEKABOO_COPY.full
                    : access
                      ? PEEKABOO_COPY.observe
                      : PEEKABOO_COPY.off,
                )}
                {...(!canGrant ? { subtitle: m(PEEKABOO_COPY.scopes) } : {})}
              />
              {access && canWiden ? (
                <SelectRow
                  key="choose"
                  label={m(PEEKABOO_COPY.level)}
                  selected={access.level}
                  disabled={busy}
                  options={[
                    { value: "full", label: m(PEEKABOO_COPY.full) },
                    { value: "observe", label: m(PEEKABOO_COPY.observe) },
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
                  title={m(PEEKABOO_COPY.observe)}
                  subtitle={m(PEEKABOO_COPY.observeDetail)}
                  disabled={busy}
                  onPress={() => void run({ action: "set-level", level: "observe" })}
                />
              ) : null}
              {access ? (
                <GroupedRow
                  key="off"
                  title={m(PEEKABOO_COPY.turnOff)}
                  tint={theme.danger}
                  disabled={busy}
                  onPress={() => void run({ action: "revoke" })}
                />
              ) : canWiden ? (
                <>
                  <GroupedRow
                    key="lets"
                    title={m(peekabooFullAccessLets(host.name))}
                    subtitle={`${m(PEEKABOO_COPY.covers)}\n${m(PEEKABOO_COPY.limits)}`}
                  />
                  <GroupedRow
                    key="on"
                    title={m(peekabooTurnOn(host.name))}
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
          key="peekaboo-permissions"
          title={m(PEEKABOO_COPY.permissions)}
          footer={permissions.kind === "missing" ? m(PEEKABOO_COPY.neverChanges) : undefined}
        >
          {note ? (
            <GroupedRow key="note" title={m(note)} />
          ) : permissions.kind === "missing" ? (
            <GroupedRow
              key="missing"
              title={m(peekabooAllowUnder(host.name))}
              subtitle={[
                ...(permissions.screen ? [m(PEEKABOO_COPY.screen)] : []),
                ...(permissions.input ? [m(PEEKABOO_COPY.input)] : []),
              ].join("\n")}
            />
          ) : null}
          <GroupedRow
            key="recheck"
            icon="arrow.clockwise"
            title={m(PEEKABOO_COPY.recheck)}
            disabled={busy}
            onPress={() => void run({ action: "status" })}
          />
        </GroupedSection>
      ) : null}
    </SettingsSectionViews>
  );
}
