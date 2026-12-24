'use client';

// Where an operator states a supplier cost: the most it can have been, and the explicit step to state
// more than that. The confirming flag is sent only from the button below.
import type { ReconciliationUsageDto } from '@muxai/contracts';
import { Button, formatUsd } from '@muxai/ui';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { useState, type ReactNode } from 'react';
import { ApiError } from '@/lib/api/client';
import { useErrorMessage } from '@/lib/errors';
import { useUiLocale } from '@/lib/locale';

type Bound = Pick<ReconciliationUsageDto, 'supplierCostBound' | 'overflowExposure'>;

/** The sentence beside the cost input; undefined where nothing bounds or exposes anything. */
export function useCostBoundHint() {
  const t = useTranslations('admin.costBound');
  const locale = useUiLocale();
  return ({ supplierCostBound, overflowExposure }: Bound): string | undefined => {
    const exposure = overflowExposure === null ? null : formatUsd(overflowExposure, locale, { precision: 'cost' });
    if (supplierCostBound !== null)
      return t('bound', { bound: formatUsd(supplierCostBound, locale, { precision: 'cost' }), exposure: exposure ?? '—' });
    return exposure === null ? undefined : t('openOnly', { exposure });
  };
}

function Refused({ sentence, amount, label, resend, close, testId }: { sentence: 'above' | 'heldElsewhere' | 'notArrived'; amount: string | null; label?: 'confirm' | 'stateFigure'; resend?: () => Promise<unknown>; close: () => void; testId: string }) {
  const t = useTranslations('admin.costBound');
  const common = useTranslations('common');
  const message = useErrorMessage();
  const locale = useUiLocale();
  const figure = amount === null ? '—' : formatUsd(amount, locale, { precision: 'cost' });
  const client = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const confirm = async () => {
    setBusy(true);
    setFailure(null);
    try {
      await resend!();
      await client.invalidateQueries();
      close();
    } catch (error) {
      setFailure(message(error));
      setBusy(false);
    }
  };
  return (
    <div className="grid gap-3" data-testid={testId}>
      <p role="alert" className="rounded-md bg-danger-soft px-3 py-2 text-danger">
        {t(sentence, { amount: figure })}
      </p>
      {failure && (
        <p role="alert" className="text-danger">
          {failure}
        </p>
      )}
      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="secondary" onClick={close}>
          {common('cancel')}
        </Button>
        {label && (
          <Button variant="danger" data-testid={label === 'confirm' ? 'confirm-above-bound' : 'state-engine-figure'} loading={busy} onClick={() => void confirm()}>
            {t(label, { amount: figure })}
          </Button>
        )}
      </div>
    </div>
  );
}

/** For `ActionDialog.recover`: the refusals of a stated cost that have something to say or to offer. */
export const aboveBound =
  (send: (body: unknown) => Promise<unknown>) =>
  (error: unknown, body: unknown, close: () => void): ReactNode | null => {
    if (!(error instanceof ApiError)) return null;
    const figureOf = (value: unknown) => (typeof value === 'string' ? value : null);
    if (error.code === 'SUPPLIER_COST_ABOVE_BOUND')
      return <Refused testId="above-bound" sentence="above" label="confirm" amount={figureOf(error.details?.supplierCostBound)} close={close} resend={() => send({ ...(body as object), confirmAboveBound: true })} />;
    if (error.code !== 'OVERFLOW_NOT_OPEN') return null;
    // The engine holds a figure: it is the only one that can be stated. Without one, wait.
    const held = figureOf(error.details?.supplierCost);
    if (held !== null)
      return <Refused testId="overflow-not-open" sentence="heldElsewhere" label="stateFigure" amount={held} close={close} resend={() => send({ ...(body as object), supplierCost: held })} />;
    return <Refused testId="overflow-not-open" sentence="notArrived" amount={null} close={close} />;
  };
