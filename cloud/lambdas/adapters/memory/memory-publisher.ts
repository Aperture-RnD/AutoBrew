// SPDX-License-Identifier: UNLICENSED
/** In-memory CommandPublisher for unit tests: records what would have gone to the broker. */
import type { CommandPublisher } from "../../core/ports.ts";

/** Records published commands; `failNext` simulates a broker/IoT outage. */
export class MemoryCommandPublisher implements CommandPublisher {
  readonly published: { topic: string; payload: string }[] = [];
  failNext = false;

  /** See {@link CommandPublisher.publish}. */
  publish(topic: string, payload: string): Promise<void> {
    if (this.failNext) {
      this.failNext = false;
      return Promise.reject(new Error("broker unavailable"));
    }
    this.published.push({ topic, payload });
    return Promise.resolve();
  }
}
