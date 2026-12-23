import { EnvironmentId, ThreadId, type OrchestrationV2ThreadShell } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { expect, it, rs } from "@rstest/core";

import { render, type Screen } from "../../../test/render";

const { read, toast } = rs.hoisted(() => ({
  read: rs.fn<(input: unknown) => Promise<unknown>>(),
  toast: rs.fn(),
}));

const childEnvironmentId = EnvironmentId.make("child-environment");
const childThreadId = ThreadId.make("child-thread");
const parentEnvironmentId = EnvironmentId.make("parent-environment");
// The panel reads only identity, lineage and delegation from the current thread.
const child = {
  id: childThreadId,
  title: "Child",
  lineage: { rootThreadId: childThreadId, parentThreadId: null, relationshipToParent: null },
  forkedFrom: null,
  delegatedFrom: {
    environmentId: parentEnvironmentId,
    threadId: ThreadId.make("parent-thread"),
    title: "Parent",
  },
} as Partial<OrchestrationV2ThreadShell> as OrchestrationV2ThreadShell;

rs.mock(import("../../state/orchestration"), () => {
  const Effect = effectEffect;
  type Reply =
    | { readonly _tag: "Success"; readonly value: unknown }
    | { readonly _tag: "Failure"; readonly cause: Cause.Cause<Error> };
  return {
    ...actualStateOrchestration,
    threadTitlesRead: {
      label: "thread-titles-read",
      run: (_registry: unknown, input: unknown) =>
        Effect.promise(() => read(input) as Promise<Reply>).pipe(
          Effect.flatMap((reply) =>
            reply._tag === "Success" ? Effect.succeed(reply.value) : Effect.failCause(reply.cause),
          ),
        ),
    } as never,
  };
});
rs.mock(import("../../state/entities"), () => ({
  ...actualStateEntities,
  useThreadProjection: () => null,
  useThreadRelationshipShells: () => [child],
  // The parent is absent from this client's shell, as for a parent never loaded here.
  useQuietThreadShell: () => null,
}));
rs.mock(import("../../state/environments"), () => ({
  ...actualStateEnvironments,
  useEnvironment: (() => ({ label: "Linked" })) as never,
}));
rs.mock(import("../ui/toast"), () => {
  const actual = {
    ToastProvider: actualToastProvider,
    toastManager: actualToastManager,
    AnchoredToastProvider: actualAnchoredToastProvider,
    anchoredToastManager: actualAnchoredToastManager,
    stackedThreadToast: actualStackedThreadToast,
  };
  return { ...actual, toastManager: { ...actual.toastManager, add: toast } };
});

import { ThreadRelationshipsPanel } from "./ThreadRelationshipsControl";
import * as effectEffect from "effect/Effect" with { rstest: "importActual" };
import * as actualStateOrchestration from "../../state/orchestration" with {
  rstest: "importActual",
};
import * as actualStateEntities from "../../state/entities" with { rstest: "importActual" };
import * as actualStateEnvironments from "../../state/environments" with { rstest: "importActual" };
import {
  ToastProvider as actualToastProvider,
  toastManager as actualToastManager,
  AnchoredToastProvider as actualAnchoredToastProvider,
  anchoredToastManager as actualAnchoredToastManager,
  stackedThreadToast as actualStackedThreadToast,
} from "../ui/toast" with { rstest: "importActual" };

const childPath = `/${childEnvironmentId}/${childThreadId}`;
const parentPath = `/${parentEnvironmentId}/parent-thread`;

const live = { _tag: "Success", value: { "parent-thread": "Parent" } };

// Renders the child's panel; each read of its parent answers with the next of `replies`.
function renderChild(...replies: ReadonlyArray<unknown>) {
  read.mockReset();
  for (const reply of replies) read.mockImplementationOnce(async () => reply);
  toast.mockReset();
  return render(
    <ThreadRelationshipsPanel
      environmentId={childEnvironmentId}
      threadId={childThreadId}
      showLineage
      showSideChats={false}
    />,
    { router: childPath },
  );
}

const parentRow = (screen: Screen) => screen.getByRole("button", { name: /Parent/ });

it("opens a remote parent this client has not loaded", async () => {
  await using screen = await renderChild(live);
  await parentRow(screen).click();
  await rs.waitFor(() => expect(screen.router?.state.location.pathname).toBe(parentPath));
  expect(toast).not.toHaveBeenCalled();
});
