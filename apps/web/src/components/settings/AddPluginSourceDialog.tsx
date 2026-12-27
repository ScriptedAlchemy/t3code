import type { PluginRegistryPreview } from "@t3tools/contracts/pluginCatalog";
import { T, useGT, Var } from "gt-react";
import { PlusIcon } from "lucide-react";
import { useId, useState } from "react";

import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import type { usePluginCatalog } from "./pluginCatalog";
import { isProviderReleaseUrl, pluginDisplayText } from "@t3tools/client-runtime/pluginCatalog";

type Step =
  | { readonly kind: "url" }
  | { readonly kind: "registry"; readonly url: string; readonly preview: PluginRegistryPreview }
  | { readonly kind: "plugin"; readonly url: string };

/** Adds a registry, or one plugin when the address is its `provider.json`. */
export function AddPluginSourceDialog({
  api,
  environmentLabel,
}: {
  readonly api: ReturnType<typeof usePluginCatalog>;
  readonly environmentLabel: string;
}) {
  const gt = useGT();
  const urlId = useId();
  const errorId = useId();
  const [open, setOpen] = useState(false);
  const [url, setUrl] = useState("");
  const [step, setStep] = useState<Step>({ kind: "url" });
  const [error, setError] = useState<string | null>(null);
  const busy = api.pending !== null;
  const registryOnly = api.catalog?.overridden.provider === true;
  const blocked =
    registryOnly &&
    (step.kind === "plugin" || (step.kind === "url" && isProviderReleaseUrl(url.trim())));

  const submit = async () => {
    if (blocked) return;
    setError(null);
    if (step.kind === "url") {
      const address = url.trim();
      if (isProviderReleaseUrl(address)) {
        setStep({ kind: "plugin", url: address });
        return;
      }
      const result = await api.change({ action: "previewRegistry", url: address });
      if (!result.ok) setError(result.message);
      else if (result.value.preview)
        setStep({ kind: "registry", url: result.value.preview.url, preview: result.value.preview });
      return;
    }
    const result = await api.change(
      step.kind === "plugin"
        ? { action: "addUrl", url: step.url }
        : { action: "addRegistry", url: step.url },
    );
    if (result.ok) setOpen(false);
    else setError(result.message);
  };

  return (
    <>
      <Button
        size="xs"
        variant="ghost-muted"
        disabled={busy}
        onClick={() => {
          setUrl("");
          setStep({ kind: "url" });
          setError(null);
          setOpen(true);
        }}
      >
        <PlusIcon />
        <T>Add source</T>
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogPopup className="max-w-lg">
          <form
            className="contents"
            onSubmit={(event) => {
              event.preventDefault();
              if (!busy) void submit();
            }}
          >
            <DialogHeader aria-live="polite" aria-atomic>
              <DialogTitle>
                {step.kind === "url"
                  ? gt`Add a plugin source`
                  : step.kind === "registry"
                    ? gt`Add ${{ source: pluginDisplayText(step.preview.name) }}?`
                    : gt`Install this plugin?`}
              </DialogTitle>
              <DialogDescription>
                {registryOnly && step.kind !== "registry" ? (
                  <T>
                    Paste the address of a source. Provider plugins are set outside T3 Code, so you
                    can't install one by its address.
                  </T>
                ) : step.kind === "url" ? (
                  <T>
                    Paste the address of a source to list its plugins on{" "}
                    <Var>{environmentLabel}</Var>, or a <code>provider.json</code> address to
                    install one plugin.
                  </T>
                ) : step.kind === "registry" ? (
                  <T>
                    T3 Code does not review plugins from this source. Adding it doesn't install
                    anything.
                  </T>
                ) : (
                  <T>
                    T3 Code does not review this plugin. It runs with full access to{" "}
                    <Var>{environmentLabel}</Var>, so install it only if you trust the publisher.
                  </T>
                )}
              </DialogDescription>
            </DialogHeader>
            <DialogPanel>
              <div className="grid gap-3 text-sm wrap-anywhere">
                {step.kind === "url" ? (
                  <div className="grid gap-1.5">
                    <Label htmlFor={urlId}>
                      <T context="web address">Address</T>
                    </Label>
                    <Input
                      id={urlId}
                      type="url"
                      autoFocus
                      required
                      autoComplete="off"
                      spellCheck={false}
                      placeholder="https://example.com/registry.json"
                      value={url}
                      readOnly={busy}
                      aria-invalid={error !== null}
                      aria-describedby={error ? errorId : undefined}
                      onChange={(event) => {
                        setError(null);
                        setUrl(event.target.value);
                      }}
                    />
                  </div>
                ) : (
                  <p className="break-all text-muted-foreground">{step.url}</p>
                )}
                {step.kind === "registry" ? (
                  step.preview.plugins.length === 0 ? (
                    <p className="text-muted-foreground">
                      <T>This source doesn't list any plugins yet.</T>
                    </p>
                  ) : (
                    <ul className="max-h-60 divide-y overflow-y-auto rounded-lg border px-3">
                      {step.preview.plugins.map((plugin) => (
                        <li key={plugin.pluginId} className="py-2 font-medium">
                          {pluginDisplayText(plugin.title)}
                        </li>
                      ))}
                    </ul>
                  )
                ) : null}
                {error ? (
                  <p id={errorId} role="alert" className="text-destructive">
                    {error}
                  </p>
                ) : null}
                {error && step.kind === "url" && !registryOnly ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    className="w-fit"
                    disabled={busy}
                    onClick={() => {
                      setError(null);
                      setStep({ kind: "plugin", url: url.trim() });
                    }}
                  >
                    <T>Install it as one plugin instead</T>
                  </Button>
                ) : null}
              </div>
            </DialogPanel>
            <DialogFooter variant="bare">
              <Button
                type="button"
                variant="outline"
                disabled={busy}
                onClick={() => {
                  setError(null);
                  if (step.kind === "url") setOpen(false);
                  else setStep({ kind: "url" });
                }}
              >
                {step.kind === "url" ? gt`Cancel` : gt`Back`}
              </Button>
              <Button
                type="submit"
                disabled={blocked || !url.trim()}
                aria-disabled={busy || undefined}
              >
                {step.kind === "url"
                  ? busy
                    ? gt`Checking…`
                    : gt`Continue`
                  : step.kind === "registry"
                    ? busy
                      ? gt`Adding…`
                      : gt`Add source`
                    : busy
                      ? gt`Installing…`
                      : gt`Install plugin`}
              </Button>
            </DialogFooter>
          </form>
        </DialogPopup>
      </Dialog>
    </>
  );
}
