// In-process domain events: notifications only, delivered after the publisher returns.
// A failing handler is logged and never affects the publisher or the other handlers.
import { Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import type { DomainEvent, DomainEventType, EventBus } from '@muxai/contracts';
import { describeError } from '../logging/redact.ts';

type Handler = (event: DomainEvent) => void | Promise<void>;

@Injectable()
export class InProcessEventBus implements EventBus, OnModuleDestroy {
  private readonly logger = new Logger('EventBus');
  private readonly handlers = new Map<DomainEventType, Handler[]>();
  private readonly running = new Set<Promise<void>>();

  publish(event: DomainEvent): void {
    for (const handler of this.handlers.get(event.type) ?? []) {
      const run: Promise<void> = Promise.resolve()
        .then(() => handler(event))
        .catch((error: unknown) => {
          this.logger.error(`handler for ${event.type} failed: ${describeError(error)}`);
        })
        .finally(() => this.running.delete(run));
      this.running.add(run);
    }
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

  async onModuleDestroy(): Promise<void> {
    await this.drain();
  }
}
