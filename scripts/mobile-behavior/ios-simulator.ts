interface DeviceType {
  readonly identifier: string;
  readonly name: string;
  readonly productFamily: string;
}

interface Runtime {
  readonly identifier: string;
  readonly version: string;
  readonly isAvailable: boolean;
  readonly supportedDeviceTypes?: ReadonlyArray<{ readonly identifier: string }>;
}

/** Selects a creation pair from `xcrun simctl list --json`, without adopting an existing device. */
export function selectIosSimulator(inventory: {
  readonly runtimes: ReadonlyArray<Runtime>;
  readonly devicetypes: ReadonlyArray<DeviceType>;
  readonly devices?: Readonly<
    Record<
      string,
      ReadonlyArray<{
        readonly isAvailable: boolean;
        readonly deviceTypeIdentifier?: string;
      }>
    >
  >;
}) {
  const candidates = inventory.runtimes
    .filter(
      (runtime) =>
        runtime.isAvailable &&
        runtime.identifier.startsWith("com.apple.CoreSimulator.SimRuntime.iOS-"),
    )
    .flatMap((runtime) => {
      // An explicit list, including an empty one, is authoritative. Older inventories can
      // instead prove a pair through an available device belonging to this exact runtime.
      const supported = new Set(
        runtime.supportedDeviceTypes?.map((type) => type.identifier) ??
          (inventory.devices?.[runtime.identifier] ?? [])
            .filter((device) => device.isAvailable)
            .map((device) => device.deviceTypeIdentifier),
      );
      return inventory.devicetypes
        .filter((phone) => phone.productFamily === "iPhone" && supported.has(phone.identifier))
        .map((phone) => ({ runtime, phone }));
    })
    .sort(
      (a, b) =>
        // The checks pass on this phone. A newer runtime can support only phones that
        // agent-device cannot drive yet: on the iPhone Duo it cannot read the display size.
        Number(b.phone.name === "iPhone 17 Pro") - Number(a.phone.name === "iPhone 17 Pro") ||
        b.runtime.version.localeCompare(a.runtime.version, undefined, { numeric: true }) ||
        a.runtime.identifier.localeCompare(b.runtime.identifier) ||
        b.phone.name.localeCompare(a.phone.name, undefined, { numeric: true }),
    );
  const selected = candidates[0];
  if (!selected)
    throw new Error("This runner needs a compatible iPhone/runtime pair confirmed by simctl.");
  return selected;
}
