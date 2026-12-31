import { useAtomValue } from "@effect/atom-react";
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
import { msg, useMessages } from "gt-react-native";
import { useState } from "react";
import { Alert } from "react-native";

import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { appAtomRegistry } from "../../state/atom-registry";
import { filesystemEnvironment } from "../../state/filesystem";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSectionViews } from "./components/SettingsSectionViews";

/**
 * The worktree layout commands each checkout's `t3.json` declares, and whether they may run, as
 * web's project settings list them. Approving lets a command run on the machine, so it stays a
 * native control: the user agrees to the exact text shown, which is read again from the project
 * after they agree, with terminal access and the administrator's policy checked then too.
 */
export function ProjectWorktreeLayout(props: {
  readonly members: ReadonlyArray<EnvironmentProject>;
  readonly labelOf: (member: EnvironmentProject) => string | undefined;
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
  const canApprove = useEnvironmentScope(environmentId, AuthTerminalOperateScope);
  const configAtom = serverEnvironment.configValueAtom(environmentId);
  const policy = useAtomValue(configAtom, (config) => config?.managedPolicy);
  const denial = managedCapabilityDenial(policy, "worktreeLayoutCommands", m);
  const query = useEnvironmentQuery(
    filesystemEnvironment.layoutCommands({ environmentId, input: { projectId: member.id } }),
  );
  const [saving, setSaving] = useState(false);
  const commands = query.data?.commands ?? [];
  if (query.data === null && query.error !== null)
    return (
      <SettingsSectionViews
        sectionId="project-worktree-layout"
        environmentId={environmentId}
        projectId={member.id}
      >
        <SettingsSection title={m(WORKTREE_LAYOUT_COPY.title)}>
          <ListRowLayout label={m(WORKTREE_LAYOUT_COPY.loadFailed)} problem={query.error} />
          <ListActionRow label={m(WORKTREE_LAYOUT_COPY.retry)} onPress={query.refresh} />
        </SettingsSection>
      </SettingsSectionViews>
    );
  // Most projects declare none, and then there is nothing to show.
  if (commands.length === 0) return null;

  const deniedNow = () =>
    managedCapabilityDenial(
      appAtomRegistry.get(configAtom)?.managedPolicy,
      "worktreeLayoutCommands",
      m,
    ) !== undefined;

  const send = async (command: WorktreeLayoutCommand, approved: boolean) => {
    const result = await runAtomCommand(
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
    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      Alert.alert(
        m(approved ? WORKTREE_LAYOUT_COPY.approveFailed : WORKTREE_LAYOUT_COPY.revokeFailed),
        error instanceof Error ? error.message : "",
      );
    }
  };

  const approve = async (command: WorktreeLayoutCommand) => {
    const agreed = await new Promise<boolean>((resolve) =>
      Alert.alert(
        m(WORKTREE_LAYOUT_COPY.confirm),
        command.command,
        [
          { text: m(msg("Cancel")), style: "cancel", onPress: () => resolve(false) },
          { text: m(WORKTREE_LAYOUT_COPY.approve), onPress: () => resolve(true) },
        ],
        { cancelable: true, onDismiss: () => resolve(false) },
      ),
    );
    if (!agreed) return;
    // The project's file may have changed while the question was open: approve only what was read.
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
      denied: deniedNow(),
      shown: command.command,
      current,
    };
    if (!mayApproveLayoutCommand(check)) {
      if (current !== null && current !== command.command)
        Alert.alert(m(WORKTREE_LAYOUT_COPY.approveFailed), m(WORKTREE_LAYOUT_COPY.changed));
      query.refresh();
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
      query.refresh();
    });
  };

  return (
    <SettingsSectionViews
      sectionId="project-worktree-layout"
      environmentId={environmentId}
      projectId={member.id}
    >
      <SettingsSection
        title={m(WORKTREE_LAYOUT_COPY.title)}
        footer={[denial ?? m(WORKTREE_LAYOUT_COPY.intro), props.label].filter(Boolean).join("\n")}
        {...(!canApprove ? { problem: m(WORKTREE_LAYOUT_COPY.cannotApprove) } : {})}
      >
        {commands.map((command) => (
          <ListRowLayout
            key={command.kind}
            label={m(LAYOUT_COMMAND_TITLES[command.kind])}
            detail={m(
              denial !== undefined
                ? WORKTREE_LAYOUT_COPY.off
                : command.approved
                  ? WORKTREE_LAYOUT_COPY.approved
                  : WORKTREE_LAYOUT_COPY.needsApproval,
            )}
            description={`${m(LAYOUT_COMMAND_WHEN[command.kind])}\n${command.command}`}
          />
        ))}
        {commands.map((command) => (
          <ListActionRow
            key={`${command.kind}:action`}
            label={`${m(command.approved ? WORKTREE_LAYOUT_COPY.revoke : WORKTREE_LAYOUT_COPY.approve)} · ${m(LAYOUT_COMMAND_TITLES[command.kind])}`}
            tone={command.approved ? "danger" : "default"}
            disabled={
              !canApprove ||
              saving ||
              query.isPending ||
              (!command.approved && denial !== undefined)
            }
            onPress={() => void press(command)}
          />
        ))}
        {query.error ? <ListRowLayout label={query.error} /> : null}
      </SettingsSection>
    </SettingsSectionViews>
  );
}
