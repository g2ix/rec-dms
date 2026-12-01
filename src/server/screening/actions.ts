"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { REVIEWS_PATH, type ActionOutcome } from "@/lib/action-result";
import { findField, validateSchema } from "@/lib/forms/schema";
import { parseGraph } from "@/lib/workflow/graph";
import { returnsToProponent } from "@/lib/workflow/review-stage";
import { RECEIPT_FIELDS, RECEIPT_FORM } from "@/lib/workflow/screening";
import { actionFailure } from "@/server/action-state";
import { authorize } from "@/server/authz";
import { auditRequestMeta } from "@/server/audit";
import { prisma } from "@/server/db";
import { AppError } from "@/server/errors";
import { requireUser } from "@/server/session";
import { signField } from "@/server/signatures/sign";
import { confirmSigningStepUp } from "@/server/stepup";
import { completeInputFromForm } from "@/server/workflow/complete-input";
import { completeTask } from "@/server/workflow/engine";
import { taskResult } from "@/server/workflow/result";

/**
 * The screening sign-off: signs "Received by" on F-26 (unless it is already signed) and submits
 * the Return / Complete decision, with one confirmation of who is signing.
 */
export async function signOffScreeningAction(formData: FormData): Promise<ActionOutcome> {
  try {
    const user = await requireUser();
    const taskId = z.string().uuid().parse(formData.get("taskId"));
    const protocolId = z.string().uuid().parse(formData.get("protocolId"));
    const instanceId = z.string().uuid().parse(formData.get("receiptInstanceId"));
    const fieldPath = z.string().min(1).max(240).parse(formData.get("receiptFieldPath"));
    await authorize(user, "task.complete", { type: "task", id: taskId });
    const outcome = String(formData.get("outcome") ?? "");
    if (!outcome) throw new AppError("INVALID", "Choose a decision.", 400);

    const copy = await prisma.formInstance.findUnique({ where: { id: instanceId }, include: { formDefinition: true } });
    const version = copy?.ownerType === "PROTOCOL_VERSION" ? await prisma.protocolVersion.findUnique({ where: { id: copy.ownerId } }) : null;
    if (!copy || copy.formDefinition.code !== RECEIPT_FORM || version?.protocolId !== protocolId) {
      throw new AppError("NOT_FOUND", "The Document Receipt Form was not found.", 404);
    }
    // A return sends the submission back: F-26 is not signed and no confirmation is asked for.
    const live = await prisma.signatureEvent.findFirst({ where: { formInstanceId: copy.id, fieldPath, voidedAt: null }, select: { id: true } });
    if (!live && !(await isReturn(taskId, outcome))) {
      const left = unansweredRows(copy.formDefinition.schema, copy.data);
      if (left > 0) throw new AppError("INCOMPLETE", `Answer the ${left} remaining F-26 item${left === 1 ? "" : "s"} before you sign.`, 400);
      const text = (name: string) => String(formData.get(name) ?? "").trim() || undefined;
      const password = text("password");
      const code = text("code");
      const totp = text("totp");
      if (totp || (user.passwordHash ? password : code)) {
        await confirmSigningStepUp({ userId: user.id, password, code, totp });
      }
      await signField({ formInstanceId: copy.id, fieldPath, userId: user.id, meta: await auditRequestMeta({ fieldPath }) });
    }

    await completeTask(taskId, user.id, completeInputFromForm(formData));
    revalidatePath(`/app/protocols/${protocolId}`);
    revalidatePath(`/app/protocols/${protocolId}/screening`);
    revalidatePath(`/app/protocols/${protocolId}/forms`);
    revalidatePath("/app/tasks");
    revalidatePath(REVIEWS_PATH);
    return { ok: true, result: await taskResult(taskId, protocolId, user.id) };
  } catch (error) {
    // The signature may already be on F-26 when the decision fails; show it.
    const id = String(formData.get("protocolId") ?? "");
    if (z.string().uuid().safeParse(id).success) revalidatePath(`/app/protocols/${id}/screening`);
    return actionFailure(error, "The screening could not be signed off.");
  }
}

async function isReturn(taskId: string, outcome: string): Promise<boolean> {
  const task = await prisma.task.findUnique({
    where: { id: taskId },
    select: { stepKey: true, instance: { select: { version: { select: { graph: true } } } } },
  });
  const parsed = parseGraph(task?.instance?.version.graph);
  return Boolean(parsed.ok && task?.stepKey && returnsToProponent(parsed.graph, task.stepKey, outcome));
}

function unansweredRows(schema: unknown, data: unknown): number {
  const check = validateSchema(schema);
  if (!check.ok) return 0;
  const rows = findField(check.schema, RECEIPT_FIELDS.documents)?.rows ?? [];
  const table = (data && typeof data === "object" ? (data as Record<string, unknown>)[RECEIPT_FIELDS.documents] : null) ?? {};
  return rows.filter((row) => {
    const cell = (table as Record<string, Record<string, { choice?: string } | undefined> | undefined>)[row.id]?.[RECEIPT_FIELDS.column];
    return cell?.choice !== "YES" && cell?.choice !== "NO" && cell?.choice !== "NA";
  }).length;
}
