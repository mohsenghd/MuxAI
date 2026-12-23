import { AGREEMENT_STATUSES } from '@muxai/contracts';
import type { AgreementGateRequest, AgreementView } from '@muxai/contracts';
import { describe, expect, it } from 'vitest';
import { AgreementGate } from '../../src/index.ts';
import { agreement, gateRequest, NOW } from './fixtures.ts';

const check = (a: Partial<AgreementView> = {}, r: Partial<AgreementGateRequest> = {}) => {
  const verdict = AgreementGate.check(agreement(a), gateRequest(r));
  return verdict.ok ? 'ok' : `${verdict.reason}/${verdict.clause}`;
};
const iso = (offsetMs: number) => new Date(NOW.getTime() + offsetMs).toISOString();

describe('AgreementGate', () => {
  it('passes an approved agreement in force that covers the request', () => {
    expect(check()).toBe('ok');
  });

  it.each(AGREEMENT_STATUSES.filter((status) => status !== 'APPROVED'))('refuses %s', (status) => {
    expect(check({ status })).toBe('agreement_inactive/status');
  });

  it.each([
    [{ documentRef: null }],
    [{ documentRef: '  ' }],
    [{ approvedBy: null }],
    [{ approvedBy: '' }],
    [{ approvedAt: null }],
    [{ approvedAt: 'not a date' }],
    [{ approvedAt: iso(1) }],
  ] satisfies [Partial<AgreementView>][])('refuses without an approval record: %o', (change) => {
    expect(check(change)).toBe('agreement_inactive/approval_record');
  });

  it('accepts an approval of this very moment', () => {
    expect(check({ approvedAt: iso(0) })).toBe('ok');
  });

  it.each([
    ['no start', { validFrom: null }, false],
    ['starts now', { validFrom: iso(0) }, true],
    ['starts in a millisecond', { validFrom: iso(1) }, false],
    ['ends in a millisecond', { validTo: iso(1) }, true],
    ['ends now', { validTo: iso(0) }, false],
    ['open-ended', { validTo: null }, true],
    ['unreadable start', { validFrom: 'soon' }, false],
    ['unreadable end', { validTo: 'later' }, false],
  ] as const)('dates: %s', (_name, change, allowed) => {
    expect(check(change)).toBe(allowed ? 'ok' : 'agreement_inactive/dates');
  });

  it('refuses an unreadable request time, even for an open-ended agreement', () => {
    expect(check({ validTo: null }, { at: new Date(NaN) })).not.toBe('ok');
  });

  it('checks the surface of the request and only that one', () => {
    expect(check({ apiDistributionAllowed: false })).toBe('agreement_scope/api_distribution');
    expect(check({ apiDistributionAllowed: false }, { surface: 'studio' })).toBe('ok');
    expect(check({ studioUseAllowed: false }, { surface: 'studio' })).toBe(
      'agreement_scope/studio_use',
    );
    expect(check({ studioUseAllowed: false })).toBe('ok');
  });

  describe('customer scope', () => {
    const restricted = {
      customerScope: 'RESTRICTED',
      permittedSegments: ['education'],
      permittedWorkspaceIds: ['ws_listed'],
    } as const;
    const refused = 'agreement_scope/customer_scope';
    const scoped = (r: Partial<AgreementGateRequest>) =>
      check(
        {
          ...restricted,
          permittedSegments: [...restricted.permittedSegments],
          permittedWorkspaceIds: [...restricted.permittedWorkspaceIds],
        },
        r,
      );

    it('takes the segment or an explicit listing', () => {
      expect(scoped({ workspaceSegment: 'education' })).toBe('ok');
      expect(scoped({ workspaceId: 'ws_listed' })).toBe('ok');
      expect(scoped({ workspaceSegment: 'finance' })).toBe(refused);
    });
    it('refuses an unclassified workspace', () => {
      expect(scoped({ workspaceSegment: null })).toBe(refused);
      expect(
        check({ customerScope: 'RESTRICTED', permittedSegments: [''] }, { workspaceSegment: '' }),
      ).toBe(refused);
    });
    it('refuses everyone when nothing is permitted', () => {
      expect(check({ customerScope: 'RESTRICTED' }, { workspaceSegment: 'education' })).toBe(
        refused,
      );
    });
    it('refuses an unknown scope value', () => {
      expect(check({ customerScope: 'SOME' as 'ANY' })).toBe(refused);
    });
  });

  it('needs every data tag', () => {
    const dataRequirements = ['eu', 'no_training'];
    const refused = 'data_requirements/data_requirements';
    expect(check({ dataRequirements })).toBe(refused);
    expect(check({ dataRequirements }, { workspaceDataTags: ['eu'] })).toBe(refused);
    expect(check({ dataRequirements }, { workspaceDataTags: ['no_training', 'x', 'eu'] })).toBe(
      'ok',
    );
  });

  it('capacity sharing NONE needs an account dedicated to exactly this workspace', () => {
    const none = { capacitySharing: 'NONE' } as const;
    const refused = 'agreement_scope/capacity_sharing';
    expect(check(none)).toBe(refused);
    expect(check(none, { accountDedicatedWorkspaceId: 'ws_2' })).toBe(refused);
    expect(check(none, { poolAuthorizedWorkspaceIds: ['ws_1'] })).toBe(refused);
    expect(check(none, { accountDedicatedWorkspaceId: 'ws_1' })).toBe('ok');
  });

  it('capacity sharing WITHIN_POOL needs an explicit pool list with this workspace', () => {
    const within = { capacitySharing: 'WITHIN_POOL' } as const;
    const refused = 'agreement_scope/capacity_sharing';
    expect(check(within)).toBe(refused);
    expect(check(within, { poolAuthorizedWorkspaceIds: [] })).toBe(refused);
    expect(check(within, { poolAuthorizedWorkspaceIds: ['ws_2'] })).toBe(refused);
    expect(check(within, { accountDedicatedWorkspaceId: 'ws_1' })).toBe(refused);
    expect(check(within, { poolAuthorizedWorkspaceIds: ['ws_2', 'ws_1'] })).toBe('ok');
  });

  it('refuses an unknown sharing mode', () => {
    expect(check({ capacitySharing: 'MAYBE' as 'NONE' })).toBe('agreement_scope/capacity_sharing');
  });

  it('changes neither argument', () => {
    const a = Object.freeze(agreement());
    const r = Object.freeze(gateRequest());
    expect(AgreementGate.check(a, r)).toEqual({ ok: true });
  });
});
