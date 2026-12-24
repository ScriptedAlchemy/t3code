import { defineNativePlugin, useNativePage } from "@t3tools/plugin-api/native";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { createElement, useEffect, useState } from "react";
import { Pressable, Text, View, useColorScheme } from "react-native";

import { notesService } from "./notesService";

const readThreadContext = {
  localId: "thread-context",
  version: "1",
  scope: "thread",
  access: "read",
  input: Schema.Struct({}),
  output: Schema.Struct({ projectTitle: Schema.String, threadTitle: Schema.String }),
  error: Schema.Never,
};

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

function ComposerButtons({ page }) {
  return (
    <>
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
    </>
  );
}

function Notes({ parameters, serverRead }) {
  const page = useNativePage();
  const foreground = useColorScheme() === "dark" ? "#f5f5f5" : "#1a1a1a";
  const [label, setLabel] = useState("");
  const [scopedNote, setScopedNote] = useState("");
  const [serverContext, setServerContext] = useState("");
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
      {process.env.EXPO_PUBLIC_T3_NATIVE_FIXTURE_SCOPED === "1" && !serverRead ? (
        <>
          <NoteButton
            title="Read scoped note"
            disabled={!page.scope.threadId}
            onPress={async () => {
              const result = await page.service("note", notesService, "Scoped native note");
              if (result.ok) setScopedNote(result.value);
            }}
          />
          {scopedNote ? <Text style={{ color: foreground }}>{scopedNote}</Text> : null}
        </>
      ) : null}
      {serverRead ? (
        <>
          <NoteButton
            title="Read server thread context"
            disabled={!page.scope.threadId}
            onPress={async () => {
              const result = await page.readServer(readThreadContext, {});
              if (result.ok)
                setServerContext(`${result.value.projectTitle} / ${result.value.threadTitle}`);
              else if (result.code !== "cancelled") setServerContext(`Server read: ${result.code}`);
            }}
          />
          {serverContext ? <Text style={{ color: foreground }}>{serverContext}</Text> : null}
        </>
      ) : null}
      <NoteButton
        title="Open note sheet"
        onPress={() => page.openPage("note", { note: "Keep this native route" })}
      />
      <ComposerButtons page={page} />
    </View>
  );
}

function Note({ parameters }) {
  const page = useNativePage();
  const foreground = useColorScheme() === "dark" ? "#f5f5f5" : "#1a1a1a";
  return (
    <View style={{ padding: 20, gap: 12 }}>
      <Text style={{ color: foreground }}>{parameters.note}</Text>
      <ComposerButtons page={page} />
      <NoteButton title="Back to notes" onPress={page.back} />
    </View>
  );
}

/** The `serverRead` build pairs with the Thread Context example's Node release, which answers its read. */
export function createNativeNotesPlugin(serverRead) {
  return defineNativePlugin(
    {
      pluginId: serverRead ? "t3/thread-context" : "example/native-notes",
      releaseId: serverRead
        ? "thread-context-state-v2"
        : (process.env.EXPO_PUBLIC_T3_NATIVE_FIXTURE_RELEASE_ID ?? "v1"),
      hostApiVersion: "1",
    },
    [
      {
        localId: "notes",
        Component: ({ parameters }) => <Notes parameters={parameters} serverRead={serverRead} />,
      },
      {
        localId: "note",
        Component: Note,
        decodeParameters: (input) => ({ note: input.note ?? "Native note" }),
      },
    ],
    { react: createElement, reactNative: View, effect: Effect.succeed },
  );
}

export const nativePlugin = createNativeNotesPlugin(
  process.env.EXPO_PUBLIC_T3_NATIVE_FIXTURE_SERVER_READ === "1",
);
