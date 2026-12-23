import { Injectable } from '@nestjs/common';
import { AppError } from '@muxai/contracts';
import type {
  ApiPage,
  CreateSupplier,
  CreateSupplyPlan,
  Principal,
  SupplierDto,
  SupplierQuery,
  SupplyPlanDto,
  SupplyPlanQuery,
  UpdateSupplier,
  UpdateSupplyPlan,
} from '@muxai/contracts';
import type { Prisma } from '@muxai/database';
import { afterCursor, toPage } from '../../../common/http/keyset.ts';
import { defined, InventoryWork, iso, unknownReference } from './support.ts';

const SUPPLIER = { _count: { select: { agreements: true, accounts: true } } } as const;
const PLAN = {
  supplier: { select: { name: true } },
  _count: { select: { accounts: true } },
} as const;
const NEWEST = [{ createdAt: 'desc' as const }, { id: 'desc' as const }];

@Injectable()
export class SuppliersService {
  constructor(private readonly work: InventoryWork) {}

  async list(query: SupplierQuery): Promise<ApiPage<SupplierDto>> {
    const contains = { contains: query.search ?? '', mode: 'insensitive' as const };
    const rows = await this.work.db.supplier.findMany({
      where: {
        AND: [
          query.search ? { OR: [{ name: contains }, { internalReference: contains }] } : {},
          afterCursor('createdAt', query.cursor),
        ],
      },
      include: SUPPLIER,
      orderBy: NEWEST,
      take: query.limit + 1,
    });
    return toPage(rows, query.limit, (row) => row.createdAt, supplierDto);
  }

  async get(id: string): Promise<SupplierDto> {
    const row = await this.work.db.supplier.findUnique({ where: { id }, include: SUPPLIER });
    if (!row) throw AppError.notFound();
    return supplierDto(row);
  }

  async create(principal: Principal, input: CreateSupplier): Promise<SupplierDto> {
    return this.work.run(principal, async ({ tx, note }) => {
      const row = await tx.supplier.create({ data: defined(input), include: SUPPLIER });
      await note('supply.supplier.created', 'supplier', row.id, { name: row.name });
      return supplierDto(row);
    });
  }

  async update(principal: Principal, id: string, input: UpdateSupplier): Promise<SupplierDto> {
    await this.get(id);
    return this.work.run(principal, async ({ tx, note }) => {
      const row = await tx.supplier.update({
        where: { id },
        data: defined(input),
        include: SUPPLIER,
      });
      await note('supply.supplier.updated', 'supplier', id, { changes: input });
      return supplierDto(row);
    });
  }

  async listPlans(query: SupplyPlanQuery): Promise<ApiPage<SupplyPlanDto>> {
    const rows = await this.work.db.supplyPlan.findMany({
      where: {
        ...(query.supplierId ? { supplierId: query.supplierId } : {}),
        ...(query.includeArchived ? {} : { archivedAt: null }),
        ...afterCursor('createdAt', query.cursor),
      },
      include: PLAN,
      orderBy: NEWEST,
      take: query.limit + 1,
    });
    return toPage(rows, query.limit, (row) => row.createdAt, planDto);
  }

  async createPlan(principal: Principal, input: CreateSupplyPlan): Promise<SupplyPlanDto> {
    assertCycle(input.billingCycle, input.cycleDays ?? null);
    if (!(await this.work.db.supplier.findUnique({ where: { id: input.supplierId } })))
      throw unknownReference('supplierId');
    return this.work.run(principal, async ({ tx, note }) => {
      const row = await tx.supplyPlan.create({ data: defined(input), include: PLAN });
      await note('supply.plan.created', 'supply_plan', row.id, {
        supplierId: row.supplierId,
        name: row.name,
      });
      return planDto(row);
    });
  }

  async updatePlan(
    principal: Principal,
    id: string,
    { archived, ...input }: UpdateSupplyPlan,
  ): Promise<SupplyPlanDto> {
    const current = await this.work.db.supplyPlan.findUnique({ where: { id } });
    if (!current) throw AppError.notFound();
    assertCycle(
      input.billingCycle ?? current.billingCycle,
      input.cycleDays === undefined ? current.cycleDays : input.cycleDays,
    );
    return this.work.run(principal, async ({ tx, note }) => {
      const row = await tx.supplyPlan.update({
        where: { id },
        data: {
          ...defined(input),
          ...(archived === undefined
            ? {}
            : { archivedAt: archived ? (current.archivedAt ?? this.work.now()) : null }),
        },
        include: PLAN,
      });
      await note('supply.plan.updated', 'supply_plan', id, { changes: { ...input, archived } });
      return planDto(row);
    });
  }
}

function assertCycle(cycle: string, days: number | null): void {
  if ((cycle === 'CUSTOM') !== (days !== null))
    throw AppError.badRequest('INVALID_PERIOD', 'cycleDays is set exactly for a CUSTOM cycle.', {
      field: 'cycleDays',
    });
}

function supplierDto(row: Prisma.SupplierGetPayload<{ include: typeof SUPPLIER }>): SupplierDto {
  const { _count, createdAt, updatedAt, ...rest } = row;
  return {
    ...rest,
    agreementCount: _count.agreements,
    accountCount: _count.accounts,
    createdAt: createdAt.toISOString(),
    updatedAt: updatedAt.toISOString(),
  };
}

function planDto(row: Prisma.SupplyPlanGetPayload<{ include: typeof PLAN }>): SupplyPlanDto {
  return {
    id: row.id,
    supplierId: row.supplierId,
    supplierName: row.supplier.name,
    name: row.name,
    billingCycle: row.billingCycle,
    cycleDays: row.cycleDays,
    listPrice: row.listPrice?.toFixed() ?? null,
    currency: row.currency,
    supportedModels: row.supportedModels,
    modalities: row.modalities,
    notes: row.notes,
    accountCount: row._count.accounts,
    archivedAt: iso(row.archivedAt),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}
