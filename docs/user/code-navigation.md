# Code navigation

Code navigation comes from the [TraceDecay](https://github.com/ScriptedAlchemy/tracedecay) plugin.
Install its T3 Code feature release on the machine that runs the server, then restart the server.
Until it is installed and selected, code relationships, the code explorer, pull request impact, and
the agents' code query tool all say TraceDecay is unavailable. T3 Code has no code index of its own.

Open a file from a thread's file browser and expand **Code relationships** below the preview to
see how it connects to the rest of the project. Results come from the thread's own checkout, its
worktree when it has one. Code search in the command palette also reads the active thread's
checkout, so a new thread needs its first message before you can search its code.

- **Symbols** lists the file's declarations. Select one to see its callers, callees, references,
  impact (files that depend on it), and **Tests**: test files that reach it within a few calls.
- **Decisions** shows project knowledge whose entities name this file's path or one of its
  symbols. A symbol name is not unique, so a fact about another function with the same name in a
  different file shows up too; those rows say **matched by name**.

Relationships are found by reading source, not by compiling it. They can miss calls made through
values or dynamic dispatch and can mistake one same-named symbol for another. TraceDecay reads a
sample of a large repository, so an empty list does not prove that nothing calls the code or that
it is untested.

The badge next to **Code relationships**, and **Code index** in a thread's details, shows whether
TraceDecay's view matches the checkout: **Partial** (some files are outside the sample or failed to
parse), **Stale** (files changed since TraceDecay last read them; **Stale @abc1234** when the
checkout has moved past the commit it read), or **Not indexed**.

On mobile, the file screen has a compact **Code relationships** section with symbols, callers,
and impact.

Agents can use the same reads through T3 Code's `t3_project_code_query` tool.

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
