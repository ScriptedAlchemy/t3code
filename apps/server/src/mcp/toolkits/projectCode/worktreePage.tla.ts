// TLA-ts model: following nextOffset lists every worktree exactly once, whatever limit each call
// passes. The listing itself is taken as fixed: a worktree added between two calls is not modeled.
// Run `npx tla@0.0.22 <this file> -noTE`.
import { worktreePage } from "./worktreePage.ts";

type Total = 0 | 1 | 3 | 31 | 32 | 33 | 65;
type Limit = 1 | 2 | 3 | 31 | 32 | 33 | 200;

let total: Total = 0;
let phase: "idle" | "listing" | "done" = "idle";
let offset = 0;
// Rows 0 to `listed` have been shown once each, as long as every page starts there.
let listed = 0;
let startsWhereTheLastEnded = true;
let rows = 0;
let allowed = 32;
let movesOn = true;

export function openListing(worktrees: Total) {
  if (phase !== "idle") return;
  total = worktrees;
  phase = "listing";
}

function show(page: { readonly end: number; readonly nextOffset: number | null }, most: number) {
  startsWhereTheLastEnded = offset === listed;
  rows = page.end - offset;
  allowed = most;
  movesOn = page.nextOffset === null || page.nextOffset > offset;
  listed = page.end;
  if (page.nextOffset === null) phase = "done";
  else offset = page.nextOffset;
}

export function readPage(limit: Limit) {
  if (phase !== "listing") return;
  show(worktreePage(total, offset, limit), limit < 32 ? limit : 32);
}

export function readDefaultPage() {
  if (phase !== "listing") return;
  show(worktreePage(total, offset), 32);
}

export const neverMoreThanAsked = () => rows <= allowed;
export const noRowTwiceOrSkipped = () => startsWhereTheLastEnded;
export const endsOnlyWhenAllAreListed = () => phase !== "done" || listed === total;
export const everyPageMovesOn = () => movesOn;
