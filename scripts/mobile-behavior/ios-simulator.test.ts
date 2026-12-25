import { expect, it } from "effect-rstest";

import { selectIosSimulator } from "./ios-simulator.ts";

const pro = {
  identifier: "com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro",
  name: "iPhone 17 Pro",
  productFamily: "iPhone",
};
const otherPhone = {
  identifier: "com.apple.CoreSimulator.SimDeviceType.iPhone-Duo",
  name: "iPhone Duo",
  productFamily: "iPhone",
};
const tablet = {
  identifier: "com.apple.CoreSimulator.SimDeviceType.iPad-Pro",
  name: "iPad Pro",
  productFamily: "iPad",
};
const devicetypes = [pro, otherPhone, tablet];
const generic = {
  identifier: "com.apple.CoreSimulator.SimRuntime.iOS-27-2",
  version: "27.2",
  isAvailable: true,
  supportedDeviceTypes: [pro],
};
const deviceSpecific = {
  ...generic,
  identifier: "com.apple.CoreSimulator.SimRuntime.iOS-27-2-iPhone19-4",
  supportedDeviceTypes: [otherPhone],
};

it("keeps the preferred iPhone paired with a supported runtime when equal-version runtimes differ by hardware", () => {
  const selected = selectIosSimulator({ runtimes: [deviceSpecific, generic], devicetypes });
  expect(selected).toEqual({ runtime: generic, phone: pro });
});

it("prefers the iPhone the checks pass on over a newer runtime for another iPhone", () => {
  const newer = {
    ...deviceSpecific,
    version: "27.3",
    identifier: `${deviceSpecific.identifier}-new`,
  };
  const newest = { ...generic, version: "27.4", identifier: `${generic.identifier}-new` };
  expect(selectIosSimulator({ runtimes: [newer, generic], devicetypes })).toEqual({
    runtime: generic,
    phone: pro,
  });
  expect(selectIosSimulator({ runtimes: [generic, newest, newer], devicetypes })).toEqual({
    runtime: newest,
    phone: pro,
  });
});

it("selects the newest compatible iPhone pair and preserves the runtime's full identifier", () => {
  const newer = {
    ...deviceSpecific,
    version: "27.3",
    identifier: `${deviceSpecific.identifier}-new`,
  };
  const unavailable = { ...generic, version: "28.0", isAvailable: false };
  const tabletOnly = { ...generic, version: "29.0", supportedDeviceTypes: [tablet] };
  const watch = {
    ...generic,
    version: "30.0",
    identifier: "com.apple.CoreSimulator.SimRuntime.watchOS-30-0",
  };
  expect(
    selectIosSimulator({
      runtimes: [deviceSpecific, unavailable, tabletOnly, watch, newer],
      devicetypes,
    }),
  ).toEqual({ runtime: newer, phone: otherPhone });
});

it("uses only available devices from the same runtime when supported-device metadata is absent", () => {
  const older = {
    identifier: generic.identifier,
    version: generic.version,
    isAvailable: true,
  };
  const newer = { ...older, version: "27.3", identifier: `${older.identifier}-new` };
  expect(
    selectIosSimulator({
      runtimes: [newer, older],
      devicetypes,
      devices: {
        [newer.identifier]: [
          { isAvailable: false, deviceTypeIdentifier: pro.identifier },
          { isAvailable: true, deviceTypeIdentifier: "not-an-installed-device-type" },
        ],
        [older.identifier]: [{ isAvailable: true, deviceTypeIdentifier: pro.identifier }],
      },
    }),
  ).toEqual({ runtime: older, phone: pro });
});

it.each([{ supportedDeviceTypes: [] }, { supportedDeviceTypes: [otherPhone] }])(
  "treats explicit supported-device metadata as authoritative over existing devices: %j",
  ({ supportedDeviceTypes }) => {
    const runtime = { ...generic, supportedDeviceTypes };
    const inventory = {
      runtimes: [runtime],
      devicetypes,
      devices: {
        [runtime.identifier]: [{ isAvailable: true, deviceTypeIdentifier: pro.identifier }],
      },
    };
    if (supportedDeviceTypes.length === 0) {
      expect(() => selectIosSimulator(inventory)).toThrow("compatible iPhone/runtime pair");
    } else {
      expect(selectIosSimulator(inventory)).toEqual({ runtime, phone: otherPhone });
    }
  },
);
