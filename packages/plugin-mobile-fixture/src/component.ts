import { createElement, useState } from "react";
import { Text } from "react-native";

export default function NativeFixtureComponent() {
  const [message] = useState("Hello from a federated remote");
  return createElement(Text, { style: { color: "#168460", fontSize: 18 } }, message);
}
