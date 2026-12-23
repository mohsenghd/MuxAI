// Two edits that the database cannot both finish: one of them is answered 409, never 500.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ArgumentsHost } from '@nestjs/common';
import { AppError } from '@muxai/contracts';
import { AppExceptionFilter } from '../../../src/common/http/app-exception.filter.ts';
import { asDatabaseConflict } from '../../../src/common/database-conflict.ts';
import { AccountsService } from '../../../src/domains/supply/inventory/accounts.service.ts';
import {
  InventoryWork,
  rowFailure,
  type Tx,
} from '../../../src/domains/supply/inventory/support.ts';
import { activeAccount, approved, newSupplier, startInventory, type Inventory } from './harness.ts';

const raw = (tx: Tx, id: string) =>
  tx.$executeRaw`UPDATE suppliers SET updated_at = now() WHERE id = ${id}`;
const orm = (tx: Tx, id: string) =>
  tx.supplier.update({ where: { id }, data: { updatedAt: new Date() } });

describe('a deadlock', () => {
  let i: Inventory;
  beforeAll(async () => {
    i = await startInventory();
  });
  afterAll(async () => {
    await i.t.app.close();
  });

  /** Both take one row each and then want the other one. */
  async function collide(
    run: (change: (tx: Tx) => Promise<void>) => Promise<void>,
    write: (tx: Tx, id: string) => Promise<unknown>,
  ): Promise<unknown> {
    const ids = [(await newSupplier(i)).id, (await newSupplier(i)).id] as const;
    let ready = 0;
    let go = () => {};
    const both = new Promise<void>((resolve) => (go = resolve));
    const one = (mine: string, others: string) =>
      run(async (tx) => {
        await write(tx, mine);
        if ((ready += 1) === 2) go();
        await both;
        await write(tx, others);
      });
    const results = await Promise.allSettled([one(ids[0], ids[1]), one(ids[1], ids[0])]);
    const failed = results.filter((result) => result.status === 'rejected');
    expect(failed).toHaveLength(1);
    return failed[0]!.reason;
  }

  it.each([
    ['a raw statement', raw],
    ['a query of the ORM', orm],
  ])('in %s is a conflict that can be repeated', async (_, write) => {
    const work = i.t.app.get(InventoryWork);
    const edit = await collide((change) => work.run(null, ({ tx }) => change(tx)), write);
    expect(edit).toBeInstanceOf(AppError);
    expect(edit).toMatchObject({ status: 409, code: 'CONCURRENT_CHANGE' });
    // One row of an import or a bulk action.
    expect(rowFailure(edit)).toEqual({ code: 'CONCURRENT_CHANGE' });

    // The transactions of the other areas end in the general filter.
    const plain = await collide((change) => i.t.db.$transaction(change), write);
    expect(plain).not.toBeInstanceOf(AppError);
    const sent: unknown[] = [];
    const reply = {
      raw: {},
      status: (code: number) => {
        sent.push(code);
        return { send: (body: unknown) => sent.push(body) };
      },
    };
    const http = { getResponse: () => reply, getRequest: () => ({ url: '/api/admin/x' }) };
    new AppExceptionFilter().catch(plain, {
      switchToHttp: () => http,
    } as unknown as ArgumentsHost);
    expect(sent).toMatchObject([409, { error: { code: 'CONCURRENT_CHANGE' } }]);
  });

  it.each([
    [2, 'is written after all'],
    [99, 'is an error in the log, and the answer still says what is stored'],
  ])('a last entry that conflicts %i times %s', async (times) => {
    const agreement = await approved(i);
    const account = await activeAccount(i, agreement.id);
    const { connection } = i.t.app.get(AccountsService) as unknown as { connection: object };
    Object.assign(connection, {
      fetchQuota: () =>
        Promise.resolve({
          supported: true,
          value: { source: 'supplier', reportedAt: i.at(0), windows: [] },
        }),
    });
    const [header, row] = [
      'supplierAccountReference,displayName,agreementId,providerId,supplyType',
      [`row-${times}`, 'Row', agreement.id, 'provider', 'SUBSCRIPTION_CAPACITY'].join(),
    ];
    const entries = (action: string) =>
      i.t.db.auditLogEntry.count({ where: { action, actorId: i.actor.userId } });
    const actions = ['supply.accounts.imported', 'supply.account.quota_refreshed'] as const;
    const before = [await entries(actions[0]), await entries(actions[1])];
    const failing = async (action: string, call: () => Promise<void>) => {
      await i.t.db.$executeRawUnsafe('CREATE SEQUENCE orion_tries');
      try {
        await i.t.db.$executeRawUnsafe(`CREATE FUNCTION orion_conflict() RETURNS trigger
          LANGUAGE plpgsql AS $$ BEGIN
            IF nextval('orion_tries') <= ${times} THEN
              RAISE EXCEPTION 'deadlock detected' USING ERRCODE = '40P01';
            END IF;
            RETURN NEW; END $$`);
        await i.t.db.$executeRawUnsafe(`CREATE TRIGGER orion_conflict BEFORE INSERT ON audit_log
          FOR EACH ROW WHEN (NEW.action = '${action}') EXECUTE FUNCTION orion_conflict()`);
        await call();
      } finally {
        await i.t.db.$executeRawUnsafe('DROP FUNCTION IF EXISTS orion_conflict() CASCADE');
        await i.t.db.$executeRawUnsafe('DROP SEQUENCE orion_tries');
      }
    };
    await failing(actions[0], async () => {
      const file = { csv: `${header}\n${row}\n`, dryRun: false };
      expect(await i.ok('POST', '/accounts/import', file)).toMatchObject({ created: 1, failed: 0 });
    });
    await failing(actions[1], async () => {
      expect(await i.ok('POST', `/accounts/${account.id}/refresh-quota`)).toMatchObject({
        supported: true,
        account: { lastQuotaSyncAt: times === 2 ? expect.any(String) : null },
      });
    });
    const written = times === 2 ? 1 : 0;
    expect([await entries(actions[0]), await entries(actions[1])]).toEqual(
      before.map((count) => count + written),
    );
    expect(await i.t.db.supplyAccount.count({ where: { agreementId: agreement.id } })).toBe(2);
    expect(i.t.logs().includes('was not recorded')).toBe(times === 99);
  });

  it('is not what every database error is', async () => {
    const missing = await i.t.db.supplier
      .update({ where: { id: 'none' }, data: { name: 'x' } })
      .catch((error: unknown) => error);
    const broken = await i.t.db.$queryRaw`SELECT 1 / 0`.catch((error: unknown) => error);
    expect([missing, broken, new Error('x')].map(asDatabaseConflict)).toEqual([null, null, null]);
  });
});
