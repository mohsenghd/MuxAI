import { Injectable } from '@nestjs/common';
import type { ReservationStatus } from '@muxai/database';
import { PrismaService } from '../../../common/prisma.service.ts';
import type { RequestCharge, RequestChargePort } from '../gateway-ports.ts';

const STATE: Record<ReservationStatus, RequestCharge['state']> = {
  HELD: 'OPEN',
  SETTLED: 'SETTLED',
  RELEASED: 'RELEASED',
  RECONCILE: 'UNDER_RECONCILIATION',
};

@Injectable()
export class RequestChargeService implements RequestChargePort {
  constructor(private readonly prisma: PrismaService) {}

  async find(workspaceId: string, requestId: string): Promise<RequestCharge | null> {
    const hold = await this.prisma.client.reservation.findFirst({
      where: { workspaceId, requestId },
      select: { status: true, charged: true },
    });
    if (!hold) return null;
    const state = STATE[hold.status];
    const known = state === 'SETTLED' || state === 'RELEASED';
    return { requestId, state, charged: known ? (hold.charged ?? 0n) : null };
  }
}
