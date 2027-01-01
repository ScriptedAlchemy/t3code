import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { managedCapabilityDenial } from "@t3tools/client-runtime/contract-labels";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  LAYOUT_COMMAND_TITLES,
  LAYOUT_COMMAND_WHEN,
  WORKTREE_LAYOUT_COPY,
} from "@t3tools/client-runtime/worktree-layout";
import { mayApproveLayoutCommand } from "@t3tools/client-runtime/worktree-layout-rules";
import { AuthFilesystemReadScope, AuthTerminalOperateScope } from "@t3tools/contracts/auth";
import type { WorktreeLayoutCommand } from "@t3tools/contracts/workspaceFolders";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Cause from "effect/Cause";
import { useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { filesystemEnvironment } from "../../state/filesystem.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import {
  readEnvironmentScope,
  serverEnvironment,
  useEnvironmentScope,
} from "../../state/server.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert, confirmAlert } from "../../ui/uikit.ts";
import { SettingsSectionViews } from "./SettingsSectionViews.tsx";

/**
 * apps/mobile's ProjectWorktreeLayout: each checkout's worktree layout commands, approved with a
 * native control for exactly the text shown, read again from the project after the user agrees.
 */
export function ProjectWorktreeLayout(props: {
  readonly members: ReadonlyArray<EnvironmentProject>;
  readonly labelOf: (member: EnvironmentProject) => string | null;
}) {
  const checkouts = props.members.filter((member) => !member.isScratch);
  return checkouts.map((member) => (
    <CheckoutLayout
      key={`${member.environmentId}:${member.id}`}
      member={member}
      label={
        checkouts.length > 1 ? `${props.labelOf(member) ?? ""} · ${member.workspaceRoot}` : null
      }
    />
  ));
}

function CheckoutLayout(props: {
  readonly member: EnvironmentProject;
  readonly label: string | null;
}) {
  const canRead = useEnvironmentScope(props.member.environmentId, AuthFilesystemReadScope);
  return canRead ? <LoadedLayout {...props} /> : null;
}

function LoadedLayout(props: {
  readonly member: EnvironmentProject;
  readonly label: string | null;
}) {
  const { member } = props;
  const environmentId = member.environmentId;
  const m = useMessages();
  const theme = useTheme();
  const canApprove = useEnvironmentScope(environmentId, AuthTerminalOperateScope);
  const configAtom = serverEnvironment.configValueAtom(environmentId);
  const policy = useAtomValue(configAtom, (config) => config?.managedPolicy);
  const denial = managedCapabilityDenial(policy, "worktreeLayoutCommands", m);
  const atom = filesystemEnvironment.layoutCommands({
    environmentId,
    input: { projectId: member.id },
  });
  const result = useAtomValue(atom);
  const refresh = useAtomRefresh(atom);
  const [saving, setSaving] = useState(false);
  const data = AsyncResult.getOrElse(result, () => null);
  const error =
    result._tag === "Failure"
      ? (() => {
          const cause = Cause.squash(result.cause);
          return cause instanceof Error ? cause.message : String(cause);
        })()
      : null;
  const commands = data?.commands ?? [];
  if (data === null && error !== null)
    return (
      <SettingsSectionViews
        sectionId="project-worktree-layout"
        environmentId={environmentId}
        projectId={member.id}
      >
        <GroupedSection key="worktree-layout" title={m(WORKTREE_LAYOUT_COPY.title)} problem={error}>
          <GroupedRow
            key="retry"
            title={m(WORKTREE_LAYOUT_COPY.retry)}
            tint={theme.primary}
            onPress={refresh}
          />
        </GroupedSection>
      </SettingsSectionViews>
    );
  if (commands.length === 0) return null;

  const send = async (command: WorktreeLayoutCommand, approved: boolean) => {
    const sent = await runAtomCommand(
      appAtomRegistry,
      filesystemEnvironment.approveLayoutCommands,
      {
        environmentId,
        input: {
          projectId: member.id,
          approvals: [{ kind: command.kind, command: approved ? command.command : null }],
        },
      },
    );
    if (sent._tag === "Failure") {
      const cause = squashAtomCommandFailure(sent);
      alert(
        m(approved ? WORKTREE_LAYOUT_COPY.approveFailed : WORKTREE_LAYOUT_COPY.revokeFailed),
        cause instanceof Error ? cause.message : "",
      );
    }
  };

  const approve = async (command: WorktreeLayoutCommand) => {
    const agreed = await confirmAlert({
      title: m(WORKTREE_LAYOUT_COPY.confirm),
      message: command.command,
      confirmTitle: m(WORKTREE_LAYOUT_COPY.approve),
    });
    if (!agreed) return;
    const read = await runAtomCommand(appAtomRegistry, filesystemEnvironment.readLayoutCommands, {
      environmentId,
      input: { projectId: member.id },
    });
    const current =
      read._tag === "Success"
        ? (read.value.commands.find((entry) => entry.kind === command.kind)?.command ?? null)
        : null;
    const check = {
      canApprove: readEnvironmentScope(environmentId, AuthTerminalOperateScope),
      denied:
        managedCapabilityDenial(
          appAtomRegistry.get(configAtom)?.managedPolicy,
          "worktreeLayoutCommands",
          m,
        ) !== undefined,
      shown: command.command,
      current,
    };
    if (!mayApproveLayoutCommand(check)) {
      if (current !== null && current !== command.command)
        alert(m(WORKTREE_LAYOUT_COPY.approveFailed), m(WORKTREE_LAYOUT_COPY.changed));
      return;
    }
    await send(command, true);
  };

  const press = async (command: WorktreeLayoutCommand) => {
    if (saving) return;
    setSaving(true);
    // A promise's finally, not a try statement, which the React Compiler cannot lower.
    const run = command.approved
      ? readEnvironmentScope(environmentId, AuthTerminalOperateScope)
        ? send(command, false)
        : Promise.resolve()
      : approve(command);
    await run.finally(() => {
      setSaving(false);
      refresh();
    });
  };

  return (
    <SettingsSectionViews
      sectionId="project-worktree-layout"
      environmentId={environmentId}
      projectId={member.id}
    >
      <GroupedSection
        key="worktree-layout"
        title={m(WORKTREE_LAYOUT_COPY.title)}
        footer={[denial ?? m(WORKTREE_LAYOUT_COPY.intro), props.label].filter(Boolean).join("\n")}
        problem={canApprove ? (error ?? undefined) : m(WORKTREE_LAYOUT_COPY.cannotApprove)}
      >
        {commands.map((command) => (
          <GroupedRow
            key={command.kind}
            title={m(LAYOUT_COMMAND_TITLES[command.kind])}
            subtitle={`${m(LAYOUT_COMMAND_WHEN[command.kind])}\n${command.command}`}
            detail={m(
              denial !== undefined
                ? WORKTREE_LAYOUT_COPY.off
                : command.approved
                  ? WORKTREE_LAYOUT_COPY.approved
                  : WORKTREE_LAYOUT_COPY.needsApproval,
            )}
          />
        ))}
        {commands.map((command) => (
          <GroupedRow
            key={`${command.kind}:action`}
            title={`${m(command.approved ? WORKTREE_LAYOUT_COPY.revoke : WORKTREE_LAYOUT_COPY.approve)} · ${m(LAYOUT_COMMAND_TITLES[command.kind])}`}
            tint={command.approved ? theme.danger : theme.primary}
            disabled={
              !canApprove || saving || result.waiting || (!command.approved && denial !== undefined)
            }
            onPress={() => void press(command)}
          />
        ))}
      </GroupedSection>
    </SettingsSectionViews>
  );
}
