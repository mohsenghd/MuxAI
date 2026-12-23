// Studio domain module. Register this domain's controllers, providers and port implementations
// here; no shared file needs editing. The module is global: other domains inject this domain's
// ports by token (`@Inject(TOKEN)`) and never import its services or tables.
import { Global, Module } from '@nestjs/common';

@Global()
@Module({
  imports: [],
  controllers: [],
  providers: [

  ],
  exports: [],
})
export class StudioDomainModule {}
