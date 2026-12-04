import { lazy, Suspense, useState } from "react";
import { Text } from "react-native";

const Panel = lazy(() => import("t3_mobile_panel/Panel"));
export default function App() {
  return <Suspense fallback={<Text>Loading remote panel</Text>}><Panel hostStateHook={useState} /></Suspense>;
}
