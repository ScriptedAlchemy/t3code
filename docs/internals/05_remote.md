# Remote environments

Verify environment identity before sending credentials. Routes and repository matches are hints.
Never downgrade HTTPS or fall back to loopback. Changing the route set revokes PR routing trust.
Reordering preserves it. Keep [identity repair state](../../apps/server/src/environment/ServerEnvironment.ts)
across competing initializers.

A `.local` name follows the same plain HTTP token rule and route order as a LAN address.
It cannot use a LAN credential whose proof binds the socket’s IPv4 address.

## Peer links

- [Peer calls](../../apps/server/src/peer/PeerLinks.ts) intersect `T3-Mode-Limit` with the target's grant.
  Namespace retry keys by caller because callers share one target session.
- Below Full access, preserve [linkOrigin](../../apps/server/src/mcp/linkOrigin.ts) through forks,
  children and spawns. Only same-origin threads may be changed. No project, settings, schedule
  or link changes. Skip setup and layout commands. Refuse launches requiring a layout.
  Even Full access needs [layout approval](04_environment-auth.md#non-standard-principals).
- Reserve a [linked write’s request key](01_architecture.md#agent-request-keys) before sending.
  Free it only when the write provably did not happen. If the reply was lost, require a check of
  the linked machine and a new key rather than risking duplicate work.
- A captain's takeover of a linked thread never moves the thread. It is two records, one on each
  machine, joined by a `claimId`. [One attempt](../../apps/server/src/peer/CaptainClaims.ts): a
  failed takeover is undone once and reported, with no retries or recovery. The thread's user can
  always release it with the captain's machine off or unlinked.
- A plugin may read its own copy on a linked machine, in [one hop](../../apps/server/src/mcp/toolkits/features/peerReadRules.ts).
  Every link access allows reads, so the live link session is the access check. Repeat it before
  the answer leaves. Require the same release on both machines and a tool declared read-only and
  for links. Without a thread, reach only environment operations, without project data, history or
  evidence. Check the session before looking up tools, so an ended link cannot learn which plugins
  run there. Lend no peer reads to a linked call or to a thread a link started.
- Keep thread relay read-only. Only Full access can mint client pairing on the target.
  Enforce it there. Keep pairing human-triggered and check every delegated scope for new links.

## Route traps

- Hosted pairing keeps the secret in the fragment and strips it from history.
- Chromium ignores PAC for loopback. Remote previews need fixed SOCKS5, renderer-issued media
  tickets per connection and no direct fallback. Tunnel loopback only, never link-local.
  Both listeners must verify the local OS user on Linux and macOS. Windows lacks that check.
- [SSH cleanup](../../packages/ssh/src/tunnel.ts) stops only servers it launched.
  Negotiate capabilities across versions. See [updates](07_server-updates.md).
