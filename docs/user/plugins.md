# Plugins

Plugins add providers, connections and features to T3 Code. Manage them in **Settings → Plugins**.
They are installed on the machine that runs T3 Code, so pick the environment at the top of the page
first.

On your phone, the same page lists the plugins of each connected environment. You can install, update,
turn off and uninstall them there, change their options, open the screens they offer, and restart
T3 Code. Sources, rollback, models and **Needs confirmation** need web or desktop.

A plugin runs with full access to that machine. Install plugins only from publishers you trust.

## Install a plugin

1. Find the plugin under **Available** and select **Install**. The confirmation names its publisher
   and source. A plugin that can't run on this environment says why.
2. Select **Restart** in the reminder at the top of the page. This stops running agents, so wait for
   them to finish. The page reconnects when T3 Code is back. If the desktop app runs T3 Code on that
   machine, the whole app closes and opens again, with your drafts and windows. If you started T3 Code from a terminal,
   nothing starts it again, so the reminder tells you what to do on that machine instead. If the
   plugin's page then asks you to reload, select **Reload**.
3. Open the plugin and add any options it needs, such as a server and its key. These apply without
   another restart. Choosing a plugin's message editor or composer footer
   does need one.

If the plugin connects provider accounts, select **Connect an account** on its page. T3 Code opens
that account in **Settings → Providers**, at the setting to change.

## Set up code search after an update

[Code navigation](code-navigation.md) and agent code queries require TraceDecay. In **Settings → Plugins**,
choose the environment that holds your project. Install and enable **TraceDecay**, open its page,
and turn on **Code search in drafts and threads** under **Project intelligence**. Wait for running
agents to finish before restarting that server. Repeat for each linked environment that hosts projects.

Updating TraceDecay from the same source keeps your code search choice, and so does rolling back that
update. Uninstalling it or changing its source turns code search off. Changing its source includes
replacing the official source's copy with one installed from its own address, and rolling back from
that copy to the official one. To use code search again, make sure TraceDecay is installed and
enabled, turn on **Code search in drafts and threads**, then restart.

## Restore pstack after an update

Open **Settings → Plugins** in each environment where you want pstack skills. Install
**pstack** if it is missing. If you turned off the built-in version, T3 Code carries
that choice over to an existing plugin installation, including its rollback selection.
Enable the plugin to turn it back on, then restart that environment.

