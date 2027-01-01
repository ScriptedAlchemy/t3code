import { Android, iOS } from "nitro-core";
import type { View } from "nitro-ui-renderer/hybrids";

export * from "#nitro/TunnelWebView";

/** Where the page is, as the bar shows it. */
export interface TunnelNavigation {
  url: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  /** The page's theme-color, else its background, as #rrggbb; empty when unknown. */
  pageColor: string;
}

/** A failed load. `code` -1 with an empty `url` means the view could not set up the tunnel. */
export interface TunnelLoadError {
  code: number;
  description: string;
  /** The address that failed, or empty when WebKit did not report it. */
  url: string;
  /** What the proxy saw, shown with the error so a report carries it. */
  debug: string;
  /** "environment", "port", "outdated", or empty. */
  cause: string;
}

/**
 * The environment's browser deny rules: canonical http(s) origins no frame may navigate to.
 * `blocksAll` is the policy for rules the client could not read, refusing all but `about:` pages.
 */
export interface TunnelNavigationPolicy {
  deniedOrigins: string[];
  blocksAll: boolean;
}

/**
 * apps/mobile's T3PreviewTunnel view: `localhost` is the environment's loopback, via its tunnel.
 * Each connection asks JS for a ticketed tunnel URL through `onAccessRequest`; answer with
 * `resolveAccess`. `environmentId` is read once: remount for another environment.
 */
@iOS({ language: "swift", implementation: { className: "HybridTunnelWebView" } })
@Android({ language: "kotlin", implementation: { className: "HybridTunnelWebView" } })
export declare class TunnelWebView extends View {
  public constructor();
  environmentId: string;
  /** Loads when it changes and differs from the page showing. */
  url: string;
  /** Room at the top the page scrolls under, for a bar laid over it. */
  topInset: number;
  /** Until set, the view refuses every navigation, holding the first load until it is. */
  navigationPolicy: TunnelNavigationPolicy;
  /** Opens `url`, even when it is the address already showing. */
  loadUrl(url: string): void;
  goBack(): void;
  goForward(): void;
  /** Retries what failed, or reloads the page. */
  reload(): void;
  /** Answers an access request with the tunnel URL, or undefined when it is out of reach. */
  resolveAccess(requestId: string, url: string | undefined): void;
  setOnAccessRequest(listener: ((requestId: string) => void) | undefined): void;
  setOnNavigationChange(listener: ((navigation: TunnelNavigation) => void) | undefined): void;
  setOnLoadError(listener: ((error: TunnelLoadError) => void) | undefined): void;
  /** How far the user has scrolled down since the top, every few dozen points. */
  setOnPageScroll(listener: ((y: number) => void) | undefined): void;
  /** A load, link, redirect or frame the deny rules refused, with its address. */
  setOnNavigationBlocked(listener: ((url: string) => void) | undefined): void;
}
