Raw SQL of the supply domain (CHECK constraints, append-only triggers, partial indexes).
One file per owner, applied in name order by `packages/database/scripts/test-db.mjs` and copied
into migrations by `cut-migration.mjs`. Every statement must be idempotent.

- `10-inventory.sql` ORION
- `20-capacity.sql` VEGA
- `30-routing.sql` NOVA
- `40-economics.sql` TERRA
