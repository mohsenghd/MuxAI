// A database that ends the n-th write of a request as the victim of a deadlock, and remembers which
// writes were committed all the same. Counting goes over every table, so nobody has to know what a
// request writes.
import { Client } from 'pg';

/** Who was active when, and the outcome of a login: nobody's change. */
export const NOBODYS = ['sessions', 'activity_slots', '_prisma_migrations'];

export class WriteFaults {
  private constructor(private readonly db: Client) {}

  static async open(connectionString: string, ignored = NOBODYS): Promise<WriteFaults> {
    const db = new Client({ connectionString });
    await db.connect();
    const faults = new WriteFaults(db);
    await faults.remove();
    // Sequences keep their value when the transaction is rolled back; the log does not.
    await db.query(`
      CREATE SEQUENCE vega_fault_writes;
      CREATE SEQUENCE vega_fault_table MINVALUE 0;
      CREATE TABLE vega_fault_plan (nth bigint, only_table text);
      INSERT INTO vega_fault_plan VALUES (NULL, NULL);
      CREATE TABLE vega_fault_log (name text);
      CREATE FUNCTION vega_fault() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE plan vega_fault_plan;
      BEGIN
        SELECT * INTO plan FROM vega_fault_plan;
        IF plan.nth IS NOT NULL AND (plan.only_table IS NULL OR plan.only_table = TG_TABLE_NAME) THEN
          IF nextval('vega_fault_writes') = plan.nth OR plan.nth < 0 THEN
            PERFORM setval('vega_fault_table', TG_RELID::bigint);
            RAISE EXCEPTION 'deadlock detected' USING ERRCODE = '40P01';
          END IF;
          INSERT INTO vega_fault_log VALUES (TG_TABLE_NAME);
        END IF;
        RETURN COALESCE(NEW, OLD);
      END $$;`);
    const { rows } = await db.query<{ name: string }>(
      `SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public'
          AND tablename NOT LIKE 'vega_fault%' AND NOT tablename = ANY($1)`,
      [ignored],
    );
    for (const { name } of rows)
      await db.query(`CREATE TRIGGER vega_fault BEFORE INSERT OR UPDATE OR DELETE ON "${name}"
        FOR EACH ROW EXECUTE FUNCTION vega_fault()`);
    return faults;
  }

  /** `nth` 0 only listens, -1 fails every write. */
  async during<T>(nth: number, work: () => Promise<T>, onlyTable: string | null = null) {
    await this.db.query('TRUNCATE vega_fault_log');
    await this.db.query(`SELECT setval('vega_fault_writes', 1, false)`);
    await this.db.query(`SELECT setval('vega_fault_table', 0)`);
    await this.db.query('UPDATE vega_fault_plan SET nth = $1, only_table = $2', [nth, onlyTable]);
    let result: T;
    try {
      result = await work();
    } finally {
      await this.db.query('UPDATE vega_fault_plan SET nth = NULL');
    }
    const { rows: hit } = await this.db.query<{ name: string | null }>(
      'SELECT relname AS name FROM vega_fault_table LEFT JOIN pg_class ON oid = last_value',
    );
    const { rows } = await this.db.query<{ name: string }>('SELECT name FROM vega_fault_log');
    return { result, failedAt: hit[0]!.name, committed: rows.map(({ name }) => name) };
  }

  async close(): Promise<void> {
    await this.remove();
    await this.db.end();
  }

  private remove() {
    return this.db.query(`
      DROP FUNCTION IF EXISTS vega_fault() CASCADE;
      DROP TABLE IF EXISTS vega_fault_log, vega_fault_plan;
      DROP SEQUENCE IF EXISTS vega_fault_writes, vega_fault_table;`);
  }
}
