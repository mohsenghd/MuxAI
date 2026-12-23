// The load-test dataset must never be written outside a private test database.
import { describe, expect, it } from 'vitest';
import { assertPerfTarget } from '../../src/domains/ops/perf/perf-seed.ts';

const url = (database: string) => `postgresql://u:p@127.0.0.1:54320/${database}`;

describe('assertPerfTarget', () => {
  it('accepts a muxai_test_ database in demo mode', () => {
    expect(() => assertPerfTarget({ MUXAI_MODE: 'demo', DATABASE_URL: url('muxai_test_perf') })).not.toThrow();
  });
  it('refuses the development database and live mode', () => {
    expect(() => assertPerfTarget({ MUXAI_MODE: 'demo', DATABASE_URL: url('muxai_dev') })).toThrow(/muxai_test_/);
    expect(() => assertPerfTarget({ MUXAI_MODE: 'live', DATABASE_URL: url('muxai_test_perf') })).toThrow(/demo/);
  });
});
