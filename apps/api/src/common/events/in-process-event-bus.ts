// In-process domain events: notifications only, delivered after the publisher returns.
// A failing handler is logged and never affects the publisher or the other handlers.
import { Injectable, Logger, type BeforeApplicationShutdown } from '@nestjs/common';
import type { DomainEvent, DomainEventType, EventBus } from '@muxai/contracts';
import { describeError } from '../logging/redact.ts';

type Handler = (event: DomainEvent) => void | Promise<void>;

@Injectable()
export class InProcessEventBus implements EventBus, BeforeApplicationShutdown {
  private readonly logger = new Logger('EventBus');
  private readonly handlers = new Map<DomainEventType, Handler[]>();
  private readonly running = new Set<Promise<void>>();

  publish(event: DomainEvent): void {
    void this.deliver(event);
  }

  /**
   * Resolves to true once every handler has succeeded, for a publisher that keeps the event until
   * then and repeats it. Handlers of such an event have to tolerate repeats. Never rejects.
   */
  async deliver(event: DomainEvent): Promise<boolean> {
    let succeeded = true;
    const runs = (this.handlers.get(event.type) ?? []).map((handler) => {
      const run: Promise<void> = Promise.resolve()
        .then(() => handler(event))
        .catch((error: unknown) => {
          succeeded = false;
          this.logger.error(`handler for ${event.type} failed: ${describeError(error)}`);
        })
        .finally(() => this.running.delete(run));
      this.running.add(run);
      return run;
    });
    await Promise.all(runs);
    return succeeded;
  }

  subscribe<T extends DomainEventType>(
    type: T,
    handler: (event: Extract<DomainEvent, { type: T }>) => void | Promise<void>,
  ): void {
    const list = this.handlers.get(type) ?? [];
    // Safe: publish() only passes events whose type is the map key.
    list.push(handler as Handler);
    this.handlers.set(type, list);
  }

  /** Wait for handlers already started (shutdown, tests). */
  async drain(): Promise<void> {
    while (this.running.size > 0) await Promise.all(this.running);
  }

  /** After the job workers have stopped: their last jobs publish events, too. */
  async beforeApplicationShutdown(): Promise<void> {
    await this.drain();
  }
}
