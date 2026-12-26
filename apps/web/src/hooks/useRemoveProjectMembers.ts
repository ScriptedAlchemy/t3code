import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { planProjectRemoval } from "@t3tools/client-runtime/state/projects";
import { mapAtomCommandResult, settlePromise } from "@t3tools/client-runtime/state/runtime";
import { shellSnapshotSequence } from "@t3tools/client-runtime/state/shell";
import { useGT, useMessages } from "gt-react";

import { canMoveDraftToProject, DraftId, useComposerDraftStore } from "../composerDraftStore";
import { reportRefusedDraftMove } from "../lib/reportRefusedDraftMove";
import { releaseProjectDraftUploads } from "../lib/composerDraftUploads";
import { readLocalApi } from "../localApi";
import { appAtomRegistry } from "../rpc/atomRegistry";
import type { SidebarProjectGroupMember, SidebarProjectSnapshot } from "../sidebarProjectGrouping";
import { readThreadShells, waitForProjectRemoval } from "../state/entities";
import { readUnloadedThreadCount } from "../state/olderSettledShelf";
import { projectEnvironment } from "../state/projects";
import { environmentShell } from "../state/shell";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import {
  checkProjectAccess,
  checkProjectConnection,
  reportProjectFailure,
} from "./useProjectGroupUpdate";

/**
 * Confirms, then removes `members` of `group`, which may be one machine's part of `allMembers`.
 * Resolves true once nothing of the project is left.
 */
export function useRemoveProjectMembers() {
  const gt = useGT();
  const resolveMessage = useMessages();
  const deleteProject = useOrchestrationCommand(projectEnvironment.delete, {
    reportFailure: false,
  });

  return async (
    members: ReadonlyArray<SidebarProjectGroupMember>,
    group: Pick<SidebarProjectSnapshot, "displayName" | "memberProjects">,
    allMembers: ReadonlyArray<SidebarProjectGroupMember>,
  ): Promise<boolean> => {
    if (checkProjectAccess(members, gt`Failed to remove project`, resolveMessage)) return false;
    const api = readLocalApi();
    if (!api) return false;

    const hasOtherMembers = group.memberProjects.length < allMembers.length;
    const threads = readThreadShells();
    const { projectThreads, isWholeGroup, confirmationMessage, confirmedThreads, draftMoves } =
      planProjectRemoval(
        {
          members,
          groupMemberCount: group.memberProjects.length,
          hasOtherMembers,
          checkouts: allMembers,
          displayName: group.displayName,
          threads,
          unloadedThreadCount: readUnloadedThreadCount(members, threads),
          snapshotSequence: (environmentId) =>
            shellSnapshotSequence(
              appAtomRegistry.get(environmentShell.stateValueAtom(environmentId)),
            ),
        },
        resolveMessage,
      );
    // Drafts on a removed checkout move to a remaining one, so one that cannot stops the removal.
    const hasStrandedDraft = (targets: ReadonlyArray<SidebarProjectGroupMember>) => {
      const state = useComposerDraftStore.getState();
      return draftMoves(targets).some(
        ({ from, to }) =>
          to !== undefined &&
          Object.entries(state.draftThreadsByThreadKey).some(
            ([draftId, draft]) =>
              !draft.promotedTo &&
              draft.environmentId === from.environmentId &&
              draft.projectId === from.id &&
              !canMoveDraftToProject(
                state,
                DraftId.make(draftId),
                scopeProjectRef(to.environmentId, to.id),
              ),
          ),
      );
    };
    const refuseStrandedDraft = (targets: ReadonlyArray<SidebarProjectGroupMember>) => {
      if (!hasStrandedDraft(targets)) return false;
      reportRefusedDraftMove(gt`Failed to remove project`, resolveMessage);
      return true;
    };
    if (refuseStrandedDraft(members)) return false;
    const confirmed = await settlePromise(() =>
      api.dialogs.confirm(confirmationMessage, { variant: "destructive" }),
    );
    if (confirmed._tag === "Failure" || !confirmed.value) return false;
    if (checkProjectAccess(members, gt`Failed to remove project`, resolveMessage)) return false;
    if (checkProjectConnection(members, gt`Failed to remove project`, resolveMessage)) return false;
    if (refuseStrandedDraft(members)) return false;

    const draftStore = useComposerDraftStore.getState();
    const removed: Array<SidebarProjectGroupMember> = [];
    const deleteMembers = async () => {
      for (const member of members) {
        if (checkProjectAccess([member], gt`Failed to remove project`, resolveMessage))
          return false;
        if (refuseStrandedDraft([...removed, member])) return false;
        const result = mapAtomCommandResult(
          await deleteProject({
            environmentId: member.environmentId,
            input: {
              projectId: member.id,
              force: true,
              ...confirmedThreads(member),
            },
          }),
          () => undefined,
        );
        if (result._tag === "Failure") {
          reportProjectFailure(
            gt`Failed to remove "${{ title: member.title }}"`,
            result,
            resolveMessage,
          );
          return false;
        }
        removed.push(member);
        await waitForProjectRemoval(scopeProjectRef(member.environmentId, member.id));
      }
      return true;
    };
    const allRemoved = await deleteMembers();
    for (const { from: member, to: remainingMember } of draftMoves(removed)) {
      const projectRef = scopeProjectRef(member.environmentId, member.id);
      // A checkout holds its ordinary draft plus one draft per thread group; move them all.
      if (remainingMember) {
        const drafts = Object.entries(useComposerDraftStore.getState().draftThreadsByThreadKey);
        for (const [draftId, draft] of drafts) {
          if (draft.environmentId !== member.environmentId || draft.projectId !== member.id) {
            continue;
          }
          if (draft.promotedTo) continue;
          draftStore.setDraftThreadContext(DraftId.make(draftId), {
            projectRef: scopeProjectRef(remainingMember.environmentId, remainingMember.id),
            environmentSelection: "manual",
            loadBalancedEnvironmentId: null,
          });
        }
      }
      // A draft that gained such context during the deletion is kept, not erased.
      const isStranded =
        remainingMember !== undefined &&
        Object.values(useComposerDraftStore.getState().draftThreadsByThreadKey).some(
          (draft) =>
            !draft.promotedTo &&
            draft.environmentId === member.environmentId &&
            draft.projectId === member.id,
        );
      if (isStranded) continue;
      // After the move, so only drafts that go with the checkout lose their files.
      releaseProjectDraftUploads(
        projectRef,
        projectThreads.flatMap((thread) =>
          thread.environmentId === member.environmentId && thread.projectId === member.id
            ? [scopeThreadRef(thread.environmentId, thread.id)]
            : [],
        ),
      );
      draftStore.clearProjectDraftThreadId(projectRef);
    }

    return allRemoved && isWholeGroup && !hasOtherMembers;
  };
}
