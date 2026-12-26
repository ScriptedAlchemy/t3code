import { describe, expect, it } from "@rstest/core";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { PluginModelRole } from "@t3tools/contracts/plugins";
import type { ResolvedModelRole } from "@t3tools/shared/modelRoles";

import { rolesAtEffort } from "./PluginModelRoles.logic";

const selection = (model: string, effort?: string) =>
  ({
    instanceId: "codex",
    model,
    options: effort === undefined ? [] : [{ id: "effort", value: effort }],
  }) as unknown as ModelSelection;
const role = (id: string, kind: PluginModelRole["kind"], seats: ResolvedModelRole["seats"]) =>
  ({ id, chosen: false, role: { kind }, seats }) as unknown as ResolvedModelRole;
const gone = {
  kind: "unavailable",
  wanted: "gone",
  reason: "",
  problem: "default-not-offered",
} as const;
const efforts = (...ids: string[]) => [
  {
    id: "effort",
    label: "Effort",
    type: "select" as const,
    options: ids.map((id) => ({ id, label: id })),
  },
];

describe("setting one reasoning level", () => {
  it("keeps a panel's size and gives each model the nearest level it has", () => {
    const { changes, incomplete } = rolesAtEffort(
      [
        role("panel", "panel", [
          { kind: "model", selection: selection("wide", "high") },
          gone,
          { kind: "inherit" },
        ]),
        role("pool", "pool", [
          gone,
          { kind: "model", selection: selection("narrow", "high") },
          { kind: "model", selection: selection("plain") },
        ]),
        // An automatic seat must stay automatic, or it stops following the user's providers.
        role("auto", "panel", [
          { kind: "model", selection: selection("wide", "high"), auto: { effort: "high" } },
        ]),
        role("same", "pool", [{ kind: "model", selection: selection("wide", "low") }]),
      ],
      {},
      "low",
      ({ model }) =>
        model === "wide"
          ? efforts("low", "medium", "high")
          : model === "narrow"
            ? efforts("medium", "high")
            : [],
    );
    expect(changes).toEqual({
      auto: [{ kind: "auto", effort: "low" }],
      panel: [
        { kind: "model", selection: selection("wide", "low") },
        { kind: "inherit" },
        { kind: "inherit" },
      ],
      pool: [
        { kind: "model", selection: selection("narrow", "medium") },
        { kind: "model", selection: selection("plain") },
      ],
    });
    expect(incomplete).toBe(2);
  });
});
