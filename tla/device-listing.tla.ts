// T3 lists iOS simulators twice: through the device hub, then with simctl directly. Either can fail.
// When neither finds a simulator after a hub failure, the last list stays. The listing and how the
// server keeps or replaces shown devices are the server's own functions.
import {
  keepsShownDevice,
  simulatorsUnlisted,
  takesListedDevice,
} from "../apps/server/src/device/deviceListing.ts";

const SIMULATORS = ["used", "new"] as const;
type Simulator = (typeof SIMULATORS)[number];
type Device = { hostId: "local"; platform: "ios"; id: Simulator };

let exists: Record<Simulator, boolean> = { used: true, new: false };
let shown: Device[] = [{ hostId: "local", platform: "ios", id: "used" }];
let hidFoundSimulators = false;

export function create() {
  exists.new = true;
}

export function remove() {
  exists.used = false;
}

export function list(hubWorks: boolean, simctlWorks: boolean) {
  const listed: Device[] =
    hubWorks || simctlWorks
      ? SIMULATORS.filter((id) => exists[id]).map((id) => ({
          hostId: "local" as const,
          platform: "ios" as const,
          id,
        }))
      : [];
  const incomplete: Array<"ios"> = simulatorsUnlisted(listed.length > 0, !hubWorks) ? ["ios"] : [];
  shown = [
    ...shown.filter((device) => keepsShownDevice(device, "local", incomplete)),
    ...listed.filter((device) => takesListedDevice(device, incomplete)),
  ];
  hidFoundSimulators =
    listed.length > 0 &&
    SIMULATORS.some((id) => shown.some((device) => device.id === id) !== exists[id]);
}

export const showsWhatEitherListingFound = () => !hidFoundSimulators;
