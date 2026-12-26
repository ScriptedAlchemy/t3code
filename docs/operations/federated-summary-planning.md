# Select a conversation summary planner

## Use an installed feature

[Enable the paired release](federated-provider-pilot.md#install-a-paired-release) on the server that owns the projects. For TraceDecay, use the `tracedecay/workspace` feature. Confirm it is enabled with `t3 plugins feature status`. In **Settings → Plugins**, open the installed feature. Under **Project intelligence**, turn on **Summary planning and search**. Restart the server or desktop app. This choice does not start background generation.

An operator can set the following variable instead. It overrides the saved choice and locks the switch.

```sh
export T3CODE_CONVERSATION_SUMMARY_PLUGIN=tracedecay/workspace
```

This selection applies to every project on this server. It uses the installed Node services directly. It needs no separate planner build or TraceDecay MCP server. Each request is scoped to a project or thread. The planner receives statistics and positions. Messages, summaries and citations stay in T3.

Summaries use the version 1 `t3/conversation-summary-plan` service for grouping sources and condensing existing summaries, and `t3/conversation-summary-retrieval` for scoring matches, budgeting source expansion and selecting groups for handoff. T3 still verifies access and evidence, runs generation when enabled and stores the results. Leave the plugin's separate summary workflow off when T3 is scheduling summaries.

Check a known query, expand its cited sources and repeat after restarting the host. The selected service must be available and return a valid plan. A stopped or incompatible release cannot switch a request to the built-in planner. To roll back, remove any environment override, turn off the corresponding switch and restart. Disabling a plugin keeps its saved choices. Removing it or replacing it from a different source clears them. These choices leave historical records in place and require no [offline export](fork-adoption.md).
