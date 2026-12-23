// The Nest logger for the entrypoints without HTTP (worker, seed, reconcile): the same redacting
// pino setup as the API. Synchronous, so lines are not lost when the process exits.
import { pino, type DestinationStream } from 'pino';
import { createLogger, PinoNestLogger } from '../../common/logging/logger.ts';

export function createProcessLogger(level: string, destination?: DestinationStream): PinoNestLogger {
  return new PinoNestLogger(createLogger(level, destination ?? pino.destination({ dest: 1, sync: true })));
}
