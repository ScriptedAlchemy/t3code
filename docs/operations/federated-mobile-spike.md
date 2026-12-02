# Native Module Federation spike

The spike adds an opt-in fixture built with `@module-federation/metro` 2.9.5, Expo SDK 58 and Metro 0.87.1. The fixture has its own Metro config and exposes a React Native component and a scoped service. The host resolves the manifest URL from the platform when the developer taps the load button. It supplies the React, React Native, Effect and Plugin API modules used by the fixture, with version checks and no bundled fallback copies.

## iOS Simulator

From the spike checkout, install dependencies and the matching development client with a simulator selected.

```bash
vp i
vp run mobile:install ios <simulator-udid>
```

Build and serve the fixture from a separate terminal. The server root is `dist` so the iOS manifest is at `http://127.0.0.1:3110/ios/mf-manifest.json`.

```bash
cd packages/plugin-mobile-fixture
vp run build:federation ios
python3 -m http.server 3110 --bind 127.0.0.1 --directory dist
```

From the checkout root, start the development client bundler.

```bash
cd apps/mobile
T3_NATIVE_FEDERATION=1 vp run dev:client --port 8081
```

Open **T3 Code Dev** in the Device panel and connect it to this Metro server. The Expo dev-client link for a simulator on the same Mac is `t3code-dev://expo-development-client/?url=http%3A%2F%2F127.0.0.1%3A8081`. If you choose another Metro port, update the link. No T3 Code server connection is required for the probe.

Open **Settings → Labs → Native Module Federation** and tap **Load federated fixture**. The remote view should show **Hello from a federated remote** and the service result should read **Hello, T3 Code!**. Stop the fixture server and reload the app before trying again from a cold start. The screen should show **Federated remote unavailable** and leave Settings navigation usable. Restart Metro with the flag unset to confirm the section disappears.

Android uses the same artifact server with `vp run build:federation android`. The Android Emulator reaches the host through `10.0.2.2:3110`.

## Headless verification

Run from the checkout root. Use separate processes for the two remote builds because the Metro plugin generates files in the fixture's local `node_modules/.mf-metro` directory.

```bash
(cd packages/plugin-mobile-fixture && vp run build:federation ios && node prove.mjs ios)
(cd packages/plugin-mobile-fixture && vp run build:federation android && node prove.mjs android)
(cd apps/mobile && CI=1 APP_VARIANT=development T3_NATIVE_FEDERATION=1 vp exec expo export --platform ios --platform android --no-bytecode --max-workers 4 --output-dir /tmp/t3-native-host-on)
(cd apps/mobile && CI=1 APP_VARIANT=development vp exec expo export --platform ios --platform android --no-bytecode --max-workers 4 --output-dir /tmp/t3-native-host-off)
```

The proof uses the actual manifest, container and both emitted chunks. The Federation runtime invokes the container's `init()` and `get()` in Node with native view and React hook mocks. It checks the component's text, the host's Effect schema identity and the scoped service result. Expo's `--no-bytecode` exports make it possible to inspect the host JavaScript for the Metro namespace and runtime registration. The simulator remains the check for Expo dev-client startup, native networking, Hermes evaluation and rendering.

The pnpm patch preserves Expo's serializer for host exports, fixes generated getters for shares without local copies, passes strict version checks through to the runtime and makes the static manifest point at the emitted chunks. Remote containers also scope their Metro prelude in a function. Hermes can evaluate a remote as a global script, so a top-level prelude would otherwise overwrite the host's Metro prefix and send its subsequent lazy imports to the remote. The fixture uses its own directory as Metro's bundle URL root. The host shares Uniwind's React Native export and lets Uniwind resolve its own React Native imports directly to avoid a startup cycle. The static fixture transport uses loopback and skips Fast Refresh registration.

## Distribution and service integration

The spike is scoped to development builds. Controlled internal or enterprise deployment has a different review path from public store distribution and still needs to meet the applicable program or distribution terms. Apple guideline 2.5.2 restricts downloaded code that introduces or changes features. Apple's developer agreement also limits interpreted code by primary purpose, platform security and storefront use. An OTA fix within the existing app's advertised purpose may qualify under those terms. A separately published federated remote that adds UI or a service can change functionality, even when the artifact contains only JavaScript. [App Store Review Guidelines](https://developer.apple.com/app-store/review/guidelines/#software-requirements) · [Apple Developer Program License Agreement](https://developer.apple.com/support/terms/apple-developer-program-license-agreement/#c33)

Google Play prohibits an app from updating itself outside Play and prohibits separately downloaded executable code such as DEX, JAR and native libraries. Its policy has an exception for code run by a VM or interpreter that provides indirect access to Android APIs, and separately requires runtime-loaded interpreted code to comply with Play policies. Hermes JavaScript could fit that exception depending on the app and the code's access. A publicly extensible plugin loader would need its own policy assessment. [Google Play Device and Network Abuse policy](https://support.google.com/googleplay/android-developer/answer/9888379?hl=en)

Expo Updates and EAS Update distribute a host JS bundle and assets to builds with a compatible runtime version. The manifest and chunks in this spike are fetched independently and sit outside Expo Updates' runtime-version matching and update signing. Delivering a loader through EAS Update does not change the store rules for what it downloads and runs. [EAS Update](https://docs.expo.dev/eas-update/introduction/) · [Runtime versions](https://docs.expo.dev/eas-update/runtime-versions/)

The fixture satisfies the `FeatureServiceImplementation` contract and runs with a temporary fixture scope. Connecting it to the feature service system requires native artifact descriptors and compatibility metadata, native release selection and an allowlisted loading path, validation against the selected release's declarations, and a mobile registry that acquires and disposes services with their owning scopes. The server's node service registry remains separate from native service activation.
