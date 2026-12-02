if (process.env.EXPO_PUBLIC_T3_NATIVE_FEDERATION === "1") {
  require("mf:init-host");
  require("mf:async-require");
}
