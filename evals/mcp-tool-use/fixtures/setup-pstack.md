---
name: setup-pstack
description: Suggest and save the models that pstack's roles use in this T3 environment. Use for $pstack:setup-pstack, configure pstack models, pstack budget, changing pstack's model choices, or copying older pstack project notes.
---

# Setup pstack

By default T3 picks every role's model from the providers the user has now, so setup is optional. Tell the user they can also edit roles by hand in **Settings → Plugins → pstack**. When they ask for one specific change, make only that change: skip to step 3. When they ask only for their older project notes, do only step 5.

### 1. Read the current state

Call `orchestrator_capabilities` with `allModels: true` and `refresh: true` on every run. Providers and models come and go, so never use a list from memory, an earlier turn, or a file. If the T3 tools are missing, say `pstack needs the t3-code tools, which this session does not expose.` and stop. Read:

- `modelRoles`: each `t3/pstack/` role with its kind, its seats, and `chosenByUser`. An `unavailable` seat gives the reason. `auto` marks a seat whose model T3 picks again for each task.
- `modelRolePreferences["t3/pstack"]`: the user's own preferences. Every proposal follows them.
- `providers`: the models and options you may propose. Use only the IDs and option values listed there. A model hidden in Settings is not listed, so say "hidden or not offered" when the user names one that is missing.
- `modelGuidance`: how models did on this project's own tasks. Use an entry only when its task category and options match the role, and give its sample count. Being the evaluator says nothing about doing the work. The list is capped, so a missing entry does not mean there is no evidence. Before you choose between models, call `orchestrator_capabilities` with `search` set to the exact ID of each shortlisted model that has no matching entry. If it still has none, say so.

### 2. Propose changes

Keep seats the user chose unless one is unavailable. Look for:

- an unavailable seat that needs a replacement
- a default the user wants to pin, or one that does not fit their preferences
- a budget the user asked for: `small` means `medium` effort, `medium` means `high`, `large` means `xhigh`, and `unlimited` means `max`. Use the nearest lower value a model offers.

Match the model to the job:

- Code and judgment roles, `how-explainer`, and `why-synthesizer` need a maker's strongest models.
- `how-explorer`, `why-investigators`, `reflect-tooling`, and `swarm-workers` do bounded work, so a faster or cheaper model fits.
- A panel is worth its cost when its seats come from different makers. Two to four seats are enough.
- `arena-cross-judge-pool` needs a maker that `arena-runners` does not lead with.
- Leave a role on its default when you have no concrete reason to change it. A pinned model stays until someone changes it, while a default follows the providers.
- End a pool with `inherit`, so it always has a model that runs.

When you don't know a model, read the maker's documentation. Do not guess its strengths or price. Choose a speed or priority option only when the user asks for it.

Show the proposal as a table with the role, the current seats, the new seats, and one short reason. If nothing needs to change, say so and stop.

### 3. Confirm and save

Ask the user to accept, edit, or reject the changes. Save only what they accept, with one `t3_model_roles_update` call:

```json
{
  "roles": {
    "t3/pstack/how-explorer": [
      {
        "providerInstanceId": "<id>",
        "model": "<model>",
        "options": [{ "id": "<option>", "value": "<value>" }]
      },
      { "inherit": true }
    ],
    "t3/pstack/arena-cross-judge-pool": [{ "auto": true, "effort": "high" }, { "inherit": true }],
    "t3/pstack/bug-fix": null
  }
}
```

The list replaces all seats of that role, in order. Write a seat marked `auto` back as `{ "auto": true }`, not as the model it shows, or it stops following the user's providers. `null` returns the role to its default. Roles you leave out stay as they are.

T3 enforces the "never use" list on the settings page. When the user wants to rule out a provider or model, send them there instead of working around it in the seats. For any other lasting preference, such as "cheap models for exploration", offer to save it. `preferences: {"t3/pstack": "<text>"}` replaces the whole text, so include the preferences that are already there.

Say what was saved, and that it applies to the next subagent in this environment.

### 4. Offer verification skills

If the project has no `verify-*` skill or other way to drive the real app, offer once to create one through [create-verification-skill](../create-verification-skill/SKILL.md). If it has no formal verification skill, offer once to create one through [create-formal-verification-skill](../create-formal-verification-skill/SKILL.md). On yes, read and follow that file. On no, continue.

### 5. Offer to copy older project notes

T3 Code used to include pstack and kept project notes in `<pstack>/../../../pstack/orch`. This plugin reads only `<pstack>/../orch`. Replace `<pstack>` with the absolute pack path. If the older folder exists and `<pstack>/../.orch-incoming` does not, offer once to copy the notes. On yes, or when the user asks for it, run:

```sh
node "<pstack>/skills/setup-pstack/scripts/migrate-notes.mjs"
```

It copies the notes once, replaces nothing, and leaves the originals in place. When a project already has notes in the new folder, its older ones go into `previous-notes` inside that project's folder. If the command stops early, run it again and it continues. Report every line that starts with `Kept` or `Skipped`. Never move, merge, or delete notes yourself to clear one without asking.
