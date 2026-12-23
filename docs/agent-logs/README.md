# Agent logs

One file per engineer: `ORION.md`, `NOVA.md`, `TERRA.md`, `LUNA.md`, `SOL.md`, `ATLAS.md`.

After every task the engineer appends its report (format in `CLAUDE.md`) plus anything a
fresh instance of itself would need to continue: decisions taken, open questions, commands
that work on this machine, traps found. Newest entry at the bottom. Keep entries short.

ASTRA does not edit these files; it reads them when restarting an engineer.
