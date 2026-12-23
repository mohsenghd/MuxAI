// Two operations in a chosen order: the first one stops at one of its own statements.
import { Client } from 'pg';
import { expect } from 'vitest';

const GATE = 415_200_015;

export class Gate {
  /** Of the advisory lock a stopped statement waits for. */
  static readonly KEY = GATE;

  private constructor(private readonly db: Client) {}

  static async open(connectionString: string): Promise<Gate> {
    const db = new Client({ connectionString });
    await db.connect();
    return new Gate(db);
  }

  close(): Promise<void> {
    return this.db.end();
  }

  /** Stops the first request at its statement, starts the second one, and says whether it waited. */
  async overlap<A, B>(
    [table, event, when]: [table: string, event: string, when: string],
    first: () => Promise<A>,
    second: () => Promise<B>,
  ) {
    const blocked = async (what: string): Promise<number> => {
      const { rows } = await this.db.query<{ n: number }>(
        `SELECT COUNT(*)::int AS n FROM pg_locks l JOIN pg_stat_activity a USING (pid)
          WHERE NOT l.granted AND a.datname = current_database() AND ${what}`,
      );
      return rows[0]!.n;
    };
    const until = async (check: () => Promise<boolean>) => {
      for (let i = 0; !(await check()); i += 1) {
        expect(i, 'the moment is reached').toBeLessThan(400);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    };
    await this.db.query('SELECT pg_advisory_lock($1)', [GATE]);
    await this.db.query(`CREATE FUNCTION vega_moment() RETURNS trigger LANGUAGE plpgsql
      AS $$ BEGIN PERFORM pg_advisory_xact_lock(${GATE}); RETURN NEW; END $$`);
    await this.db.query(`CREATE TRIGGER vega_moment BEFORE ${event} ON ${table}
      FOR EACH ROW WHEN (${when}) EXECUTE FUNCTION vega_moment()`);
    let done = false;
    const one = first();
    let two: Promise<B>;
    let waited: boolean;
    try {
      const atGate = `l.locktype = 'advisory' AND l.objid = ${GATE}`;
      await until(async () => (await blocked(atGate)) > 0);
      two = second().finally(() => (done = true));
      await until(async () => done || (await blocked(`NOT (${atGate})`)) > 0);
      waited = !done;
    } finally {
      await this.db.query('SELECT pg_advisory_unlock($1)', [GATE]);
    }
    const answers = [await one, await two] as const;
    await this.db.query('DROP FUNCTION vega_moment() CASCADE');
    return { waited, answers };
  }
}
