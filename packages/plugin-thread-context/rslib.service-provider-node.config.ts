import { nodeRemote } from "./federation.shared.config.ts";

export default nodeRemote("service-provider-node", "t3_service_provider_fixture_node", {
  "./service-provider": "./src/serviceProviderServer.ts",
});
