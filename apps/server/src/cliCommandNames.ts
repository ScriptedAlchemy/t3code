// binMain.ts reads this before the CLI loads, to choose how to use the compile cache.
const CLI_ONLY_COMMANDS = [
  "help",
  "acp-mcp-bridge",
  "acp-mcp-call",
  "app",
  "pair",
  "auth",
  "environment",
  "mcp",
  "browser",
  "project",
  "thread",
  "usage",
  "feedback",
  "workflow",
  "up",
  "status",
  "service",
  "update",
  "install",
  "uninstall",
  "__claude-history",
  "__speech-worker",
  "__ssh-helper",
  "__service-preflight",
  "theme",
  "trace",
  "doctor",
  "plugins",
  "policy",
  "triage",
  "connect",
  "__service-launcher",
] as const;

/** Every subcommand. A new one must be listed here unless it runs the server in its own process. */
export type CliCommandName = (typeof CLI_ONLY_COMMANDS)[number] | "serve" | "start";

export const isCliOnlyCommand = (command: string | undefined) =>
  CLI_ONLY_COMMANDS.some((name) => name === command);
