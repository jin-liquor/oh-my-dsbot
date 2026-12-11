# oh-my-team for DeepSeek Harness

Open **Team** from the sidebar to view the native task board and role sessions. Ask the agent to call `team_plan` to create workstreams. The agent can then run `team_delegate` for each ready role task, `team_verify` with explicit acceptance commands, and `team_merge` after user approval. `team_question` and `team_permission` use the native DSH question and approval services. Use `team_memory` to read, add, or remove bounded team and role notes.

The native Agent Teams board remains authoritative for tasks and goals. Team notes are stored separately in `.oh-my-team/dsh-memory.json`; the `.oh-my-team` project directory must already exist. Verification commands use argv and the current DSH sandbox policy. The `spawn` subagent provider must be registered in the running profile. `team_cleanup` stops child sessions and releases their incomplete tasks. DSH reclaims clean native worktrees when the session is archived.

This bundle supplies its own Team panel; it does not use the native Agent Teams frontend. The panel reads the selected Team session’s task and subagent projections and offers links to open role sessions when the host slot provides session navigation.
