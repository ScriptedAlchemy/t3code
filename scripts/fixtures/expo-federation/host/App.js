import { lazy, Suspense, createElement } from "react";
import { Text } from "react-native";

const Panel = lazy(() => import("t3_mobile_panel/Panel"));
export default function App() {
  return (
    <Suspense fallback={<Text>Loading remote panel</Text>}>
      <Panel hostCreateElement={createElement} />
    </Suspense>
  );
}
