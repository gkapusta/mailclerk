import { useEffect } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { z } from "zod";
import { FollowUpReminderSchema, type FollowUpReminder } from "../../shared/types";

const RemindersResponseSchema = z.object({
  success: z.boolean(),
  data: z.array(FollowUpReminderSchema).optional(),
  error: z.string().optional(),
});

const QUERY_KEY = ["follow-up-reminders"];

export function reminderKey(accountId: string, threadId: string): string {
  return `${accountId}:${threadId}`;
}

/** Refetch reminders when the main process reports a change. Mount once, at the app root. */
export function useRemindersSubscription(): void {
  const queryClient = useQueryClient();
  useEffect(
    () =>
      window.api.reminders.onChanged(() => {
        queryClient.invalidateQueries({ queryKey: QUERY_KEY });
      }),
    [queryClient],
  );
}

/** "Remind me if no reply" reminders, keyed by reminderKey(). */
export function useReminders(): Map<string, FollowUpReminder> {
  const { data } = useQuery({
    queryKey: QUERY_KEY,
    queryFn: async () => {
      const response = RemindersResponseSchema.parse(await window.api.reminders.list());
      if (!response.success) throw new Error(response.error ?? "Failed to load reminders");
      return new Map((response.data ?? []).map((r) => [reminderKey(r.accountId, r.threadId), r]));
    },
    staleTime: Infinity,
  });
  return data ?? EMPTY;
}

const EMPTY = new Map<string, FollowUpReminder>();