To bring over older model choices and project notes, follow
[the plugin's guide](https://github.com/ScriptedAlchemy/t3-plugins/tree/main/plugins/pstack#move-from-the-built-in-pstack).

## Bring back the context meter and plan actions

The context window indicator in the composer and the actions for a proposed plan are now plugins. If
you had them on, T3 Code offers each one once on web and desktop. You can also install them in
**Settings → Plugins**, then restart.

- **Context meter** shows how full the agent's context is. Point at the ring for details, or to
  compact the context.
- **Plan follow-ups** needs plan mode, in **Settings → Labs**. When a plan is ready and the composer is
  empty, select **Implement**, or **Implement in a new thread** to do it in the same checkout. To
  change the plan, type your feedback and send it.

Uninstall a plugin to turn its feature off.

## Attach context from a plugin

Some plugins add a search button to the composer on web and desktop. In an empty draft, your pick
becomes a request of its own. In a draft that already has text or files, it becomes a chip you can
write around. Select the chip to see its text and sources.

T3 Code reads the context again when you send, so it can't wait in the queue or for an approval. If
its source changed, the message returns to the composer. Select **Attach again** to accept the
current version.

## Choose Peekaboo access

Open Peekaboo in the environment that runs your threads and select **Manage access**.
Check the Mac name before you turn on **Full access**. Agents can list apps and windows,
capture a window and click in it. Choose **Observe only** to prevent clicks. Thread permissions,
host policy and macOS privacy settings still apply.

The choice covers all threads in that environment for your macOS user. It survives restarts.
Restoring a complete backup on the same Mac under the same user can also restore that choice.
After restoring a backup, check **Manage access** before starting an agent. To end access for
all threads, select **Turn off Peekaboo access**.

When you select Peekaboo for Computer Use, T3 keeps that choice even if the Mac denies
access. It won’t switch to Codex Computer Use on its own.

When the agent observes a window, the thread preview shows the same image. A marker
shows where the agent asked to click. Peekaboo works in the background without moving
your mouse. The image updates when the agent looks again. Open the preview to see it
full size. Closing it hides the preview. **Stop** ends Peekaboo access for the current
request in that thread. Send a new message to start again.

## Open a plugin's screens

Some plugins have screens of their own, such as a search over everything on a machine. Open the plugin
in **Settings → Plugins** and select one. Most need no project or thread. If one belongs to a project,
choose the project at the top of the page, or under **Applies to** on your phone.

A plugin that is installed only on another machine works too: pick that environment first.

A screen can also change things, such as adding or deleting a note. The change applies to the
environment you picked, for everyone who uses it. T3 Code asks first when the plugin says a change
needs confirming. If the connection drops before an answer arrives, select **Try again**: the change
is never saved twice. A connection that may only read shows these buttons turned off.

## Change a plugin

Open a plugin from the list to see its options and what uses it. Settings search finds plugins, also
ones you haven't installed, and the options of installed ones.

- **Disable** turns a plugin off and keeps its options and its permission to use your accounts. If provider accounts depend on it, T3 Code
  names them first. Disabling Peekaboo also turns off the access you gave it, so turn that
  on again after you enable the plugin and restart.
- **Uninstall** deletes it, and rolling back can't restore it. Account settings and data the
  plugin saved are kept, but T3 Code forgets what you allowed an app plugin to do. You decide again
  if you reinstall it.
- **Needs attention** lists app plugins that did not start, or that started after this page loaded.
  Some need setup on the machine that runs T3 Code. Select **Website** to see what a plugin needs,
  then restart T3 Code. Select **Try again** or **Reload** if the plugin offers it.
- **Models** appears if the plugin's agents run on models you can choose. See
  [Choose a plugin's models](#choose-a-plugins-models).
- **Model use** appears if a plugin can call a model in the background. Turn that on or off, or set a
  daily limit. Both apply to every project on the environment. If a project is selected, select
  **Change for all projects** first. On mobile, find it below the plugin list in
  **Settings → Plugins**, under **Plugin model use**.
- **Always allowed tools** lists the plugin's tools that agents use without asking you. Select
  **Revoke** to be asked again.
- **Update** switches to the version the source offers. Check the version shown beside yours
  first, because a source can offer an older release. Updates never install by themselves, and a
  disabled plugin stays disabled.
- **Needs confirmation** means a provider plugin comes from another source than before, and could use
  accounts you already have. It doesn't run. Open it and check the address of its source first,
  because a source chooses its own name. **Allow accounts** lets it use those accounts and run with
  full access after a restart. You can also uninstall it. Nothing is deleted while it waits. T3 Code
  can't count sign-ins kept outside it, such as those of a provider's own command line tool.
- **Files changed** means the source replaced the files of the version you installed. Your copy is
  not affected. Find out why before you accept the new files.
- **Roll back**, in the menu beside **Check for updates**, undoes the last change, such as
  an install or an update. It applies to all provider plugins or all app plugins together, and
  appears once there is an earlier setup to return to.
  Rolling back can turn on a plugin you disabled. The confirmation lists each change, such as
  **Disabled** → **Enabled**. To turn the plugin off again, open it after the rollback, select
  **Disable**, then restart T3 Code.

Keys you enter in a plugin's options are stored on the environment and are never shown again. You can
also read a key from a [secret provider](./secrets.md).

If a page says that plugins are set outside T3 Code, an environment variable on that machine
replaces the saved list. Unset it and restart T3 Code to make changes here.

If you can see plugins but not change them, your connection doesn't have permission to manage them.
Without permission to manage providers, you see only the names of a plugin's saved servers and
whether accounts can choose them, not their addresses or keys.

## Choose a plugin's models

Some plugins hand work to agents in roles, such as a reviewer or a planner. Their page has a **Models**
section where you choose what each role runs on. Changes apply to new tasks on that environment, and
each environment has its own choices.

- A role runs either **one model per task** or **all models together**. With one model per task, T3 Code
  uses the first that works, unless the agent picks another, so put your favorite first.
- **Same model as the thread** follows whatever the thread uses.
- A role can have up to eight models. The menu beside a model moves or removes it.
- **Automatic** follows the providers and models you have now. It takes the thread's model first, then
  your starred models and each provider's default, with a different maker for each model in the role. If
  you have fewer makers than the plugin asks for, the role runs fewer models. The page shows the picks for
  a new thread on your default model.
- If a chosen model's provider is off, signed out or removed, T3 Code runs the same model on another of
  your providers. If none has it, a role with one model per task moves on to its next model, and a role
  that runs all models together uses the thread's model in its place. The page says what happens now.
- **Plugin default** marks a role you haven't changed. After you change a role, it no longer follows the
  plugin's defaults, though its automatic models stay automatic. Default models you can't use now are not
  kept, so reset the role to get them back.
- **Reasoning for all** sets one level for every model in every role. A model without that level gets the
  nearest one it has.
- **Never use** is a list that T3 Code enforces. It never picks a matching model for a role, even one you
  chose. Roles that use the thread's model still follow the thread. Each line matches part of a model's
  name, its ID or its provider's ID, so `preview` rules out every model with that word in its name.
- **Your rules** is advice in your own words, such as "keep reviews on two different makers". Agents read it
  when they suggest models, but T3 Code does not enforce it.

You can also ask for a model in your message. That choice wins over the role.

## Add another source

T3 Code comes with an official source. To add another, select **Add source** and paste its
address. You see what it lists before you confirm, and adding it doesn't install anything. T3 Code
does not review plugins from other sources.

To install one plugin without adding a source, paste its `provider.json` address instead. If the
address has another name, select **Install it as one plugin instead** when T3 Code says it does not
serve a list of plugins. Restart T3 Code to load it. The publisher can change that code at any time.

After you remove or turn off a source, the plugins you installed from it keep working but stop
getting updates. The list marks them **Gets no updates**. You can turn off the official source, but
not remove it.

## Use the command line

On a machine without a screen, run `t3 plugins` there:

```bash
t3 plugins list
t3 plugins get <plugin-id>
t3 plugins registry add <address>
```

`get` installs a plugin or updates it. Restart T3 Code after you change a plugin. Run
`t3 plugins --help` for the other commands.

Vaults that supply secrets have their own commands. See
[Install another vault](./secrets.md#install-another-vault).

## On your phone

Choose a plugin's models in the web or desktop app. Your choices also apply to threads you start on
your phone.
