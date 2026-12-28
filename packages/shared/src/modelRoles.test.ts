import { describe, expect, it } from "@rstest/core";
import type { PluginModelRole } from "@t3tools/contracts/plugins";
import type { ServerProvider } from "@t3tools/contracts/server";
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
const settings = (overrides: object) =>
  ({
    pluginModelRoles: {},
    pluginModelExclusions: {},
    providerModelPreferences: null,
    favorites: null,
    ...overrides,
  }) as unknown as ModelRoleEnvironment["settings"];
const saved = (seats: unknown) => settings({ pluginModelRoles: { "t3/demo/builders": seats } });
const chosen = (instanceId: string, model: string, options?: unknown) => ({
  kind: "model",
  selection: { instanceId, model, ...(options === undefined ? {} : { options }) },
});
const models = (role: ReturnType<typeof resolveModelRoles>[number] | undefined) =>
  role?.seats.map((seat) =>
    seat.kind === "model" ? `${seat.selection.instanceId}/${seat.selection.model}` : seat.kind,
  );
const environment = (
  providers: ServerProvider[],
  overrides: Partial<ModelRoleEnvironment> = {},
): ModelRoleEnvironment => ({
  providers,
  capableInstanceIds: new Set(providers.map(({ instanceId }) => instanceId)),
  settings: settings({}),
  ...overrides,
});
describe("model roles", () => {
  it("resolves a default on the caller's provider, at the nearest effort it offers", () => {
    const [resolved] = resolveModelRoles(
      [role("pool", [{ kind: "model", model: "opus", effort: "max" }])],
      environment([provider("a", ["opus"]), provider("b", ["vendor/opus", "opus"])], {
        parentSelection: { instanceId: "b", model: "other" } as never,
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
      { kind: "model", selection: { instanceId: "off", model: "sonnet" } },
      { kind: "model", selection: { instanceId: "a", model: "opus" } },
    ];
    const live = environment(
      [
        provider("a", ["opus"]),
        provider("off", ["sonnet"], {
          enabled: false,
          availability: "unavailable",
          unavailableReason: "Driver failed to create instance.",
          auth: { status: "unauthenticated" },
        }),
      ],
      {
        settings: saved(seats),
      },
    );
    const [pool] = resolveModelRoles([role("pool", [{ kind: "inherit" }])], live);
    expect(pool?.seats.map(({ kind }) => kind)).toEqual(["unavailable", "unavailable", "model"]);
    // Being off is the one thing to fix; the rest only follows from it.
    expect(pool?.seats[1]).toMatchObject({
      reason: "Its provider is turned off.",
      problem: "provider-off",
    });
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

  it("picks automatic seats from the providers there are now, one per maker", () => {
    const panel = role("panel", [
      { kind: "auto", effort: "high" },
      { kind: "auto" },
      { kind: "auto" },
    ]);
    const parentSelection = { instanceId: "a", model: "claude-opus-9" } as never;
    const a = provider("a", ["claude-sonnet-9", "claude-opus-9"]);
    expect(models(resolveModelRoles([panel], environment([a], { parentSelection }))[0])).toEqual([
      "a/claude-opus-9",
    ]);
    // New providers from other harnesses count at once, and a starred model beats a default.
    const live = [a, provider("b", ["gpt-9", "gpt-9-mini"]), provider("c", ["x/brandnew-1"])];
    const favorites = [{ provider: "b", model: "gpt-9-mini" }];
    const now = environment(live, { parentSelection, settings: settings({ favorites }) });
    expect(models(resolveModelRoles([panel], now)[0])).toEqual([
      "a/claude-opus-9",
      "b/gpt-9-mini",
      "c/x/brandnew-1",
    ]);
    const without = environment(live, {
      parentSelection,
      settings: settings({ pluginModelExclusions: { "t3/demo": ["GPT-9"] } }),
    });
    expect(models(resolveModelRoles([panel], without)[0])).toEqual([
      "a/claude-opus-9",
      "c/x/brandnew-1",
    ]);
    expect(models(resolveModelRoles([panel], environment([]))[0])).toEqual(["inherit"]);
  });

  it("finds a chosen model on another provider when its own is gone, unless it is excluded", () => {
    const options = [
      { id: "effort", value: "high" },
      { id: "gone", value: "x" },
    ];
    const seats = [chosen("removed", "opus", options)];
    const pool = role("pool", [{ kind: "inherit" }]);
    const live = [provider("a", ["vendor/opus"])];
    const [moved] = resolveModelRoles([pool], environment(live, { settings: saved(seats) }));
    expect(moved?.seats[0]).toMatchObject({
      kind: "model",
      selection: { instanceId: "a", options: [{ id: "effort", value: "high" }] },
      note: expect.stringContaining("removed/opus"),
    });
    expect(pickModelRoleSeat(moved!, undefined)).toMatchObject({
      note: expect.stringContaining("on a"),
    });

    // Another harness can run the same model but name its reasoning option differently.
    const [first] = effort("low", "medium", "high").optionDescriptors;
    const renamed = provider("other", [], {
      driver: "pi",
      models: [
        {
          slug: "opus",
          name: "opus",
          isCustom: false,
          capabilities: { optionDescriptors: [{ ...first, id: "thinking" }] },
        },
      ],
    });
    const pick = (providers: ServerProvider[]) =>
      resolveModelRoles([pool], environment(providers, { settings: saved(seats) }))[0]?.seats[0];
    expect(pick([renamed])).toMatchObject({
      selection: { instanceId: "other", options: [{ id: "thinking", value: "high" }] },
    });
    expect(pick([renamed, ...live])).toMatchObject({ selection: { instanceId: "a" } });

    const [excluded] = resolveModelRoles(
      [pool],
      environment(live, {
        settings: {
          ...saved([chosen("a", "vendor/opus")]),
          pluginModelExclusions: { "t3/demo": ["opus"] },
        },
      }),
    );
    expect(models(excluded)).toEqual(["unavailable"]);
  });

  it("offers no roles of a plugin that is not running", () => {
    const plugin = { ...role("pool", [{ kind: "inherit" }]), available: false };
    expect(resolveModelRoles([plugin], environment([]))).toEqual([]);
  });
});
