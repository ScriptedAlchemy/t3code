import type { ManagedPolicyDocument } from "@t3tools/contracts/managedPolicy";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodePath from "@effect/platform-node/NodePath";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Predicate from "effect/Predicate";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

/** Provider accounts in the shape `settings.json` saves them. */
export type SavedAccounts = ReadonlyArray<readonly [id: string, instance: unknown]>;

const CREDENTIAL = /(?:^|_)(?:KEY|TOKEN|SECRET|PASSWORD|CREDENTIALS?|AUTH)(?:_|$)/;

/** `cursorAgent` reads its key from a variable such as `CURSOR_AGENT_API_KEY`. */
const environmentPrefix = (driverKind: string) =>
  driverKind
    .replace(/([a-z\d])([A-Z])/g, "$1_$2")
    .replace(/[^A-Za-z\d]+/g, "_")
    .toUpperCase() + "_";

/** Sign-ins these provider types would find in the environment T3 Code was started with. */
const environmentAccounts = (
  environment: Readonly<Record<string, string | undefined>>,
  driverKinds: ReadonlyArray<string>,
): SavedAccounts =>
  driverKinds.flatMap((driver) =>
    Object.entries(environment).flatMap(([name, value]) => {
      const variable = name.toUpperCase();
      return value?.trim() &&
        variable.startsWith(environmentPrefix(driver)) &&
        CREDENTIAL.test(variable)
        ? [[name, { driver, displayName: name }] as const]
        : [];
    }),
  );

const isRecord = (value: unknown): value is Record<string, unknown> => Predicate.isObject(value);

/** Accounts an administrator adds, and provider types whose accounts get a pinned environment. */
export const policyAccounts = ({
  organization,
  settings = {},
  limits,
}: ManagedPolicyDocument): SavedAccounts => [
  ...Object.entries(settings).flatMap(([path, { value }]): SavedAccounts => {
    if (path === "providerInstances") return isRecord(value) ? Object.entries(value) : [];
    const [head, id, ...rest] = path.split(".");
    return head === "providerInstances" && id !== undefined && rest.length === 0
      ? [[id, value]]
      : [];
  }),
  ...Object.entries(limits?.providers?.instances ?? {}).map(
    ([driver]) => [driver, { driver, displayName: organization }] as const,
  ),
];

/** What the administrator's policy adds. Undefined when it cannot be read. */
export const PolicyAccounts = Context.Reference<
  Effect.Effect<SavedAccounts | undefined, never, FileSystem.FileSystem>
>("t3/plugins/PolicyAccounts", {
  defaultValue: () =>
    // The policy reader imports the server's configuration, which is still loading at a start.
    Effect.promise(() => import("../policy/installedPolicy.ts")).pipe(
      Effect.flatMap(({ readInstalledPolicy }) => readInstalledPolicy([])),
      Effect.map(({ document }) => (document === undefined ? [] : policyAccounts(document))),
      Effect.provideServiceEffect(
        ChildProcessSpawner.ChildProcessSpawner,
        Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner).pipe(
          Effect.flatMap(Effect.fromOption),
        ),
      ),
      Effect.provide([NodePath.layer, NodeCrypto.layerSignature]),
      Effect.catch((cause) =>
        Effect.logWarning("Cannot read which accounts the policy adds.", { cause }).pipe(
          Effect.as(undefined),
        ),
      ),
    ),
});

/**
 * The policy applies from a start, so one answer lasts as long as the process. The page asks for it
 * often, and macOS runs a program to read it. A failure is not kept: the next question tries again.
 */
const policyAnswers = new WeakMap<typeof PolicyAccounts.Service, SavedAccounts>();
const readPolicyOnce = Effect.gen(function* () {
  const read = yield* PolicyAccounts;
  const known = policyAnswers.get(read);
  if (known) return known;
  const accounts = yield* read;
  if (accounts) policyAnswers.set(read, accounts);
  return accounts;
});

/** Accounts that no settings file names. Undefined when they cannot all be known. */
export const readMachineAccounts = Effect.fn("MachineAccounts.read")(function* (
  driverKinds: ReadonlyArray<string>,
) {
  const managed = yield* readPolicyOnce;
  return (
    managed && [...managed, ...environmentAccounts(yield* HostProcess.Environment, driverKinds)]
  );
});
