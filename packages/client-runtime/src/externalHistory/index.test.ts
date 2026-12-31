import { describe, expect, it } from "@rstest/core";
import type { ManagedPolicySummary } from "@t3tools/contracts/managedPolicy";
import type { ServerSettingsPatch } from "@t3tools/contracts/settings";
import { mSource } from "gt-i18n";

import { type ExternalHistoryAccess, externalHistoryLock, saveExternalHistory } from "./index.ts";

const managed = (lockedSettings: string[]): ManagedPolicySummary => ({
  organization: "Acme",
  lockedSettings,
});
const reason = (access: ExternalHistoryAccess) => {
  const lock = externalHistoryLock(access);
  return lock && mSource(lock);
};

describe("external history permission", () => {
  it("names the organization when a policy locks the setting or any parent of it", () => {
    for (const locked of ["externalHistory.enabled", "externalHistory"])
      expect(reason({ config: { managedPolicy: managed([locked]) }, canWrite: true })).toBe(
        "Managed by Acme.",
      );
    expect(
      reason({ config: { managedPolicy: managed(["skillsLibraryEnabled"]) }, canWrite: true }),
    ).toBeNull();
  });

  it("puts the policy before missing access, and denies settings that have not loaded", () => {
    expect(reason({ config: {}, canWrite: false })).toBe(
      "This connection cannot change environment settings.",
    );
    expect(
      reason({ config: { managedPolicy: managed(["externalHistory"]) }, canWrite: false }),
    ).toBe("Managed by Acme.");
    for (const config of [null, undefined])
      expect(reason({ config, canWrite: true })).toBe(
        "The environment's settings haven't loaded yet.",
      );
  });

  it("checks the access current when a retained change is sent", async () => {
    const sent: ServerSettingsPatch[] = [];
    const send = async (patch: ServerSettingsPatch) => {
      sent.push(patch);
      return "saved";
    };
    // The change a control kept from a render where it was allowed.
    let access: ExternalHistoryAccess = { config: {}, canWrite: true };
    const change = (enabled: boolean) => saveExternalHistory(() => access, enabled, send);
    for (const revoked of [
      { config: { managedPolicy: managed(["externalHistory.enabled"]) }, canWrite: true },
      { config: {}, canWrite: false },
      { config: null, canWrite: true },
    ]) {
      access = revoked;
      expect(change(true)).toBeNull();
    }
    expect(sent).toEqual([]);
    access = { config: {}, canWrite: true };
    expect(await change(false)).toBe("saved");
    expect(sent).toEqual([{ externalHistory: { enabled: false } }]);
  });
});
