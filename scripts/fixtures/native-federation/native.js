import { defineNativePlugin, useNativePage } from "@t3tools/plugin-api/native";
import * as Effect from "effect/Effect";
import { createElement, useEffect, useState } from "react";
import { Button, Text, View } from "react-native";
import { notesService } from "./notesService";

function Notes({ parameters }) {
  const page = useNativePage();
  const [label, setLabel] = useState("");
  const [scopedNote, setScopedNote] = useState("");
  useEffect(() => {
    let mounted = true;
    void import("./label").then((module) => {
      if (mounted) setLabel(module.label);
    });
    return () => {
      mounted = false;
    };
  }, []);
  return (
    <View style={{ padding: 20, gap: 12 }}>
      <Text accessibilityRole="header">Federated notes</Text>
      <Text>{label || "Loading native extension"}</Text>
      {parameters.note ? <Text>{parameters.note}</Text> : null}
      <Text>{page.scope.threadId ?? "Open this page from a thread to insert context."}</Text>
      {scopedNote ? <Text>{scopedNote}</Text> : null}
      <Button
        title="Read scoped note"
        disabled={!page.scope.threadId}
        onPress={async () => {
          const result = await page.service("note", notesService, "Scoped native note");
          if (result.ok) setScopedNote(result.value);
        }}
      />
      <Button
        title="Open note sheet"
        onPress={() => page.openPage("note", { note: "Keep this native route" })}
      />
      <Button
        title="Insert note"
        disabled={!page.canInsertComposerToken}
        onPress={() =>
          page.insertComposerToken({ kind: "text", text: "Review the native extension result." })
        }
      />
      <Button
        title="Insert workspace file"
        disabled={!page.canInsertComposerToken}
        onPress={() => page.insertComposerToken({ kind: "file", path: "README.md" })}
      />
    </View>
  );
}

function Note({ parameters }) {
  const page = useNativePage();
  return (
    <View style={{ padding: 20, gap: 12 }}>
      <Text>{parameters.note}</Text>
      <Button title="Back to notes" onPress={page.back} />
    </View>
  );
}

export const nativePlugin = defineNativePlugin(
  {
    pluginId: "example/native-notes",
    releaseId: process.env.EXPO_PUBLIC_T3_NATIVE_FIXTURE_RELEASE_ID ?? "v1",
    hostApiVersion: "1",
  },
  [
    { localId: "notes", Component: Notes },
    {
      localId: "note",
      Component: Note,
      decodeParameters: (input) => ({ note: input.note ?? "Native note" }),
    },
  ],
  { react: createElement, reactNative: View, effect: Effect.succeed },
);
