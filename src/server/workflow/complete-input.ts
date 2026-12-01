import "server-only";
import { z } from "zod";
import type { CompleteInput } from "@/server/workflow/engine";

/** The decision fields of a task form, as completeTask takes them. */
export function completeInputFromForm(formData: FormData): CompleteInput {
  const reviewers = formData.getAll("reviewerUserId").map(String).filter((id) => z.string().uuid().safeParse(id).success);
  const reviewerSlots: Record<string, string> = {};
  for (const [name, value] of formData.entries()) {
    if (!name.startsWith("reviewerSlot:")) continue;
    const id = String(value);
    if (z.string().uuid().safeParse(id).success) reviewerSlots[name.slice("reviewerSlot:".length)] = id;
  }
  const text = (name: string) => String(formData.get(name) ?? "").trim() || null;
  // The engine checks who may set the panel, and only when the outcome completes the step.
  const panelId = text("panelId");
  return {
    panelId: panelId ? z.string().uuid().parse(panelId) : null,
    outcome: text("outcome"),
    comment: text("comment"),
    reviewerUserIds: reviewers,
    reviewerSlots,
    newDueAt: text("newDueAt"),
    meetingDate: text("meetingDate"),
    noteToReviewers: text("noteToReviewers"),
    reviewDueDate: text("reviewDueDate"),
    feeOverrideReason: text("feeOverrideReason"),
  };
}
