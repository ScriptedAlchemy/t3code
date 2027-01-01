import { describe, expect, it } from "@rstest/core";
import type {
  ModelEvaluationGuidance,
  ModelEvaluationRecord,
  ModelEvaluationReport,
} from "@t3tools/contracts/modelEvaluation";

import {
  modelEvaluationClearConfirmation,
  modelEvaluationGuidanceText,
  modelEvaluationRecordText,
  modelEvaluationReportNotes,
  modelEvaluationsCanClear,
} from "./index.ts";

const selection = { instanceId: "codex", model: "gpt" };
const scores = {
  taskCompletion: 3,
  correctness: null,
  instructionFollowing: 4,
  verification: null,
};
const record = {
  runId: "run-1",
  scope: "turn",
  modelSelection: selection,
  evaluatorSelection: { instanceId: "claude", model: "judge" },
  rubricVersion: "v2",
  at: "2026-12-31T00:00:00.000Z",
  status: "scored",
  reason: null,
  verdict: { scores, rationale: { text: "Finished with tests." } },
} as unknown as ModelEvaluationRecord;
const report = (records: ReadonlyArray<ModelEvaluationRecord>) =>
  ({ records, guidance: [], windowLimit: 50 }) as unknown as ModelEvaluationReport;

describe("model evaluation reports", () => {
  it("clears only with the grant, saved history and nothing in flight, after a destructive question", () => {
    expect(modelEvaluationsCanClear({ allowed: true, busy: false, report: report([record]) })).toBe(
      true,
    );
    for (const blocked of [
      { allowed: false, busy: false, report: report([record]) },
      { allowed: true, busy: true, report: report([record]) },
      { allowed: true, busy: false, report: report([]) },
      { allowed: true, busy: false, report: null },
    ])
      expect(modelEvaluationsCanClear(blocked)).toBe(false);
    const question = modelEvaluationClearConfirmation("Shop");
    expect(question.destructive).toBe(true);
    expect(question.message).toBe("This deletes this project's saved scores and learned guidance.");
  });

  it("says when scoring is off or nothing has been saved yet", () => {
    expect(modelEvaluationReportNotes(report([]), { enabled: false, active: true })).toEqual([
      "Up to 50 evaluations from the past 90 days. Scores use 0–4; unknown dimensions stay unscored. Small samples and judge opinions are advisory.",
      "Evaluations are off; saved history is still available.",
      "No evaluations yet. Complete a task with evaluations enabled to collect scores.",
    ]);
    expect(modelEvaluationReportNotes(report([]), { enabled: true, active: false }).at(-1)).toBe(
      "No saved evaluations for this project.",
    );
    expect(
      modelEvaluationReportNotes(report([record]), { enabled: true, active: true }),
    ).toHaveLength(1);
  });

  it("lists a scored run's scores and a skipped run's reason", () => {
    const scored = modelEvaluationRecordText(record, (at) => at.slice(0, 10));
    expect(scored.title).toBe("gpt (codex)");
    expect(scored.lines[0]).toBe("turn · scored · 2026-12-31");
    expect(scored.lines).toContain("Judge: judge (claude) · v2");
    expect(scored.lines).toContain("Finished with tests.");
    expect(scored.lines.some((line) => line.includes(": 3 / 4"))).toBe(true);
    const skipped = modelEvaluationRecordText(
      { ...record, status: "skipped", verdict: null, reason: "No changes" },
      (at) => at,
    );
    expect(skipped.lines.some((line) => line.includes("/ 4"))).toBe(false);
    expect(skipped.lines.at(-1)).toBe("No changes");
  });

  it("shows only the observations a model has", () => {
    const guidance = {
      scope: "turn",
      modelSelection: selection,
      evaluatorSelection: selection,
      rubricVersion: "v2",
      taskCategory: "coding",
      sampleCount: 0,
      insufficientEvidenceCount: 2,
      meanScores: scores,
      scoreCounts: { taskCompletion: 1, correctness: 0, instructionFollowing: 1, verification: 0 },
      confidence: "provisional",
      promptChars: { min: 0, median: 0, max: 0 },
      strengths: ["Writes tests"],
      weaknesses: [],
      promptAdvice: [],
    } as unknown as ModelEvaluationGuidance;
    const text = modelEvaluationGuidanceText(guidance);
    expect(text.title).toBe("gpt (codex) · coding · turn");
    expect(text.summary).toBe("0 scored · provisional");
    expect(text.observations).toEqual([{ title: "Observed strengths", items: ["Writes tests"] }]);
    expect(text.details.some((line) => line.startsWith("Observed prompt lengths"))).toBe(false);
  });
});
