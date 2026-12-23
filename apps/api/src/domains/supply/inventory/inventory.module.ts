// Supply inventory. Owner: ORION. Provides and exports: SUPPLY_DIRECTORY_PORT.
// Global, like every domain module: other areas and domains inject the port by token.
import { Global, Module } from '@nestjs/common';
import { SUPPLY_DIRECTORY_PORT } from '@muxai/contracts';
import { SupplyExpiryJob } from '../jobs/inventory/expiry.job.ts';
import { AccountsService } from './accounts.service.ts';
import { AgreementsService } from './agreements.service.ts';
import { BulkService } from './bulk.service.ts';
import { CredentialsService } from './credentials.service.ts';
import { SupplyDirectoryService } from './directory.service.ts';
import { ExpiryService } from './expiry.service.ts';
import { ImportService } from './import.service.ts';
import {
  SuppliersController,
  SupplyAccountsController,
  SupplyAgreementsController,
  SupplyPlansController,
  SupplyPoolsController,
  SupplyQuotaGroupsController,
  SupplyRenewalsController,
  SupplyWorkspaceProfilesController,
} from './inventory.controller.ts';
import { LifecycleService } from './lifecycle.service.ts';
import { PoolsService } from './pools.service.ts';
import { RenewalsService } from './renewals.service.ts';
import { SuppliersService } from './suppliers.service.ts';
import { InventoryWork } from './support.ts';
import { TermsService } from './terms.service.ts';

@Global()
@Module({
  controllers: [
    SuppliersController,
    SupplyPlansController,
    SupplyAgreementsController,
    SupplyAccountsController,
    SupplyPoolsController,
    SupplyQuotaGroupsController,
    SupplyRenewalsController,
    SupplyWorkspaceProfilesController,
  ],
  providers: [
    InventoryWork,
    SuppliersService,
    AgreementsService,
    LifecycleService,
    CredentialsService,
    AccountsService,
    TermsService,
    PoolsService,
    ExpiryService,
    RenewalsService,
    BulkService,
    ImportService,
    SupplyExpiryJob,
    SupplyDirectoryService,
    { provide: SUPPLY_DIRECTORY_PORT, useExisting: SupplyDirectoryService },
  ],
  exports: [SUPPLY_DIRECTORY_PORT],
})
export class SupplyInventoryModule {}
