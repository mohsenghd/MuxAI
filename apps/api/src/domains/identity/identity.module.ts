// Identity domain module. Register this domain's controllers, providers and port implementations
// here; no shared file needs editing. Other domains are reached only through ports from
// @muxai/contracts (export the port providers from this module).
import { Module } from '@nestjs/common';

@Module({
  imports: [],
  controllers: [],
  providers: [],
  exports: [],
})
export class IdentityDomainModule {}
