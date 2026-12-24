import { describe, expect, it } from "@rstest/core";
import type { PluginModelRole, ServerProvider } from "@t3tools/contracts";
import { pickModelRoleSeat, resolveModelRoles, type ModelRoleEnvironment } from "./modelRoles.ts";

const effort = (...ids: string[]) => ({
  optionDescriptors: [
    {
      id: "effort",
      label: "Effort",
      type: "select",
      options: ids.map((id) => ({ id, label: id, ...(id === "medium" && { isDefault: true }) })),
      currentValue: "medium",
    },
    { id: "fastMode", label: "Fast", type: "boolean", currentValue: true },
  ],
});
const provider = (instanceId: string, slugs: string[], extra: object = {}) =>
  ({
    instanceId,
    driver: "codex",
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated" },
    models: slugs.map((slug) => ({
      slug,
      name: slug,
      isCustom: false,
      capabilities: effort("low", "medium", "high"),
    })),
    skills: [],
    ...extra,
  }) as unknown as ServerProvider;

const role = (kind: PluginModelRole["kind"], defaults: PluginModelRole["defaults"]) => ({
  pluginId: "t3/demo",
  available: true,
  modelRoles: [{ localId: "builders", title: "Builders", kind, defaults }],
});
const environment = (
  providers: ServerProvider[],
  overrides: Partial<ModelRoleEnvironment> = {},
): ModelRoleEnvironment => ({
  providers,
  capableInstanceIds: new Set(providers.map(({ instanceId }) => instanceId)),
  settings: { pluginModelRoles: {}, providerModelPreferences: null },
  ...overrides,
});
const saved = (seats: unknown) =>
  ({
    pluginModelRoles: { "t3/demo/builders": seats },
    providerModelPreferences: null,
  }) as unknown as ModelRoleEnvironment["settings"];

describe("model roles", () => {
  it("resolves a default on the caller's provider, at the nearest effort it offers", () => {
    const [resolved] = resolveModelRoles(
      [role("pool", [{ kind: "model", model: "opus", effort: "max" }])],
      environment([provider("a", ["opus"]), provider("b", ["vendor/opus", "opus"])], {
        preferredInstanceId: "b" as never,
      }),
    );
    expect(resolved?.seats).toEqual([
      {
        kind: "model",
        selection: { instanceId: "b", model: "opus", options: [{ id: "effort", value: "high" }] },
      },
    ] as never);
    expect(resolved?.chosen).toBe(false);
  });

  it("follows the user's choice, and tells what changed when it stops working", () => {
    const seats = [
      { kind: "model", selection: { instanceId: "a", model: "gone" } },
      { kind: "model", selection: { instanceId: "off", model: "opus" } },
      { kind: "model", selection: { instanceId: "a", model: "opus" } },
    ];
    const live = environment(
      [provider("a", ["opus"]), provider("off", ["opus"], { enabled: false })],
      {
        settings: saved(seats),
      },
    );
    const [pool] = resolveModelRoles([role("pool", [{ kind: "inherit" }])], live);
    expect(pool?.seats.map(({ kind }) => kind)).toEqual(["unavailable", "unavailable", "model"]);
    const picked = pickModelRoleSeat(pool!, undefined);
    expect(picked).toMatchObject({ type: "picked", seat: 3 });
    expect(JSON.stringify(picked)).toContain("a/gone");

    // A panel must keep its size, so the missing seat runs on the parent's model.
    const [panel] = resolveModelRoles([role("panel", [{ kind: "inherit" }])], live);
    expect(pickModelRoleSeat(panel!, undefined)).toMatchObject({ type: "refused" });
    expect(pickModelRoleSeat(panel!, 9)).toMatchObject({ type: "refused" });
    const seat = pickModelRoleSeat(panel!, 1);
    expect(seat).toMatchObject({ type: "picked", seat: 1, target: { kind: "inherit" } });
  });

  it("offers no roles of a plugin that is not running", () => {
    const plugin = { ...role("pool", [{ kind: "inherit" }]), available: false };
    expect(resolveModelRoles([plugin], environment([]))).toEqual([]);
  });
});
