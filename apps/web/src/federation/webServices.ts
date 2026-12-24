import {
  createClientServiceContainer,
  type ClientServiceContainer,
  type ClientServiceOwner,
  type ClientServicePlugin,
} from "@t3tools/client-runtime/client-feature-services";
import type { RpcSession } from "@t3tools/client-runtime/rpc";

export interface WebServiceOwner extends ClientServiceOwner {
  readonly session: RpcSession;
}
export type WebServicePlugin = ClientServicePlugin;
export type WebServiceContainer = ClientServiceContainer<WebServiceOwner>;

export const createWebServiceContainer: (
  plugins: ReadonlyArray<WebServicePlugin>,
) => WebServiceContainer = createClientServiceContainer;
