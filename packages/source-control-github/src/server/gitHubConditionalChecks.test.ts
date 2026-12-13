import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";

import * as GitHubRest from "./GitHubRest.ts";
import * as GitHubRequestPolicy from "./GitHubRequestPolicy.ts";
import { makeChecksRevalidator } from "./gitHubConditionalChecks.ts";

const input = { cwd: "/w", repository: "acme/web", host: "github.com", number: 7 };
const sha = (digit: string) => digit.repeat(40);

/** Answers the revalidator's REST reads as GitHub does: an ETag per body, 304 while it holds. */
function recordedGitHub(initial: { head: string; base: string }) {
  const state = { ...initial };
  const calls: Array<{ path: string; status: number }> = [];
  const body = (path: string) => {
    if (path === `repos/acme/web/pulls/7`)
      return JSON.stringify({
        number: 7,
        head: { sha: state.head, ref: "feature", repo: { id: 2 } },
        base: { sha: state.base, ref: "main", repo: { id: 1 } },
      });
    if (path.includes("/check-runs"))
      return JSON.stringify({
        total_count: 1,
        check_runs: [{ id: 1, head_sha: state.head, name: "build", status: "completed" }],
      });
    if (path.endsWith("/status") || path.includes("/status?"))
      return JSON.stringify({ sha: state.head, state: "success", statuses: [] });
    return JSON.stringify({ total_count: 0, workflow_runs: [] });
  };
  const service: GitHubRest.GitHubRest["Service"] = {
    rest: (request) =>
      Effect.sync(() => {
        const path = request.path.replace(/[?&]per_page=100&page=1$/, "");
        const text = body(path);
        // The whole body stands in for GitHub's opaque validator: it changes exactly when the body does.
        const etag = `W/${JSON.stringify(text)}`;
        const status = request.ifNoneMatch === etag ? 304 : 200;
        calls.push({ path, status });
        return {
          status,
          headers: { etag },
          body: status === 304 ? "" : text,
          truncated: false,
          invalidUtf8: false,
        };
      }),
    credential: () => Effect.die("unused"),
    appCredential: () => Effect.die("unused"),
  };
  return { state, calls, service };
}

const pinned = {
  host: "github.com",
  token: Redacted.make("token"),
  credentialFingerprint: "fingerprint",
};

describe("checks revalidation", () => {
  it.effect("keeps a cached read's own commits and drops them when the base or head moves", () =>
    Effect.gen(function* () {
      const github = recordedGitHub({ head: sha("a"), base: sha("b") });
      let reads = 0;
      // The full read, like GitHub's GraphQL detail, names the rollup commit it listed.
      const read = Effect.sync(() => {
        reads++;
        return {
          state: "open" as const,
          checks: [{ name: "build", status: "success" as const, description: null, url: null }],
          headSha: github.state.head,
          workflowApprovalsRequired: 0,
          checksRevisions: { targetSha: github.state.head, baseSha: github.state.base },
        };
      });
      const revalidate = yield* makeChecksRevalidator.pipe(
        Effect.provideService(GitHubRest.GitHubRest, github.service),
      );
      const check = revalidate(input, read).pipe(
        Effect.provideService(GitHubRequestPolicy.PinnedGitHubCredential, pinned),
      );

      const first = yield* check;
      expect(first.checksRevisions).toEqual({ targetSha: sha("a"), baseSha: sha("b") });
      expect(reads).toBe(1);

      // Every endpoint answers 304: the held value returns with the commits it was read at.
      github.calls.length = 0;
      const cached = yield* check;
      expect(github.calls.every((call) => call.status === 304)).toBe(true);
      expect(reads).toBe(1);
      expect(cached.checksRevisions).toEqual({ targetSha: sha("a"), baseSha: sha("b") });

      // The base moves under an unchanged head; the pull request body changes, so it reads again.
      github.state.base = sha("c");
      const rebased = yield* check;
      expect(reads).toBe(2);
      expect(rebased.checksRevisions).toEqual({ targetSha: sha("a"), baseSha: sha("c") });

      github.state.head = sha("d");
      const pushed = yield* check;
      expect(reads).toBe(3);
      expect(pushed.checksRevisions).toEqual({ targetSha: sha("d"), baseSha: sha("c") });
    }),
  );

  it.effect("does not hold a read whose head differs from the head the revalidation saw", () =>
    Effect.gen(function* () {
      const github = recordedGitHub({ head: sha("a"), base: sha("b") });
      let reads = 0;
      // A push lands between the REST head read and the full read.
      const read = Effect.sync(() => {
        reads++;
        return {
          state: "open" as const,
          checks: [],
          headSha: sha("e"),
          workflowApprovalsRequired: 0,
          checksRevisions: { targetSha: sha("e"), baseSha: sha("b") },
        };
      });
      const revalidate = yield* makeChecksRevalidator.pipe(
        Effect.provideService(GitHubRest.GitHubRest, github.service),
      );
      const check = revalidate(input, read).pipe(
        Effect.provideService(GitHubRequestPolicy.PinnedGitHubCredential, pinned),
      );
      expect((yield* check).checksRevisions).toEqual({ targetSha: sha("e"), baseSha: sha("b") });
      yield* check;
      expect(reads).toBe(2);
    }),
  );
});
