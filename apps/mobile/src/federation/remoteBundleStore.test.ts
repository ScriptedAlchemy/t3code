import * as NodeCrypto from "node:crypto";

import { expect, it } from "@rstest/core";

import {
  attachRemoteBundleStore,
  createRemoteBundleStore,
  manifestBundles,
  type RemoteBundleOutcome,
} from "./remoteBundleStore";

const ENTRY = "https://plugins.example/notes/ios/mf-manifest.json";
const CONTAINER = "https://plugins.example/notes/ios/notes.bundle";
const EXPOSED = "https://plugins.example/notes/ios/exposed/native.bundle";
const sha256 = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");

/** A built plugin version as its origin serves it: a manifest naming two bundles by digest. */
function version(label: string, change: { exposed?: string; exposedDigest?: string } = {}) {
  const container = `container ${label}`;
  const exposed = change.exposed ?? `exposed ${label}`;
  const manifest = JSON.stringify({
    metaData: {
      buildInfo: { hash: sha256(container) },
      remoteEntry: { name: "notes.bundle", path: "" },
      publicPath: "auto",
    },
    exposes: [{ name: "native", hash: change.exposedDigest ?? sha256(exposed) }],
    shared: [{ name: "react", hash: "", assets: { js: { sync: [] } } }],
  });
  return { manifest, container, exposed };
}

/** The device's folder. It outlives a store, as a folder outlives the app's process. */
function device() {
  const kept = new Map<string, string>();
  const state = { failWrites: false, unreadable: false };
  return {
    kept,
    state,
    files: {
      read: async (name: string) => {
        if (state.unreadable) throw new Error("The device is locked.");
        return kept.get(name) ?? null;
      },
      write: async (name: string, text: string) => {
        if (state.failWrites) throw new Error("The device is full.");
        kept.set(name, text);
      },
      remove: async (name: string) => void kept.delete(name),
      list: async () => [...kept.keys()],
    },
  };
}

function origin(serving: ReturnType<typeof version> | number | null) {
  const state = { serving, requests: [] as string[] };
  return {
    state,
    download: async (url: string) => {
      state.requests.push(url);
      const served = state.serving;
      if (served === null) throw new Error("Network request failed");
      if (typeof served === "number") return { status: served, text: "" };
      const text = {
        [ENTRY]: served.manifest,
        [CONTAINER]: served.container,
        [EXPOSED]: served.exposed,
      }[url];
      return text === undefined ? { status: 404, text: "" } : { status: 200, text };
    },
  };
}

/** One launch of the app: a new store over the same device, loading the plugin as the runtime does. */
async function launch(
  on: ReturnType<typeof device>,
  from: ReturnType<typeof origin>,
  options: { maxSize?: number } = {},
) {
  const evaluated: string[] = [];
  const outcomes: RemoteBundleOutcome[] = [];
  const fallback: string[] = [];
  const store = createRemoteBundleStore({
    files: on.files,
    sha256: async (text) => sha256(text),
    download: from.download,
    evaluate: (source) => void evaluated.push(source),
    report: (outcome) => void outcomes.push(outcome),
    ...options,
  });
  const before = from.state.requests.length;
  const load = (url: string) => store.load(async (address) => void fallback.push(address), url);
  const manifest = await store.manifest(ENTRY).then(
    async (text) => {
      await load(`${CONTAINER}?platform=ios&dev=true`);
      await load(EXPOSED);
      return text;
    },
    (error: Error) => error,
  );
  await store.prune([ENTRY]);
  return {
    store,
    manifest,
    evaluated,
    outcomes,
    fallback,
    load,
    requests: from.state.requests.slice(before),
  };
}

it("downloads a plugin's code once, and then runs it from the device without asking for it again", async () => {
  const on = device();
  const v1 = version("v1");
  const from = origin(v1);

  const first = await launch(on, from);
  expect(first.requests).toEqual([ENTRY, CONTAINER, EXPOSED]);
  expect(first.evaluated).toEqual([v1.container, v1.exposed]);
  expect(first.outcomes).toEqual([{ entry: ENTRY, from: "origin", downloaded: 2, kept: true }]);

  const second = await launch(on, from);
  expect(second.requests).toEqual([ENTRY]);
  expect(second.evaluated).toEqual([v1.container, v1.exposed]);
  expect(second.outcomes).toEqual([{ entry: ENTRY, from: "origin", downloaded: 0, kept: true }]);
  expect(second.fallback).toEqual([]);
});

it("runs the kept code with no network at all", async () => {
  const on = device();
  const v1 = version("v1");
  await launch(on, origin(v1));

  const offline = await launch(on, origin(null));
  expect(offline.manifest).toBe(v1.manifest);
  expect(offline.evaluated).toEqual([v1.container, v1.exposed]);
  expect(offline.outcomes).toEqual([{ entry: ENTRY, from: "device", downloaded: 0, kept: true }]);
});

