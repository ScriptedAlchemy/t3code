import { createElement, useEffect, useState } from "react";
import { Text } from "react-native";

export default function Panel({ hostCreateElement }) {
  const [label, setLabel] = useState("");
  useEffect(() => {
    void import("./label").then((module) => setLabel(module.label));
  }, []);
  if (hostCreateElement !== createElement)
    throw new Error("The remote loaded another React runtime.");
  if (!label) return null;
  const report = () => {
    const nonce = process.env.EXPO_PUBLIC_T3_PROOF_NONCE;
    if (nonce)
      void fetch("http://127.0.0.1:8084/rendered", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ nonce, label }),
      }).catch(() => undefined);
  };
  return <Text onLayout={report}>{label}</Text>;
}
