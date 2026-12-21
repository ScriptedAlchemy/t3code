import { connectionAtomRuntime } from "../connection/runtime";
import { uuidv4 } from "../lib/uuid";
import { appAtomRegistry } from "../state/atom-registry";
import { serverEnvironment } from "../state/server";
import { createNativeServerReadBinding } from "./serverReadBinding";

export const bindNativeServerRead = createNativeServerReadBinding(
  connectionAtomRuntime,
  appAtomRegistry,
  serverEnvironment,
  uuidv4,
);
