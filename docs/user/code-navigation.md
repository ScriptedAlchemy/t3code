# Code navigation

Open **Code index** in the thread details on desktop or web, or choose **More actions → Code index**
in a mobile thread. Search for a symbol or choose **File path** and enter a path relative to
the checkout. Select a result to explore its callers and callees. **Open source** takes you to
the declaration. On mobile, tap a related symbol to keep following calls and use Back to return.

Opening the index or refreshing its status reads existing coverage. A search can index files on
demand. The file count and the **Partial** badge describe different things. Even when every file
is indexed, some calls may be unresolved.

Open a file from a thread's file browser and expand **Code relationships** below the preview to
see how it connects to the rest of the project. Results come from the thread's own checkout, its
worktree when it has one.

[Set up code search](plugins.md#set-up-code-search) on the server that holds the project to
see symbols and let agents query code. **Prior work** is available without a code search plugin.

- **Symbols** lists the file's declarations. Select one to see its callers, callees, references,
  impact (files that depend on it), and **Tests**: test files that reach it within a few calls.
- **Prior work** lists threads whose turn checkpoints included this file. Choose one to open it.
  A checkpoint records every change in that thread's workspace, including changes by people or
  other threads sharing it, so a row means the file was present at a checkpoint, not that the
  thread wrote the change.

Relationships are found by reading source, not by compiling it. They can miss calls made through
values or dynamic dispatch and can mistake one same-named symbol for another. Each row is marked
**compiler indexed**, **static candidate**, or **heuristic**, and an empty list does not prove
that nothing calls the code or that it is untested.

Check the badge next to **Code relationships** or **Code index** in the thread's details.
**Partial** means some files or references are missing. **Stale** means the checkout has changed.
If the commit changed, the badge shows the indexed commit, for example **Stale @abc1234**.
The next code query refreshes a stale index or builds one if the badge says **Not indexed**.

**Not installed** means the server has no code search plugin selected or the selected plugin
is missing. Check **Settings → Plugins** on that server. If the source or publisher changed,
select the plugin for code search again and restart.

On mobile, the file screen has a compact **Code relationships** section with symbols, callers,
and impact.

Agents can use the same reads through T3 Code's MCP tools, including the file's prior work.

## Explore calls around a symbol

Choose **Open in explorer** next to a symbol under **Symbols**, or search a project from the
command palette and pick **Explore** under **Code explorer**. The explorer puts the symbol in the
middle, its callers on the left and its callees on the right. Switch to **2 hops** to see callers
of callers and callees of callees; the explorer draws at most 60 symbols and says when it left
some out. Solid, dashed, and dotted lines mark compiler-indexed, static-candidate, and heuristic
calls, and the list below the graph shows the same symbols as text. Choose a symbol to center on
it, or its open button to jump to it in the file preview; a caller opens at its call site.

**Call path** answers whether the symbol reaches another one, or is reached by it, through calls
anywhere in the project. It searches up to 6 calls deep, so "no call path" means none was found
within that bound, not that none exists.

The explorer is available in the web and desktop apps.

## Review a pull request's impact

In a pull request's **Code** tab, expand **Potentially affected**, then expand a changed file to
see the callers and likely tests of the declarations its changes touch, up to 20 per file. This
needs a thread with the pull request's head branch checked out, such as one started with
**Work on PR**; without one, the panel says there is nothing to analyze. If that checkout is
behind the pull request's latest push, the panel says so.
