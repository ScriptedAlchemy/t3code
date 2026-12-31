import { describe, expect, it } from "@rstest/core";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";

import { settingsSectionOwner } from "./settingsSectionOwner";

const target = { environmentId: EnvironmentId.make("env"), projectId: ProjectId.make("p") };

describe("settings section owner", () => {
  it("binds one target, and none on a device page or across several", () => {
    expect(settingsSectionOwner({ deviceOnly: false, targets: [target] })).toEqual(target);
    expect(settingsSectionOwner({ deviceOnly: true, targets: [target] })).toBeNull();
    expect(settingsSectionOwner({ deviceOnly: false, targets: [target, target] })).toBeNull();
    expect(settingsSectionOwner(null)).toBeNull();
  });
});
