import { defineNativePlugin, useNativePage } from "@t3tools/plugin-api/native";
import * as Effect from "effect/Effect";
import { createElement, useEffect, useState } from "react";
import { Pressable, Text, View, useColorScheme } from "react-native";

function NoteButton({ title, onPress, disabled = false }) {
  const dark = useColorScheme() === "dark";
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={{ minHeight: 48, alignItems: "center", justifyContent: "center" }}
    >
      <Text style={{ color: dark ? "#80bfff" : "#135c9e", opacity: disabled ? 0.6 : 1 }}>
        {title}
      </Text>
    </Pressable>
  );
}

function Notes({ parameters }) {
  const page = useNativePage();
  const foreground = useColorScheme() === "dark" ? "#f5f5f5" : "#1a1a1a";
  const [label, setLabel] = useState("");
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
      <Text style={{ color: foreground }}>{label || "Loading native extension"}</Text>
      {parameters.note ? <Text style={{ color: foreground }}>{parameters.note}</Text> : null}
      <Text style={{ color: foreground }}>
        {page.scope.threadId ?? "Open this page from a thread to insert context."}
      </Text>
      <NoteButton
        title="Open note sheet"
        onPress={() => page.openPage("note", { note: "Keep this native route" })}
      />
      <NoteButton
        title="Insert note"
        disabled={!page.canInsertComposerToken}
        onPress={() =>
          page.insertComposerToken({ kind: "text", text: "Review the native extension result." })
        }
      />
      <NoteButton
        title="Insert workspace file"
        disabled={!page.canInsertComposerToken}
        onPress={() => page.insertComposerToken({ kind: "file", path: "README.md" })}
      />
    </View>
  );
}

function Note({ parameters }) {
  const page = useNativePage();
  const foreground = useColorScheme() === "dark" ? "#f5f5f5" : "#1a1a1a";
  return (
    <View style={{ padding: 20, gap: 12 }}>
      <Text style={{ color: foreground }}>{parameters.note}</Text>
      <NoteButton title="Back to notes" onPress={page.back} />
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