it("picks up a changed version on the next launch and removes the one before", async () => {
  const on = device();
  const v1 = version("v1");
  const v2 = version("v2");
  const from = origin(v1);
  await launch(on, from);

  from.state.serving = v2;
  const changed = await launch(on, from);
  expect(changed.requests).toEqual([ENTRY, CONTAINER, EXPOSED]);
  expect(changed.evaluated).toEqual([v2.container, v2.exposed]);
  expect(new Set(on.kept.keys())).toEqual(
    new Set(["index.json", sha256(v2.manifest), sha256(v2.container), sha256(v2.exposed)]),
  );
});

it("never runs a bundle that does not match its digest, and keeps the last whole version instead", async () => {
  const on = device();
  const v1 = version("v1");
  const from = origin(v1);
  await launch(on, from);

  // Its container changed and is genuine; its other bundle is not the one the manifest names.
  from.state.serving = version("v2", { exposedDigest: sha256("what the publisher built") });
  const tampered = await launch(on, from);
  expect(tampered.manifest).toBe(v1.manifest);
  expect(tampered.evaluated).toEqual([v1.container, v1.exposed]);
  expect(on.kept.has(sha256("container v2"))).toBe(false);

  const nothingKept = await launch(device(), from);
  expect(nothingKept.manifest).toBeInstanceOf(Error);
  expect(nothingKept.evaluated).toEqual([]);
  expect(nothingKept.outcomes[0]).toMatchObject({ from: "unavailable", downloaded: 0 });
});

it("never runs a half-written file: it downloads the bundle again, or reports the plugin unavailable offline", async () => {
  const on = device();
  const v1 = version("v1");
  const from = origin(v1);
  await launch(on, from);
  on.kept.set(sha256(v1.exposed), v1.exposed.slice(0, 4));
  on.kept.set(`${sha256(v1.container)}.1.tmp`, "contain");

  const offline = await launch(on, origin(null));
  expect(offline.manifest).toBeInstanceOf(Error);
  expect(offline.evaluated).toEqual([]);

  const repaired = await launch(on, from);
  expect(repaired.requests).toEqual([ENTRY, EXPOSED]);
  expect(repaired.evaluated).toEqual([v1.container, v1.exposed]);
  expect(on.kept.get(sha256(v1.exposed))).toBe(v1.exposed);
  expect([...on.kept.keys()].some((name) => name.endsWith(".tmp"))).toBe(false);
});

it("does not trust files the index never named, as after a crash between writing them and it", async () => {
  const on = device();
  const v1 = version("v1");
  const from = origin(v1);
  await launch(on, from);
  on.kept.delete("index.json");

  const afterCrash = await launch(on, from);
  expect(afterCrash.requests).toEqual([ENTRY, CONTAINER, EXPOSED]);
  expect(afterCrash.evaluated).toEqual([v1.container, v1.exposed]);
});

it("removes the code of a plugin that is no longer selected", async () => {
  const on = device();
  const { store } = await launch(on, origin(version("v1")));
  expect(on.kept.size).toBe(4);

  await store.prune([]);
  expect([...on.kept.keys()]).toEqual(["index.json"]);
  expect(JSON.parse(on.kept.get("index.json")!)).toEqual({ format: 1, entries: {} });
});

it("runs a version too large to keep without keeping it, and lets no older one come back offline", async () => {
  const on = device();
  const from = origin(version("v1"));
  const maxSize = version("v1").manifest.length + 40;
  await launch(on, from, { maxSize });

  const large = version("v2", { exposed: "exposed v2".padEnd(200, " ") });
  from.state.serving = large;
  const tooLarge = await launch(on, from, { maxSize });
  expect(tooLarge.evaluated).toEqual([large.container, large.exposed]);
  expect(tooLarge.outcomes).toEqual([{ entry: ENTRY, from: "origin", downloaded: 2, kept: false }]);
  expect([...on.kept.keys()]).toEqual(["index.json"]);

  const offline = await launch(on, origin(null), { maxSize });
  expect(offline.manifest).toBeInstanceOf(Error);
  expect(offline.evaluated).toEqual([]);
});

it("does not run a release its origin has withdrawn, and deletes nothing over it", async () => {
  const on = device();
  const v1 = version("v1");
  await launch(on, origin(v1));

  const withdrawn = await launch(on, origin(404));
  expect(withdrawn.manifest).toBeInstanceOf(Error);
  expect(withdrawn.evaluated).toEqual([]);
  expect(on.kept.size).toBe(4);

  // Any other answer is an origin in trouble, which is the same as one out of reach.
  expect((await launch(on, origin(503))).evaluated).toEqual([v1.container, v1.exposed]);
  expect((await launch(on, origin(v1))).requests).toEqual([ENTRY]);
});

