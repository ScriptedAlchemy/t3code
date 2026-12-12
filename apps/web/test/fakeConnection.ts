import { ConnectionDriver } from "@t3tools/client-runtime/connection";
import * as Layer from "effect/Layer";
import { Atom } from "effect/reactivity";
import { fakeDriver } from "./fakeEnvironment";

Atom.runtime.addGlobalLayer(Layer.succeed(ConnectionDriver, fakeDriver));
