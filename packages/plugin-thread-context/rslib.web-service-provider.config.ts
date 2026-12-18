import { webRemote } from "./federation.shared.config.ts";

export default webRemote("web-service-provider", "t3_web_service_provider_fixture", {
  "./web-service-provider": "./src/webServiceProvider.ts",
});
