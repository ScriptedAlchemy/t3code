import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import {
  modelEvaluationClearConfirmation,
  modelEvaluationGuidanceKey,
  modelEvaluationGuidanceText,
  modelEvaluationRecordText,
  modelEvaluationReportNotes,
  modelEvaluationsCanClear,
} from "@t3tools/client-runtime/modelEvaluations";
import { pluginCommandProblem } from "@t3tools/client-runtime/pluginCatalog/actions";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ModelEvaluationGuidance } from "@t3tools/contracts/modelEvaluation";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { useState } from "react";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { modelEvaluations } from "../../state/modelEvaluations.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentProjects } from "../../state/threads.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { confirmAlert, showAlert } from "../../ui/uikit.ts";
import { ActionRow, Note } from "./controls.tsx";
import { SelectRow } from "./PluginSelectRow.tsx";

/** apps/mobile's project guidance: a project's scores, learned guidance and recent evaluations. */
export function EvaluationReport(props: {
  readonly environmentId: EnvironmentId;
  readonly enabled: boolean;
  readonly active: boolean;
}) {
  const m = useMessages();
  const projects = useAtomValue(environmentProjects.projectsAtom).filter(
    (project) =>
      project.environmentId === props.environmentId &&
      !project.isScratch &&
      project.archivedAt == null,
  );
  const [picked, setPicked] = useState<ProjectId | null>(null);
  const project = projects.find(({ id }) => id === picked);
  return (
    <>
      <GroupedSection
        key="project"
        footer={
          project ? undefined : m(msg("Choose a project to view its evaluations and guidance."))
        }
      >
        <SelectRow
          label={m(msg("Project guidance"))}
          selected={project?.id ?? ""}
          placeholder={m(msg("Choose a project"))}
          disabled={projects.length === 0}
          options={projects.map(({ id, title }) => ({ value: id, label: title }))}
          onSelect={(id) => setPicked(projects.find((entry) => entry.id === id)?.id ?? null)}
        />
      </GroupedSection>
      {project ? (
        <ProjectReport
          key={project.id}
          environmentId={props.environmentId}
          projectId={project.id}
          projectTitle={project.title}
          enabled={props.enabled}
          active={props.active}
        />
      ) : null}
    </>
  );
}

function ProjectReport(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly projectTitle: string;
  readonly enabled: boolean;
  readonly active: boolean;
}) {
  const { environmentId, projectId } = props;
  const m = useMessages();
  const atom = modelEvaluations.list({ environmentId, input: { projectId } });
  const result = useAtomValue(atom);
  const refresh = useAtomRefresh(atom);
  const report = AsyncResult.getOrElse(result, () => null);
  const canClear = useAtomValue(modelEvaluations.clear.permissionAtom(environmentId));
  const [clearing, setClearing] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const busy = clearing || result.waiting;
  const clear = async () => {
    const question = modelEvaluationClearConfirmation(props.projectTitle);
    const confirmed = await confirmAlert({
      title: mNow(question.title),
      message: mNow(question.message),
      confirmTitle: mNow(question.confirm),
      destructive: question.destructive,
    });
    if (!confirmed) return;
    setClearing(true);
    const outcome = await runAtomCommand(
      appAtomRegistry,
      modelEvaluations.clear,
      { environmentId, input: { projectId } },
      { reportFailure: false },
    );
    setClearing(false);
    const problem = pluginCommandProblem(outcome, mNow);
    if (problem !== null) void showAlert(mNow(msg("Could not clear evaluations")), problem);
  };
  const failure = result._tag === "Failure" ? pluginCommandProblem(result, m) : null;
  return (
    <>
      <GroupedSection key="report" separated problem={failure ?? undefined}>
        <ActionRow
          key="refresh"
          icon="arrow.clockwise"
          title={m(msg("Refresh"))}
          busyTitle={m(msg("Loading evaluations…"))}
          busy={busy}
          spinner
          onPress={refresh}
        />
        <ActionRow
          key="clear"
          icon="trash"
          destructive
          title={m(msg("Clear history"))}
          disabled={!modelEvaluationsCanClear({ allowed: canClear, busy, report })}
          onPress={() => void clear()}
        />
      </GroupedSection>
      {report && !failure
        ? modelEvaluationReportNotes(report, props, m).map((note) => <Note key={note}>{note}</Note>)
        : null}
      {report && !failure
        ? report.guidance.map((guidance) => (
            <GuidanceCard key={modelEvaluationGuidanceKey(guidance)} guidance={guidance} />
          ))
        : null}
      {report && !failure && report.records.length > 0 ? (
        <GroupedSection key="history" separated>
          <GroupedRow
            key="toggle"
            icon={showHistory ? "chevron.up" : "chevron.down"}
            title={
              showHistory
                ? m(msg`Hide recent evaluations (${{ count: report.records.length }})`)
                : m(msg`Show recent evaluations (${{ count: report.records.length }})`)
            }
            onPress={() => setShowHistory(!showHistory)}
          />
          {showHistory
            ? report.records.map((record) => {
                const text = modelEvaluationRecordText(record, formatTime, m);
                return (
                  <GroupedRow
                    key={record.runId}
                    title={text.title}
                    subtitle={text.lines.join("\n")}
                    subtitleLines={0}
                    disabled
                  />
                );
              })
            : null}
        </GroupedSection>
      ) : null}
    </>
  );
}

const formatTime = (at: string) => new Date(at).toLocaleString();

function GuidanceCard({ guidance }: { readonly guidance: ModelEvaluationGuidance }) {
  const m = useMessages();
  const [expanded, setExpanded] = useState(false);
  const text = modelEvaluationGuidanceText(guidance, m);
  return (
    <GroupedSection separated>
      <GroupedRow
        key="summary"
        icon={expanded ? "chevron.up" : "chevron.down"}
        title={text.title}
        titleLines={0}
        subtitle={text.summary}
        onPress={() => setExpanded(!expanded)}
      />
      {expanded ? (
        <GroupedRow
          key="details"
          title={[
            ...text.details,
            ...text.observations.map(({ title, items }) =>
              [title, ...items.map((item) => `• ${item}`)].join("\n"),
            ),
          ].join("\n\n")}
          titleLines={0}
          disabled
        />
      ) : null}
    </GroupedSection>
  );
}
