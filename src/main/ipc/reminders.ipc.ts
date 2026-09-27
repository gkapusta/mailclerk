import { ipcMain, BrowserWindow } from "electron";
import { reminderService } from "../services/reminder-service";
import { getEmailSyncService } from "./sync.ipc";
import type { FollowUpReminder, IpcResponse } from "../../shared/types";

export function registerRemindersIpc(): void {
  reminderService.start({
    getClient: (accountId) => getEmailSyncService().getClientForAccount(accountId),
    ingestMessages: (accountId, messageIds) =>
      getEmailSyncService().syncService.ingestMessages(accountId, messageIds),
    notifyChanged: () => {
      for (const win of BrowserWindow.getAllWindows()) {
        win.webContents.send("reminders:changed");
      }
    },
  });

  ipcMain.handle("reminders:list", async (): Promise<IpcResponse<FollowUpReminder[]>> => {
    return { success: true, data: reminderService.list() };
  });

  ipcMain.handle(
    "reminders:cancel",
    async (
      _,
      { accountId, threadId }: { accountId: string; threadId: string },
    ): Promise<IpcResponse<void>> => {
      reminderService.cancel(accountId, threadId);
      return { success: true, data: undefined };
    },
  );
}
