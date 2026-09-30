import { z } from "zod";
import { createMessage } from "./llm-service";
import { getFeatureModelConfig } from "../ipc/settings.ipc";
import { stripJsonFences } from "../../shared/strip-json-fences";
import {
  LABEL_COLORS,
  LabelColorSchema,
  LabelRoutingSchema,
  type LabelDefinition,
} from "../../shared/types";

// Keep in sync with what triageWithJev puts in Jev's state and how
// labelQuestion() frames each label: Jev answers only from these fields.
const SYSTEM_PROMPT = `You turn a user's plain-language idea for an email label into a label definition for Jev, a calibrated yes/no classifier.

For every email, Jev is asked: "Does \`message\` match \`label\`, from the point of view of the user at \`user_email\`?" with label = { name, matches_when }. Jev reads matches_when literally and can only see:
- message.from (display name and address), message.subject, message.body
- user_email (the user's own address, so "same domain as user_email" works)
- sent_by_user, user_only_cc (the user is only on Cc)
- sender_history: labels given to this sender's recent emails

Write matches_when so Jev can decide from those fields alone:
- One to three sentences starting with "Matches when" or a noun phrase of what it covers.
- Concrete, observable signals: sender kind or domain, topics, the kind of request, typical wording or senders (e.g. "from @stripe.com or other payment processors").
- Name close cases it must NOT match with "Not: ..." when the idea is easy to over-apply.
- No subjective terms ("important", "interesting") unless tied to something observable.
- Don't encode whether a reply is needed; the app decides that separately.
- Don't overlap the user's other labels; add a "Not:" when one is adjacent.

Also choose:
- name: short, 1-3 words, Title Case.
- routing: "important" (always keep in the Important inbox), "other" (move to the Other inbox unless another label or needs-reply keeps it in Important), or "none" (tag only). Pick what the user's wording implies; default "none".
- color: one of ${LABEL_COLORS.join(", ")}.

Respond with JSON only: {"name": string, "matches_when": string, "routing": string, "color": string, "note": string}. "note" is one sentence to the user on what you assumed or tightened; empty if nothing.`;

const DraftSchema = z.object({
  name: z.string().min(1),
  matches_when: z.string().min(1),
  routing: LabelRoutingSchema.catch("none"),
  color: LabelColorSchema.catch("blue"),
  note: z.string().catch(""),
});

export type LabelDraft = Omit<LabelDefinition, "id"> & { note: string };

/**
 * Draft (or rewrite) an auto label from a natural-language request, phrased
 * so Jev can apply it. `current` is the label being revised, if any.
 */
export async function draftLabel(args: {
  request: string;
  current?: Pick<LabelDefinition, "name" | "description" | "routing">;
  otherLabels: Pick<LabelDefinition, "name" | "description">[];
  userEmails: string[];
}): Promise<LabelDraft> {
  const { provider, model } = getFeatureModelConfig("analysis");
  const context = [
    `User's addresses: ${args.userEmails.join(", ") || "unknown"}`,
    `User's other labels:\n${
      args.otherLabels.map((l) => `- ${l.name}: ${l.description}`).join("\n") || "(none)"
    }`,
    args.current
      ? `Label being revised:\n- name: ${args.current.name}\n- matches_when: ${args.current.description}\n- routing: ${args.current.routing}`
      : null,
    `User's request:\n${args.request}`,
  ]
    .filter(Boolean)
    .join("\n\n");

  const response = await createMessage(
    {
      model,
      max_tokens: 600,
      system: [{ type: "text", text: SYSTEM_PROMPT }],
      messages: [{ role: "user", content: context }],
    },
    { caller: "label-drafter", provider },
  );

  const text = response.content.find((block) => block.type === "text");
  if (!text || text.type !== "text") throw new Error("No response from the model");
  const draft = DraftSchema.parse(JSON.parse(stripJsonFences(text.text)));
  return {
    name: draft.name.trim(),
    description: draft.matches_when.trim(),
    routing: draft.routing,
    color: draft.color,
    note: draft.note.trim(),
  };
}
