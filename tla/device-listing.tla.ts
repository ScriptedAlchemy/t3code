// T3 lists iOS simulators twice: through the device hub, then with simctl directly. Either can fail.
// When neither finds a simulator after a hub failure, the last list stays. This checks the protocol,
// not the server. The switch is the rule; false is the gap it closes.

// DeviceHubOperations "simulatorsUnlisted": decided after the direct listing, not from the hub alone.
const COUNTS_DIRECT_LISTING: boolean = true;

const SIMULATORS = ["used", "new"] as const;
type Simulator = (typeof SIMULATORS)[number];

let exists: Record<Simulator, boolean> = { used: true, new: false };
let shown: Record<Simulator, boolean> = { used: true, new: false };
let hidFoundSimulators = false;

export function create() {
  exists.new = true;
}

export function remove() {
  exists.used = false;
}

export function list(hubWorks: boolean, simctlWorks: boolean) {
  const found = (hubWorks || simctlWorks) && SIMULATORS.some((simulator) => exists[simulator]);
  const unlisted = !hubWorks && (!COUNTS_DIRECT_LISTING || !found);
  if (!unlisted) {
    shown.used = found && exists.used;
    shown.new = found && exists.new;
  }
  hidFoundSimulators =
    found && SIMULATORS.some((simulator) => shown[simulator] !== exists[simulator]);
}

export const showsWhatEitherListingFound = () => !hidFoundSimulators;
