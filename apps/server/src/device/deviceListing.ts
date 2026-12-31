// tla/device-listing.tla.ts model-checks these functions, so this file imports nothing at runtime.

/**
 * Whether a listing missed the iOS simulators. Decided after the direct simctl listing: when that
 * worked, its simulators are the current ones even though the hub failed.
 */
export function simulatorsUnlisted(listedIos: boolean, hubSimulatorListFailed: boolean): boolean {
  return !listedIos && hubSimulatorListFailed;
}

/** Whether a host's listing keeps a device it already showed. Incomplete platforms keep theirs. */
export function keepsShownDevice(
  device: { readonly hostId: string; readonly platform: string },
  hostId: string,
  incompletePlatforms: ReadonlyArray<string>,
): boolean {
  return device.hostId !== hostId || incompletePlatforms.includes(device.platform);
}

/** Whether a listed device replaces what was shown. An incomplete platform's listing is ignored. */
export function takesListedDevice(
  device: { readonly platform: string },
  incompletePlatforms: ReadonlyArray<string>,
): boolean {
  return !incompletePlatforms.includes(device.platform);
}
