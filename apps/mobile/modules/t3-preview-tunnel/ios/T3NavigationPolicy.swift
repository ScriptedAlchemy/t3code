internal import Foundation

/// The environment's browser deny rules, as plugin-api's `compileBrowserOriginPolicy` reads them:
/// canonical http(s) origins. Until a host sets them every navigation is refused, so a view that
/// never hears the rules loads nothing rather than everything. `blocksAll` is the policy a client
/// uses when it cannot read the rules, which refuses everything but `about:` pages.
final class T3NavigationPolicy {
  private(set) var known = false
  private var blocksAll = true
  private var origins: Set<String> = []

  func update(deniedOrigins: [String], blocksAll: Bool) {
    origins = Set(deniedOrigins)
    self.blocksAll = blocksAll
    known = true
  }

  func refuses(_ url: URL) -> Bool {
    if !known || blocksAll { return url.scheme?.lowercased() != "about" }
    guard let origin = Self.origin(of: url) else { return false }
    return origins.contains(origin)
  }

  /// The URL's origin in the form `new URL(url).origin` gives, or nil when it has none.
  static func origin(of url: URL) -> String? {
    guard let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https",
      let host = url.host?.lowercased(), !host.isEmpty
    else { return nil }
    let shownHost = host.contains(":") && !host.hasPrefix("[") ? "[\(host)]" : host
    let defaultPort = scheme == "http" ? 80 : 443
    guard let port = url.port, port != defaultPort else { return "\(scheme)://\(shownHost)" }
    return "\(scheme)://\(shownHost):\(port)"
  }
}
