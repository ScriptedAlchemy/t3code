import { useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";
import { RenderErrorBoundary } from "../../components/RenderErrorBoundary";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { SettingsSection } from "../settings/components/SettingsSection";
import { loadNativeFederationFixture } from "./native-federation";

type ProbeState =
  | { readonly status: "idle" | "loading" }
  | { readonly status: "unavailable"; readonly details: string }
  | ({ readonly status: "loaded" } & Awaited<ReturnType<typeof loadNativeFederationFixture>>);

export function NativeFederationProbe() {
  const gt = useGT();
  const [state, setState] = useState<ProbeState>({ status: "idle" });
  const unavailable = gt("Federated remote unavailable");

  async function loadFixture() {
    setState({ status: "loading" });
    try {
      const result = await loadNativeFederationFixture();
      setState({ status: "loaded", ...result });
    } catch (error) {
      setState({
        status: "unavailable",
        details: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const Component = state.status === "loaded" ? state.Component : null;
  return (
    <SettingsSection title={gt("Native Module Federation")}>
      <View className="gap-3 p-4">
        <Button
          label={gt("Load federated fixture")}
          loading={state.status === "loading"}
          onPress={() => void loadFixture()}
        />
        {state.status === "unavailable" ? (
          <>
            <Text accessibilityLiveRegion="polite">{unavailable}</Text>
            <Text selectable>{state.details}</Text>
          </>
        ) : null}
        {state.status === "loaded" && Component ? (
          <RenderErrorBoundary
            resetKeys={[state]}
            renderFallback={({ details }) => (
              <>
                <Text accessibilityLiveRegion="polite">{unavailable}</Text>
                <Text selectable>{details}</Text>
              </>
            )}
          >
            <Component />
            <Text>{state.message}</Text>
          </RenderErrorBoundary>
        ) : null}
      </View>
    </SettingsSection>
  );
}
