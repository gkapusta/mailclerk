import { ipcMain, app, dialog, shell } from "electron";
import { basename, join, extname, isAbsolute } from "path";
import { writeFile, mkdir, access } from "fs/promises";
import { getEmailSyncService } from "./sync.ipc";
import { getEmail } from "../db";
import { z } from "zod";
import type { IpcResponse, AttachmentMeta } from "../../shared/types";

interface LocalFileAttachment {
  filename: string;
  content: string;
  mimeType: string;
  size: number;
}

const DroppedPathsSchema = z.array(z.string().refine(isAbsolute, "expected an absolute path"));

/**
 * Capture selected bytes once so subsequent edits and sends survive a move
 * or rename. A dropped folder is skipped.
 */
async function describeLocalFiles(paths: string[]): Promise<LocalFileAttachment[]> {
  const { stat, readFile } = await import("fs/promises");
  const { lookup } = await import("mime-types");

  const files = await Promise.all(
    paths.map(async (filePath) => {
      const stats = await stat(filePath);
      if (!stats.isFile()) return null;
      const filename = basename(filePath) || "file";
      return {
        filename,
        content: (await readFile(filePath)).toString("base64"),
        mimeType: lookup(filename) || "application/octet-stream",
        size: stats.size,
      };
    }),
  );
  return files.filter((f): f is LocalFileAttachment => f !== null);
}

/**
 * Convert Gmail's base64url data to a standard base64 string
 */
function base64urlToBase64(data: string): string {
  let result = data.replace(/-/g, "+").replace(/_/g, "/");
  // Restore padding — base64url often omits trailing '='
  const pad = result.length % 4;
  if (pad === 2) result += "==";
  else if (pad === 3) result += "=";
  return result;
}

/**
 * If `filePath` already exists, append (1), (2), … before the extension
 * until we find a name that doesn't collide.
 */
async function uniquePath(filePath: string): Promise<string> {
  let candidate = filePath;
  let i = 1;
  const ext = extname(filePath);
  const base = filePath.slice(0, filePath.length - ext.length);
  while (true) {
    try {
      await access(candidate);
      candidate = `${base} (${i++})${ext}`;
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return candidate;
      throw err;
    }
  }
}

export function registerAttachmentsIpc(): void {
  // Download an attachment to the app's data directory and reveal in Finder.
  // Saves under ~/Library/Application Support/MailClerk/downloads/ (macOS)
  // to avoid TCC prompts for ~/Downloads, iCloud, or network volumes.
  ipcMain.handle(
    "attachments:download",
    async (
      _,
      {
        emailId,
        attachmentId,
        filename,
        accountId,
      }: {
        emailId: string;
        attachmentId: string;
        filename: string;
        accountId: string;
      },
    ): Promise<IpcResponse<{ filePath: string }>> => {
      try {
        const downloadsDir = join(app.getPath("userData"), "downloads");
        await mkdir(downloadsDir, { recursive: true });

        const safeFilename = basename(filename);
        const filePath = await uniquePath(join(downloadsDir, safeFilename));

        const syncService = getEmailSyncService();
        const client = syncService.getClientForAccount(accountId);
        if (!client) {
          return { success: false, error: `No client for account ${accountId}` };
        }

        const data = await client.getAttachment(emailId, attachmentId);
        const buffer = Buffer.from(base64urlToBase64(data), "base64");

        await writeFile(filePath, buffer);
        shell.showItemInFolder(filePath);

        return { success: true, data: { filePath } };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : "Failed to download attachment",
        };
      }
    },
  );

  // Get attachment data for preview (returns base64)
  ipcMain.handle(
    "attachments:preview",
    async (
      _,
      {
        emailId,
        attachmentId,
        accountId,
      }: {
        emailId: string;
        attachmentId: string;
        accountId: string;
      },
    ): Promise<IpcResponse<{ data: string }>> => {
      try {
        const syncService = getEmailSyncService();
        const client = syncService.getClientForAccount(accountId);
        if (!client) {
          return { success: false, error: `No client for account ${accountId}` };
        }

        const data = await client.getAttachment(emailId, attachmentId);
        // Convert from base64url to standard base64
        const base64Data = base64urlToBase64(data);

        return { success: true, data: { data: base64Data } };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : "Failed to get attachment preview",
        };
      }
    },
  );

  // Open file picker dialog for attaching files
  ipcMain.handle(
    "attachments:pick-files",
    async (): Promise<IpcResponse<LocalFileAttachment[]>> => {
      try {
        const result = await dialog.showOpenDialog({
          properties: ["openFile", "multiSelections"],
          title: "Attach Files",
        });

        if (result.canceled || result.filePaths.length === 0) {
          return { success: true, data: [] };
        }

        return { success: true, data: await describeLocalFiles(result.filePaths) };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : "Failed to pick files",
        };
      }
    },
  );

  // Files dropped on a compose form, as paths the preload resolved
  ipcMain.handle(
    "attachments:describe-files",
    async (_, paths: unknown): Promise<IpcResponse<LocalFileAttachment[]>> => {
      const parsed = DroppedPathsSchema.safeParse(paths);
      if (!parsed.success) return { success: false, error: "Invalid file paths" };
      try {
        return { success: true, data: await describeLocalFiles(parsed.data) };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : "Failed to read dropped files",
        };
      }
    },
  );

  // Get attachment data for forwarding (returns base64 content for each attachment)
  ipcMain.handle(
    "attachments:get-for-forward",
    async (
      _,
      { emailId, accountId }: { emailId: string; accountId: string },
    ): Promise<IpcResponse<Array<{ filename: string; mimeType: string; content: string }>>> => {
      try {
        const email = getEmail(emailId);
        if (!email?.attachments?.length) {
          return { success: true, data: [] };
        }

        const syncService = getEmailSyncService();
        const client = syncService.getClientForAccount(accountId);
        if (!client) {
          return { success: false, error: `No client for account ${accountId}` };
        }

        const attachmentData = await Promise.all(
          email.attachments
            .filter((att: AttachmentMeta) => att.attachmentId)
            .map(async (att: AttachmentMeta) => {
              const data = await client.getAttachment(emailId, att.attachmentId!);
              return {
                filename: att.filename,
                mimeType: att.mimeType,
                content: base64urlToBase64(data),
              };
            }),
        );

        return { success: true, data: attachmentData };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : "Failed to get attachments for forward",
        };
      }
    },
  );
}
