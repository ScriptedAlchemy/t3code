import { getBundleOrigin } from "expo/internal/bundle-origin";
import ExpoHMRClient from "expo/src/async-require/hmr.ts";

// Expo's async loader can evaluate a federation artifact from another server, but that artifact
// has no graph in the host Metro. Keep host chunks on Expo's existing HMR connection.
export default {
  registerBundle(requestUrl: string) {
    const hostOrigin = getBundleOrigin();
    if (hostOrigin !== null && getBundleOrigin(requestUrl) === hostOrigin) {
      ExpoHMRClient.registerBundle(requestUrl);
    }
  },
};
