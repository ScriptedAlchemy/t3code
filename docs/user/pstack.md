# pstack

pstack is [Lauren Tan's](https://github.com/cursor/plugins/tree/main/pstack) set of rigorous agent
workflows, such as `architect`, `arena`, `how`, `why`, and `poteto-mode`. It is a T3 Code plugin that
runs through T3 Code's orchestration tools across supported providers. Its multi-model steps can mix providers. For example,
one `$pstack:architect` can run an Opus runner and a GPT runner side by side, whichever provider
your thread uses.

## Install it

1. Open **Settings → Plugins** and pick the environment that runs your threads.
2. Select **Install** next to **pstack**, then **Restart**. This stops running agents there.

The `pstack:` skills then appear in the composer, on your phone too. If they don't, check that **pstack**
is installed and enabled in **Settings → Plugins**. With the plugin installed, sending
`$pstack:architect` also tells you whether it is off, still starting, or failed to start.

T3 Code used to include pstack. After you update from such a release, install the plugin once to get
the skills back. Model choices saved in Settings are kept. To keep choices from
`pstack/models.md`, copy them from the file on disk into the plugin's Settings page. To bring over
older project notes, ask `$pstack:setup-pstack` to copy them. The originals stay in place, and notes
you already have are not replaced.

## Turn it off

Open **Settings → Plugins → pstack** for the environment that runs your threads. Select **Disable**,
then **Restart**. Your model choices are kept. To use pstack again, select **Enable**, then **Restart**.

## Choose models

Open **Settings → Plugins → pstack** on web or desktop. **Models** lists every pstack role with what it
runs on now, and changes apply to new tasks without a restart. The defaults follow the providers and
models you have, so they change when you add or remove one.
[How plugin models work](./plugins.md#choose-a-plugins-models)

If you want help choosing, run `$pstack:setup-pstack` in a thread. It reads the providers and models of
this environment and suggests a model for each role. You never have to run it. Run it in the project
whose work should inform your choices: when blind model evaluations are enabled, it can use that
project's scored subagent work to explain a recommendation. Choices apply across the environment.
[Model evaluations](model-evaluations.md)

Arena runners, architect runners, and interrogate reviewers run all their models together. The other
roles run one model per task.

## Run a workflow

Type `$` or `/` in the composer and pick a `pstack:` skill, for example `$pstack:architect design the
cache layer`. Start rigorous work with `$pstack:poteto-mode`; it picks the other skills as it goes.
Helper agents appear under the thread as tasks you can open, follow, or stop.
Use `$pstack:automate-maintainer` or `$pstack:automate-team` to capture a maintainer’s or team’s engineering conventions.
Mentioning pstack without a skill, such as “use pstack principles”, points the agent at the plugin’s files so it can read the skills, but runs no workflow.

When a model becomes unavailable, pools use their remaining choices; if none remain, they use your
thread’s model. Panels keep every seat, using your thread’s model for unavailable entries. The agent
tells you when a model was replaced; change your choices on the plugin's page.
If your thread's provider cannot start a child either, pstack reports the unavailable seat and checks
the current capabilities before choosing another target.

## Good to know

- pstack runs on the machine the thread runs on. A linked machine needs the plugin and its own model
  choices, since its providers differ.
- OpenCode sessions using an external **Server URL** do not expose T3's orchestration tools. Leave
  that setting blank to let T3 manage the server before running a pstack workflow.
- Long-running workflows use T3 Code's scheduled tasks and pull request watching. Remove schedules you
  no longer need from the scheduled tasks list.
- If you also installed pstack as a Codex or Claude Code plugin, T3 Code turns that plugin off in
  the sessions it starts while the T3 Code plugin runs, so agents see one copy. Your own Codex and Claude Code
  sessions outside T3 Code keep it. A Cursor install is only replaced in the composer. Only the
  T3 Code skills can mix providers.
