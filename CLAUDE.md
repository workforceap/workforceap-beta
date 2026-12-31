# Claude

Read [AGENTS.md](AGENTS.md) and [docs/SOFTWARE_FACTORY.md](docs/SOFTWARE_FACTORY.md).

`brain/` is plain-note memory. Read the matching note before acting, and append a lesson after a correction.

Before a PR is done, follow [.claude/skills/verify/SKILL.md](.claude/skills/verify/SKILL.md): failing evidence, passing evidence, and a `control-app` recording.

Restate before a wide change: before touching more than 8 files, or any of the five high-risk flows (signup and sponsorship seats, at-risk cron, weekly recap emails, employer jobs and applicants, member AI tools), restate the intent with the `how` skill and link the flow file under [.claude/skills/verify/references/features/](.claude/skills/verify/references/features/README.md). Parallel work follows [docs/AGENT-LANES.md](docs/AGENT-LANES.md).
