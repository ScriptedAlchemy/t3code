import * as NetService from "@t3tools/shared/Net";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const DEFAULT_PORT = 3773;
const MAX_TCP_PORT = 65_535;
const PROBE_HOSTS = ["127.0.0.1", "0.0.0.0", "::"] as const;

export class DesktopBackendPortUnavailableError extends Schema.TaggedError<DesktopBackendPortUnavailableError>()(
  "DesktopBackendPortUnavailableError",
  {
    startPort: Schema.Int,
    maxPort: Schema.Int,
    hosts: Schema.Array(Schema.String),
  },
) {
  override get message(): string {
    return `No desktop backend port is available on hosts ${this.hosts.join(", ")} between ${this.startPort} and ${this.maxPort}.`;
  }
}

/** The result can be taken before the server binds it, which then exits with SERVER_EXIT_CODE_PORT_IN_USE. */
export const findFreePort = Effect.fn("desktop.backendPort.findFreePort")(function* (
  startPort: number,
  reserved: ReadonlySet<number> = new Set(),
) {
  const net = yield* NetService.NetService;
  for (let port = startPort; port <= MAX_TCP_PORT; port += 1) {
    if (reserved.has(port)) continue;
    let availableOnEveryHost = true;
    for (const host of PROBE_HOSTS) {
      if (!(yield* net.canListenOnHost(port, host))) {
        availableOnEveryHost = false;
        break;
      }
    }
    if (availableOnEveryHost) return port;
  }
  return yield* new DesktopBackendPortUnavailableError({
    startPort,
    maxPort: MAX_TCP_PORT,
    hosts: PROBE_HOSTS,
  });
});
