import { webRemote } from "./federation.shared.config.ts";

export default webRemote("web-service-consumer", "t3_web_service_consumer_fixture", {
  "./web-service-consumer": "./src/webServiceConsumer.tsx",
  "./web-service-views": "./src/webServiceViews.tsx",
});
