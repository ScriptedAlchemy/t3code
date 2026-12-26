import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProjectReadFileResult } from "@t3tools/contracts/project";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Atom from "effect/reactivity/Atom";
import * as effectReactivity from "effect/reactivity" with { rstest: "importActual" };
import { describe, expect, it, rs } from "@rstest/core";

const projectFile = rs.hoisted(() => ({
  query: undefined as unknown as Atom.Writable<
    AsyncResult.AsyncResult<ProjectReadFileResult, never>
  >,
}));

rs.mock("~/state/projects", () => {
  const { Atom } = effectReactivity;
  const query = Atom.make<AsyncResult.AsyncResult<ProjectReadFileResult, never>>(
    AsyncResult.initial(),
  );
  projectFile.query = query;
  const optimistic = Atom.make<{ data: ProjectReadFileResult } | null>(null);
  return {
    projectEnvironment: {
      readFile: () => query,
      optimisticFile: () => optimistic,
    },
  };
});

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { peekT3ProjectFile, readT3ProjectFile } from "./t3ProjectFileDefaults";

const environmentId = EnvironmentId.make("environment-1");

function t3Json(contents: string): ProjectReadFileResult {
  return { relativePath: "t3.json", contents, byteLength: contents.length, truncated: false };
}

describe("peekT3ProjectFile", () => {
  it.each([
    [
      "after a read",
      AsyncResult.success(t3Json('{"defaultThreadEnvMode":"local"}')),
      { defaultThreadEnvMode: "local" },
    ],
    [
      "while a refresh is in flight",
      AsyncResult.waiting(AsyncResult.success(t3Json('{"defaultThreadEnvMode":"local"}'))),
      undefined,
    ],
  ])("returns the cached file %s", async (_, result, expected) => {
    appAtomRegistry.set(projectFile.query, result);
    expect(peekT3ProjectFile(environmentId, "/repo")).toEqual(expected);
  });
});

describe("readT3ProjectFile", () => {
  const cached = t3Json('{"defaultThreadEnvMode":"worktree"}');

  it.each([
    [
      "takes a refresh that finds no file",
      AsyncResult.success({ ...cached, contents: "", exists: false }),
      null,
    ],
    [
      "keeps the last file when a refresh fails",
      AsyncResult.failure<ProjectReadFileResult, never>(Cause.die("read failed"), {
        previousSuccess: Option.some(AsyncResult.success(cached)),
      }),
      { defaultThreadEnvMode: "worktree" },
    ],
  ])("%s", async (_, settled, expected) => {
    const { query } = projectFile;
    appAtomRegistry.set(query, AsyncResult.waiting(AsyncResult.success(cached)));
    const read = readT3ProjectFile(environmentId, "/repo");
    appAtomRegistry.set(query, settled);
    await expect(read).resolves.toEqual(expected);
  });
});
