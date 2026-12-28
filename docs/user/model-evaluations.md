# Model evaluations

Install **Blind model evaluations** under **Settings → Plugins** on the environment that runs your
agents. Restart that server and reload your clients. If you used the built-in evaluator, the plugin
uses your saved opt-in, judge choice, and project scores. Removing the plugin stops new scores
without deleting history. Disable evaluations before uninstalling if you want them to stay off on
reinstall.

## If scoring stopped after an update

Evaluations used to be built in and now need the plugin. If you had them on, your opt-in, judge
choice and scores are kept, but new tasks are not scored until the plugin is installed and enabled.
`t3 doctor` and `t3 update` tell you when it is missing, disabled or cannot run.

- **Not installed:** install it in **Settings → Plugins**, or run
  `t3 plugins get t3/model-evaluations` on the machine that runs your agents. Then restart T3 Code.
- **Disabled:** enable it in **Settings → Plugins**, then restart T3 Code. `t3 plugins get` installs
  or updates the plugin but does not enable one you disabled.
- **Installed but cannot run:** `t3 plugins list` shows the reason.

Your saved opt-in applies as soon as T3 Code restarts, so calls to your judge model can start right
away. To prevent them, turn on **Pause plugin model use** in **Settings → Plugins** before you
restart.

T3 Code does not go back through every task that finished while the plugin was off. Some earlier
tasks can still be scored after the restart, such as one that was waiting for delegated work.

## Pause or set up evaluations

**Pause plugin model use** stops new judge calls, including queued evaluations. Your saved
scores and judge choice remain available. Turn the pause off to evaluate future tasks.

Open **Settings → Plugins → Model evaluations** and enable **Blind model evaluations** for the
environment where your agents run. It starts off because evaluating a task uses an additional
model call. Use **Judge model** to select the provider and model that scores tasks, independently
of the model doing the work. **Use default** returns it to the environment's text generation model.
Only providers that can judge without tools or access to the project are available.
The evaluator uses the same background generation system as thread titles, with its own optional
model choice. Claude, Codex, Cursor, OpenCode, Pi, and model APIs added under **Settings → Providers**
can serve as judges when available. A supported judge can evaluate work from any harness. The
harness that produced the work does not need to support judging. Choose an available judge before
enabling the setting. Codex judges require file-backed login or API authentication.
OpenCode judges require a local provider connection. Externally configured OpenCode servers
cannot supply an isolated judge, and models that require tools may reject evaluation calls.
The selected judge is used for new evaluations. If it is unavailable, the evaluation fails visibly
instead of switching to another model. Claude judges require a CLI that supports `--safe-mode`,
which keeps account authentication while disabling custom instructions and extensions.

After a task ends, T3 Code gives the judge the request, relevant conversation context, and available
outcome evidence with model and provider labels removed. The same process covers subagent threads
run through T3's orchestration. A task that delegated work is evaluated once that delegated work
finishes, so its result counts. A turn started by an automated wake, such as a finished background
command, is recorded as skipped rather than scored, because it was not a request you wrote. Model
names mentioned inside free-form text may be harder to remove completely, and tool output keeps its
structure and any token, cost, or timing figures a tool reports. Those can hint at which harness ran
the task, so blind evaluation reduces identity cues without guaranteeing anonymity.

The judge scores task completion, correctness, instruction following, and verification from 0 to 4.
When the evidence cannot establish a score, that dimension stays unscored. A claim that tests passed
is not the same as a recorded test result. Failed evaluation calls and insufficient evidence remain
visible in recent evaluations with a short cause, such as a timeout or an unavailable judge, instead
of becoming poor performance scores for the evaluated model. If a refresh after delegated work
finishes fails, the earlier result and its judge stay in place with a note about the failure.

## Inspect and use guidance

Choose a project under **Learned guidance** to see its recent evaluations and accumulated strengths,
limitations, and prompting advice. Results stay within that project and environment. T3 keeps
separate groups for different task categories, top-level versus subagent tasks, judges, scoring
rubrics, and model options that can change the answer, such as reasoning effort or agent mode. A
change of judge or rubric starts a new group, so two scoring scales are never mixed. Options that only
change speed, cost, or context size, such as fast mode, share one group.

Guidance reflects up to 200 observations from the past 90 days. The displayed sample counts show
how much evidence supports each score. Small samples remain provisional, and all guidance is an
aid to judgment rather than a guarantee about future tasks. Observed prompt lengths describe past
requests; they do not measure a model's maximum context window or establish an ideal prompt length.

Agents using T3's orchestration can retrieve this guidance when choosing models and framing
delegated tasks. Groups backed by more scored tasks come first. Your explicit model choice still
wins. Turning evaluations off stops new evaluation calls and use of the guidance while leaving saved
history available to inspect while the plugin is running. If you turn evaluations off while the
plugin is not running, the scores stay on screen only until you reload or restart the app. They are
still saved. To see them again, install or enable the plugin, then restart T3 Code.

**Clear project history** removes that project's scores and learned guidance; later tasks can collect
new observations.