it("leaves a manifest without digests to the package's own loader and keeps nothing of it", async () => {
  const on = device();
  const undigested = version("dev", { exposedDigest: "" });
  const { manifest, evaluated, fallback, outcomes } = await launch(on, origin(undigested));
  expect(manifest).toBe(undigested.manifest);
  expect(evaluated).toEqual([]);
  expect(fallback).toEqual([`${CONTAINER}?platform=ios&dev=true`, EXPOSED]);
  expect(outcomes[0]).toMatchObject({ kept: false, reason: "its manifest publishes no digests" });
  expect(on.kept.size).toBe(0);
});

it("refuses a bundle from a verified plugin's folder that its manifest does not name", async () => {
  const { load, fallback, evaluated } = await launch(device(), origin(version("v1")));
  await expect(load("https://plugins.example/notes/ios/exposed/other.bundle")).rejects.toThrow(
    "is not named by its plugin's manifest",
  );
  await load("/src/host/Screen.bundle?platform=ios");
  expect(fallback).toEqual(["/src/host/Screen.bundle?platform=ios"]);
  // A bundle the runtime asks for twice is run once.
  await load(EXPOSED);
  expect(evaluated).toHaveLength(2);
});

it("writes and removes nothing when the device will not let its index be read", async () => {
  const on = device();
  const v1 = version("v1");
  await launch(on, origin(v1));
  const before = new Map(on.kept);
  on.state.unreadable = true;

  const locked = await launch(on, origin(version("v2")));
  expect(locked.evaluated).toEqual(["container v2", "exposed v2"]);
  expect(locked.outcomes).toEqual([{ entry: ENTRY, from: "origin", downloaded: 2, kept: false }]);
  expect(on.kept).toEqual(before);
});

it("runs a version from memory when the device cannot store it", async () => {
  const on = device();
  on.state.failWrites = true;
  const v1 = version("v1");
  const full = await launch(on, origin(v1));
  expect(full.evaluated).toEqual([v1.container, v1.exposed]);
  expect(full.outcomes).toEqual([{ entry: ENTRY, from: "origin", downloaded: 2, kept: false }]);
});

it("derives each bundle's address from the manifest's own address", () => {
  const digest = sha256("any");
  const manifest = (shared: unknown[], publicPath = "auto") =>
    JSON.stringify({
      metaData: {
        buildInfo: { hash: digest },
        remoteEntry: { name: "a.bundle", path: "ios" },
        publicPath,
      },
      exposes: [{ name: "page", hash: digest }],
      shared,
    });
  const lazy = { hash: digest, assets: { js: { sync: ["shared/effect/Effect.bundle"] } } };
  const eager = { hash: "", assets: { js: { sync: ["a.bundle"] } } };
  expect(
    manifestBundles(manifest([lazy, eager]), "https://cdn.example/p/mf-manifest.json?v=2"),
  ).toEqual([
    { url: "https://cdn.example/p/ios/a.bundle", digest },
    { url: "https://cdn.example/p/exposed/page.bundle", digest },
    { url: "https://cdn.example/p/shared/effect/Effect.bundle", digest },
  ]);
  expect(manifestBundles(manifest([{ ...lazy, hash: "../../index" }]), ENTRY)).toBeNull();
  expect(manifestBundles(manifest([], "https://elsewhere.example/"), ENTRY)).toBeNull();
  expect(() => manifestBundles("<html>", ENTRY)).toThrow();
  expect(() => manifestBundles("{}", ENTRY)).toThrow("not a federation manifest");
});

it("answers the runtime's manifest request and the loader's bundle hook for selected plugins only", async () => {
  const v1 = version("v1");
  const from = origin(v1);
  const evaluated: string[] = [];
  const store = createRemoteBundleStore({
    files: device().files,
    sha256: async (text) => sha256(text),
    download: from.download,
    evaluate: (source) => void evaluated.push(source),
  });
  const scope: Parameters<typeof attachRemoteBundleStore>[2] = {};
  const plugins: Array<{ fetch: (url: string) => Promise<Response> | undefined }> = [];
  const attached = attachRemoteBundleStore(
    store,
    { registerPlugins: (added) => void plugins.push(...added) },
    scope,
  );

  expect(plugins[0]!.fetch(ENTRY)).toBeUndefined();
  attached.select(ENTRY);
  expect(plugins[0]!.fetch("https://elsewhere.example/mf-manifest.json")).toBeUndefined();
  const answer = await plugins[0]!.fetch(ENTRY)!;
  expect(answer).toBeInstanceOf(Response);
  expect(await answer.text()).toBe(v1.manifest);
  await scope.__FEDERATION__!.__NATIVE__!.__CACHE__!(async () => {}, CONTAINER);
  expect(evaluated).toEqual([v1.container]);
});
