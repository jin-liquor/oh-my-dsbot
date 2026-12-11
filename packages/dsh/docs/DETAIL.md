# oh-my-team for DeepSeek Harness

## What it adds

Four model-facing tools. Everything else is a native DSH service.

| Tool | Purpose |
|---|---|
| `team_plan` | Validate a plan, create one native Agent Teams task per workstream, and arm the session goal. Without arguments it reads the projection back. |
| `team_status` | Read the board: mapped statuses, readiness, owners, blockers, and write-scope warnings. |
| `team_goal` | Read the current session goal or create one when none is active. |
| `team_worktree` | Create an isolated Git worktree through the native worktree service. |

## Where it appears

Two Client registrations make one sidebar destination:

| Slot | What it adds |
|---|---|
| `sidebar.panellist` | The **Team** row in the left sidebar, below Plugins / Market / Automation / Free search. |
| `main` | The page itself, keyed by `oh-my-team` and dispatched when that row is selected. |

The row is an icon-only entry, matching the other sidebar destinations. The page
is rebuilt from the Host projection on every render, so a Client reload restores
the same view instead of losing local state.

## What it deliberately does not do

- **No `team_task_*` tools.** The host already registers `team_task_create`,
  `team_task_list`, `team_task_get`, and `team_task_update`. Registering them
  again would shadow the host rows.
- **No `.oh-my-team/state.json`.** The session log is the only source of truth.
  The board is derived from native task events, so the bundle writes no state
  file and keeps no cache that a reload could lose.
- **No custom session events.** An unknown stored event is accepted only when
  its envelope carries `ignorable: true`, which `Session.append()` cannot set; a
  custom type would make the session refuse to reopen.
- **No self-built worktree or goal bookkeeping.** `ctx.worktrees` records each
  creation in the session log and reclaims a clean checkout on archive;
  `ctx.goals` owns continuation and round accounting.

## Status mapping

DSH task statuses map onto the project vocabulary:

| DSH | shown as |
|---|---|
| `pending` and ready | `planned` |
| `pending` and not ready | `blocked` |
| `in_progress` | `running` |
| `completed` | `done` |
| `deleted` | `blocked` |

`review` is never produced by DSH. It belongs to the retained acceptance step,
which runs commands and then marks the task; until that exists in this bundle,
a finished task is `done`.

## Configuration

| Field | Default | Meaning |
|---|---|---|
| `promptSection` | `true` | Inject the compact board table into the system prompt. |
| `defaultGoal` | `""` | Text used when no goal is set. |

```yaml
- id: oh-my-team
  config:
    promptSection: true
    defaultGoal: Ship the adapter
```

The bundle exports **no `Config` schema**. Cordis validates a plugin's `Config`
through the Standard Schema interface (`Config['~standard'].validate`), so a
plain object literal throws at activation. The two fields above are read and
coerced in `apply` instead, and an unknown or malformed value falls back to the
default rather than failing the row.

## Limitations

- A new native task is unowned, so `team_plan` writes `role: title` as the task
  subject. The role is recovered from that prefix until a teammate claims the
  task, after which the live owner name wins.
- The prompt section renders the whole current board. Very large boards are cut
  per field, not per row.
- Dependencies are expressed by earlier workstream role inside one `team_plan`
  call, not by task id.
