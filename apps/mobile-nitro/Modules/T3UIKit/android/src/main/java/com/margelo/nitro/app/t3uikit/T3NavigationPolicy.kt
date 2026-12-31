package com.margelo.nitro.app.t3uikit

import java.net.URI

/**
 * The environment's browser deny rules, as plugin-api's `compileBrowserOriginPolicy` reads them:
 * canonical http(s) origins. Until a host sets them every navigation is refused, so a view that
 * never hears the rules loads nothing rather than everything. `blocksAll` is the policy a client
 * uses when it cannot read the rules, which refuses everything but `about:` pages. Read from the
 * WebView's request thread as well as the main thread.
 */
internal class T3NavigationPolicy {
  private class Rules(val blocksAll: Boolean, val origins: Set<String>)

  @Volatile private var rules: Rules? = null

  val known: Boolean
    get() = rules != null

  fun update(deniedOrigins: List<String>, blocksAll: Boolean) {
    rules = Rules(blocksAll, deniedOrigins.toSet())
  }

  fun refuses(url: String): Boolean {
    val current = rules
    return if (current == null || current.blocksAll) {
      !url.startsWith("about:", ignoreCase = true)
    } else {
      originOf(url)?.let { it in current.origins } ?: false
    }
  }

  companion object {
    /** The URL's origin in the form `new URL(url).origin` gives, or null when it has none. */
    fun originOf(url: String): String? {
      val uri = runCatching { URI(url) }.getOrNull()
      val scheme = uri?.scheme?.lowercase()?.takeIf { it == "http" || it == "https" }
      val host = uri?.host?.lowercase()?.takeIf { it.isNotEmpty() }
      if (uri == null || scheme == null || host == null) return null
      val shown = if (host.contains(':') && !host.startsWith("[")) "[$host]" else host
      val defaultPort = if (scheme == "http") 80 else 443
      return if (uri.port == -1 || uri.port == defaultPort) {
        "$scheme://$shown"
      } else {
        "$scheme://$shown:${uri.port}"
      }
    }
  }
}
