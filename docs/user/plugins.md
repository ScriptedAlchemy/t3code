# Plugins

Plugins add providers, connections, and features to T3 Code. In **Settings → Plugins**, select
the environment that runs your agents. Each environment has its own plugins and sources.

On your phone, you can install, update, disable, and uninstall plugins. You can also change
their options, open their screens, and restart T3 Code. Use web or desktop to manage sources,
roll back changes, choose models, or approve account access.

A plugin runs with full access to the machine that hosts the environment. Install plugins only
from publishers you trust.

## Install a plugin

1. Find the plugin under **Available**. This list comes from the sources enabled on that
   environment. If the plugin is missing, check **Sources** or [add a source](#add-another-source).
2. Select **Install**. Check the publisher, source, and environment before you confirm.
   If a provider plugin shows **Needs confirmation**, [review its account access](#review-account-access).
3. Restarting stops active agents. Wait for them to finish, then select **Restart**.
   The desktop app reopens with your drafts and windows. If you started T3 Code in a terminal,
   follow the reminder to restart it on that machine. Select **Reload** if the plugin asks.
4. Open the plugin and set any options it needs, such as a server and its key. Choosing a
   message editor, composer footer, or code search plugin requires a restart.

If the plugin connects provider accounts, select **Connect an account** on its page. T3 Code opens
that account in **Settings → Providers**, at the setting to change.

## Review account access

**Needs confirmation** means a provider plugin comes from a new source. T3 Code blocks the
plugin from running or using your existing accounts until you approve it.

On web or desktop, open the plugin. Check the publisher and source address against the previous
copy. A source can choose its own name. Review the accounts listed there. The list excludes
sign-ins stored outside T3 Code, such as those of a provider's command line tool.

If you trust the new source, select **Allow accounts** and restart the environment. Otherwise,
leave the plugin inactive or uninstall it.

## Set up code search

For [code navigation](code-navigation.md) and agent code queries, open **Settings → Plugins**
on the environment that holds the project. Install and enable a plugin that supports code search.
On its page, turn on **Code search in drafts and threads** under **Project intelligence**.
Restart the server.

Your choice applies to all projects on that server. Repeat the setup on each linked server
where you need code search. To stop using the plugin for code search, turn off the switch
and restart.

## Use a plugin's skills

If a plugin supplies skills, type `$` in the [composer](composer.md#commands-and-skills) and
choose a skill by its full name. The part before the colon identifies the skill pack.
For example, if a pack named `example` provides `review`, send
`$example:review Check the latest changes`. At the start of a message, `example:review`
and `/example:review` also work.

T3 Code tells the selected agent where to read the skill. You can switch providers without
installing the pack again. Include the skill in each new task. If the skill is missing, check
that the plugin is enabled on the thread's environment and restart that environment.

## Restore pstack after an update

Open **Settings → Plugins** in each environment where you want pstack skills. Install
**pstack** if it is missing. If you turned off the built-in version, T3 Code carries
that choice over to an existing plugin installation, including its rollback selection.
Enable the plugin to turn it back on, then restart that environment.

To bring over older model choices and project notes, follow
[the plugin's guide](https://github.com/ScriptedAlchemy/t3-plugins/tree/main/plugins/pstack#move-from-the-built-in-pstack).

## Attach context from a plugin

Some plugins add a search button to the composer on web and desktop. In an empty draft, your pick
becomes a request of its own. In a draft that already has text or files, it becomes a chip you can
write around. Select the chip to see its text and sources.

T3 Code reads the context again when you send, so it can't wait in the queue or for an approval. If
its source changed, the message returns to the composer. Select **Attach again** to accept the
current version.

## Choose Computer Use access

Some plugins let agents see and click the windows of Mac apps. Open such a plugin in the
environment that runs your threads and select **Manage access**.
Check the Mac name before you turn on **Full access**. Agents can list apps and windows,
capture a window and click in it. Choose **Observe only** to prevent clicks. Thread permissions,
host policy and macOS privacy settings still apply.

The choice covers all threads in that environment for your macOS user. It survives restarts.
Restoring a complete backup on the same Mac under the same user can also restore that choice.
After restoring a backup, check **Manage access** before starting an agent. To end access for
all threads, select **Turn off Computer Use access**. The choice belongs to the Mac, so it
covers every plugin of this kind that you install there.

When you select one of these plugins for Computer Use, T3 keeps that choice even if the Mac denies
access. It won’t switch to Codex Computer Use on its own.

When the agent observes a window, the thread preview shows the same image. A marker
shows where the agent asked to click. The plugin works in the background without moving
your mouse. The image updates when the agent looks again. Open the preview to see it
full size. Closing it hides the preview. **Stop** ends the plugin's access for the current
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

Open a plugin to see its options and what uses it. Settings search finds installed and
available plugins, plus the options of installed plugins.

An app plugin keeps its permissions when you update or roll back with the same source and
publisher. Switching either one clears those permissions, even if the files are identical or
you roll back to the original publisher. Review the new copy before you grant access again.
For example, you may need to allow external history search or model evaluations again.
For [code search](#set-up-code-search), turn the switch back on and restart. T3 Code tells you
when a change turned it off.

- **Disable** turns a plugin off and keeps its options and its permission to use your accounts. If provider accounts depend on it, T3 Code
  names them first. Disabling a plugin with Computer Use access also turns that access off, so
  turn it on again after you enable the plugin and restart.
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
- If a provider plugin shows **Needs confirmation**, [review its account access](#review-account-access).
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
