import { QueryClient } from '@tanstack/react-query';

/**
 * The console reads everything again after a change. An invalidation alone joins a first read that is
 * still in flight (it has no data to cancel for), and that read's answer may be from before the change.
 * So every read in flight is cancelled first, here, for every screen.
 */
export class ConsoleQueryClient extends QueryClient {
  override async invalidateQueries(...args: Parameters<QueryClient['invalidateQueries']>): Promise<void> {
    await this.cancelQueries(args[0]);
    return super.invalidateQueries(...args);
  }
}
