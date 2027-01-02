# Text generation models

T3 Code uses an LLM for lightweight background text tasks: thread titles, branch names, commit messages, PR titles/descriptions, and voice transcript cleanup. Configure the default in **Settings → Threads → Text generation model** (overridable separately in **Settings → Source control & issues** and **Settings → Voice**).

By default, a coding agent handles these tasks by starting a session per request. Adding a dedicated **text generator** API is usually much faster and cheaper.

## Add a text generator

Open **Settings → Providers → Text generators → Add generator** (**Add text generator** on mobile; stored per environment; API keys support [Secrets](./secrets.md)):

- **OpenAI** or **Anthropic**: Enter an API key.
- **OpenRouter**: Enter an OpenRouter API key to use any model it serves.
- **Custom (OpenAI-compatible)**: Enter a base URL (e.g. Ollama at `http://localhost:11434/v1` or LM Studio—`localhost` resolves on the environment's server).

Click **Test** beside a model picker to verify the key works, or **Show models** to refresh the catalog. On mobile, **Test** and **Models** are on the generator's own page; pull the list down to refresh it. An enabled generator that fails a request returns an error. Disabling or removing it can select a different provider, including a cloud model. Check the default and any source control or voice overrides before sending private text.

**Instructions for plugins** are visible only to plugins that ask to use them with this generator.

## Plugin model calls

A plugin's own model calls start off. Turn on each plugin and set its daily limit under **Settings → Plugins → Plugin model use**. A plugin at its limit stops until midnight on the environment's server. A call counts on the day it is sent, and a call that T3 Code stops before sending does not count.

Codex can send a failed call again by itself. T3 Code turns that off for plugin calls, except when your organization limits which model providers Codex may use, when Codex is older than 0.115, or when T3 Code cannot read Codex's settings. A repeated call still counts as one toward the daily limit.

**Pause plugin model use** stops these calls for every plugin and keeps each plugin's setting. It does not stop agent runs that plugins start in threads, and the daily limit does not count them.

## Limitations

- **Review guides** always require a coding agent (Codex, Claude or Grok Build), not a text generator—choose one under **Settings → Source control & issues → Review guide model**.
- A [managed policy](./managed-policy.md) that restricts providers also disables text generators.
