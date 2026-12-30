import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import { daily, every, Tick, webhook, WebhookRequest } from "./triggers.ts";
import { issues, pullRequests } from "./forgeApi.ts";
import { cancel, runs, signal, signalAll, start, store, withdraw } from "./stepServices.ts";
import { Issue, IssueDetail, PullRequest, PullRequestStanding } from "./WorkflowForge.ts";
import {
  invoke,
  skip,
  sleep,
  step,
  stop,
  subject,
  tags,
  title,
  wait,
  within,
  workflow,
} from "./workflow.ts";
import { agent, ask } from "./workflowAgent.ts";

// Workflow files receive the engine's own Effect modules as globals. Export one
// object so Rspack links every binding across chunks. A namespace of re-exports
// can leave getters pointing at missing imports in the installed server.
export const api = {
  Duration,
  Effect,
  Option,
  Schedule,
  Schema,
  daily,
  every,
  Tick,
  webhook,
  WebhookRequest,
  issues,
  pullRequests,
  cancel,
  runs,
  signal,
  signalAll,
  start,
  store,
  withdraw,
  Issue,
  IssueDetail,
  PullRequest,
  PullRequestStanding,
  invoke,
  skip,
  sleep,
  step,
  stop,
  subject,
  tags,
  title,
  wait,
  within,
  workflow,
  agent,
  ask,
};
