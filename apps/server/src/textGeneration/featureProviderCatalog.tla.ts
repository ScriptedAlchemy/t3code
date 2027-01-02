// Model the publication fence shared by the picker and generation tasks. Instance numbers
// stand for object identity; an unchanged instance can still change account or model catalog.
import { currentProviderOffers } from "./FeatureProviderCatalog.ts";

const choices = [
  { instance: 0, model: "picked" },
  { instance: 1, model: "unrelated" },
];
let live = [0, 1];
let pickedModelCurrent = true;
let otherModelCurrent = true;
let phase: "idle" | "picked" | "finished" = "idle";
let shouldKeepPicked = false;
let usedPicked = false;

export function pickerReads() {
  if (phase !== "idle") return;
  phase = "picked";
}

export function unrelatedProviderChanges(change: "offline" | "replacement" | "reordered") {
  if (phase !== "picked") return;
  if (change === "offline") otherModelCurrent = false;
  if (change === "replacement") live = [0, 2];
  if (change === "reordered") live = [1, 0];
}

export function pickedProviderChanges(change: "account" | "replacement") {
  if (phase !== "picked") return;
  if (change === "account") pickedModelCurrent = false;
  if (change === "replacement") live = live.filter((instance) => instance !== 0);
}

export function taskReads() {
  if (phase !== "picked") return;
  shouldKeepPicked = live.includes(0) && pickedModelCurrent;
  usedPicked = currentProviderOffers(choices, live, (offer) =>
    offer.model === "picked" ? pickedModelCurrent : otherModelCurrent,
  ).some(({ model }) => model === "picked");
  phase = "finished";
}

export const selectedOfferSurvivesUnrelatedChanges = () =>
  phase !== "finished" || !shouldKeepPicked || usedPicked;
export const staleSelectedOfferIsNotUsed = () =>
  phase !== "finished" || shouldKeepPicked || !usedPicked;
