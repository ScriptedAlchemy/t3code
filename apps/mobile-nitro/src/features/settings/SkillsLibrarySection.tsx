import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { pluginCommandProblem } from "@t3tools/client-runtime/pluginCatalog/actions";
import {
  filterSkillsLibraryIssues,
  reconcileSkillsLibrary,
  skillsLibraryCanSwitch,
  skillsLibraryIssues,
  skillsLibraryIssueSummary,
  skillsLibraryNeedsRefresh,
} from "@t3tools/client-runtime/skills-library-issues";
import { runAtomCommand, type AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { useNavigation, useRoute } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";
import { useState } from "react";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { ActionRow, FieldRow, Note, SettingsPage, ToggleRow } from "./controls.tsx";

const outcome = (result: AtomCommandResult<unknown, unknown>) => {
  const problem = pluginCommandProblem(result, mNow);
  return problem === null
    ? ({ _tag: "Success" } as const)
    : ({ _tag: "Failure", problem } as const);
};

/** apps/mobile's skills library controls: the switch, Refresh, and the issues to fix. */
export function SkillsLibrarySection(props: {
  readonly environmentId: EnvironmentId;
  readonly config: ServerConfig;
}) {
  const { environmentId, config } = props;
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const statusAtom = serverEnvironment.skillsLibraryStatus({ environmentId, input: {} });
  const result = useAtomValue(statusAtom);
  const reread = useAtomRefresh(statusAtom);
  const status = AsyncResult.getOrElse(result, () => null);
  const allowed = useAtomValue(serverEnvironment.updateSettings.permissionAtom(environmentId));
  const canWrite = useEnvironmentScope(environmentId, AuthSettingsWriteScope) && allowed;
  const canRefresh = useAtomValue(
    serverEnvironment.refreshSkillsLibrary.permissionAtom(environmentId),
  );
  const managed = isManagedSettingPath(config.managedPolicy, "skillsLibraryEnabled");
  const canSwitch = skillsLibraryCanSwitch({ canWrite, canRefresh, managed });
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  if (config.environment.capabilities.skillsLibrary !== true) return null;
  const enabled = config.settings.skillsLibraryEnabled;
  const failure = problem ?? (result._tag === "Failure" ? pluginCommandProblem(result, m) : null);
  const summary = status ? skillsLibraryIssueSummary(status, m) : null;
  const reconcile = async (next?: boolean) => {
    if (pending || !canRefresh || (next !== undefined && !canSwitch)) return;
    setPending(true);
    setProblem(null);
    const found = await reconcileSkillsLibrary({
      ...(next === undefined ? {} : { next }),
      save: async (skillsLibraryEnabled) =>
        outcome(
          await runAtomCommand(
            appAtomRegistry,
            serverEnvironment.updateSettings,
            { environmentId, input: { patch: { skillsLibraryEnabled } } },
            { reportFailure: false },
          ),
        ),
      refresh: async () =>
        outcome(
          await runAtomCommand(
            appAtomRegistry,
            serverEnvironment.refreshSkillsLibrary,
            { environmentId, input: {} },
            { reportFailure: false },
          ),
        ),
    });
    setPending(false);
    setProblem(found);
    reread();
  };
  return (
    <GroupedSection
      separated
      problem={failure ?? undefined}
      footer={
        managed
          ? m(msg`Managed by ${{ organization: config.managedPolicy?.organization }}.`)
          : canWrite && canRefresh
            ? m(
                msg(
                  "Share skills across providers and accounts. Off restores separate skill folders.",
                ),
              )
            : m(msg("This connection cannot change environment settings."))
      }
    >
      <ToggleRow
        key="enabled"
        title={m(msg("Skills library"))}
        value={enabled}
        disabled={pending || !canSwitch}
        onChange={(next) => void reconcile(next)}
      />
      {canRefresh && skillsLibraryNeedsRefresh({ enabled, failed: failure !== null, status }) ? (
        <ActionRow
          key="refresh"
          icon="arrow.clockwise"
          title={m(msg("Refresh skills library"))}
          line={m(msg("Update shared folders after fixing an issue or adding a skill."))}
          busy={pending}
          spinner
          onPress={() => void reconcile()}
        />
      ) : null}
      {summary ? (
        <GroupedRow
          key="issues"
          icon="exclamationmark.triangle"
          title={m(msg("Skill issues"))}
          subtitle={summary}
          chevron
          onPress={() => navigation.push("SkillsLibraryIssues", { environmentId })}
        />
      ) : null}
    </GroupedSection>
  );
}

/** apps/mobile's SkillsLibraryIssuesRouteScreen. */
export function SkillsLibraryIssuesScreen() {
  const m = useMessages();
  const { environmentId } = useRoute().params as SettingsRoutes["SkillsLibraryIssues"];
  const result = useAtomValue(serverEnvironment.skillsLibraryStatus({ environmentId, input: {} }));
  const status = AsyncResult.getOrElse(result, () => null);
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  const issues = filterSkillsLibraryIssues(status ? skillsLibraryIssues(status, m) : [], query);
  return (
    <View layout={{ flex: 1 }}>
      <NavigationBar itemStyle="standard" title={{ text: m(msg("Skill issues")) }} />
      <SettingsPage>
        <GroupedSection key="search">
          <FieldRow
            placeholder={m(msg("Search skills or paths"))}
            defaultValue={query}
            verbatim
            onChange={setQuery}
          />
        </GroupedSection>
        {result._tag === "Failure" ? (
          <Note key="problem" tone="danger">
            {pluginCommandProblem(result, m) ?? ""}
          </Note>
        ) : null}
        <GroupedSection
          key="issues"
          separated
          footer={m(msg("Fix them, then refresh the skills library."))}
        >
          {issues.length === 0 ? (
            <GroupedRow
              key="empty"
              disabled
              title={
                !status
                  ? m(msg("Loading…"))
                  : query.trim()
                    ? m(msg("No issues match"))
                    : m(msg("No skill issues"))
              }
            />
          ) : (
            issues.flatMap((issue) => [
              <GroupedRow
                key={issue.key}
                title={issue.name}
                subtitle={issue.kind}
                icon={open === issue.key ? "chevron.up" : "chevron.down"}
                onPress={() => setOpen(open === issue.key ? null : issue.key)}
              />,
              ...(open === issue.key
                ? [
                    <GroupedRow
                      key={`${issue.key}:details`}
                      title={[...issue.paths, issue.guidance].join("\n")}
                      titleLines={0}
                      disabled
                    />,
                  ]
                : []),
            ])
          )}
        </GroupedSection>
      </SettingsPage>
    </View>
  );
}
