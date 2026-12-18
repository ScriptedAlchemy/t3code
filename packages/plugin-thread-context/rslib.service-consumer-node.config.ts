import { nodeRemote } from "./federation.shared.config.ts";

export default nodeRemote("service-consumer-node", "t3_service_consumer_fixture_node", {
  "./service-consumer": "./src/serviceConsumerServer.ts",
});
