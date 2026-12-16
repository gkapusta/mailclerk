import { EventEmitter } from "events";
import {
  getScheduledMessageStats,
  getDueScheduledMessages,
  transferScheduled,
  type OutboxItem,
} from "../db";
import { outboxService } from "./outbox-service";
import { createLogger } from "./logger";
const log = createLogger("scheduled-send");
class ScheduledSendService extends EventEmitter {
  constructor() {
    super();
    for (const event of ["sent", "failed", "cancelled"])
      outboxService.on(event, (data: unknown, item: OutboxItem) => {
        if (item?.delivery?.scheduledId) {
          this.emit(event, data);
          this.emit("statsChanged", this.getStats());
        }
      });
  }
  private timer?: ReturnType<typeof setInterval>;
  getStats(accountId?: string) {
    return getScheduledMessageStats(accountId);
  }
  start() {
    if (this.timer) return;
    this.timer = setInterval(() => this.processDueMessages(), 15000);
    this.processDueMessages();
  }
  stop() {
    clearInterval(this.timer);
    this.timer = undefined;
  }
  processDueMessages() {
    try {
      const due = getDueScheduledMessages(10);
      if (!due.length) return;
      for (const item of due) {
        try {
          transferScheduled(item);
        } catch (err) {
          log.error({ err, id: item.id }, "Could not queue scheduled mail");
        }
      }
      this.emit("statsChanged", this.getStats());
      outboxService.emit("statsChanged", outboxService.getStats());
      void outboxService.processQueue();
    } catch (error) {
      log.error({ err: error }, "Scheduled transfer failed");
    }
  }
}
export const scheduledSendService = new ScheduledSendService();
