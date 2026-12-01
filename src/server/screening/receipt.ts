import "server-only";
import { findField, validateSchema } from "@/lib/forms/schema";
import { RECEIPT_FIELDS, RECEIPT_FORM, SUGGESTED_REASON, isScreeningTask, receiptSubmissionType } from "@/lib/workflow/screening";
import { manilaDay } from "@/lib/workflow/calendar";
import type { SignatureSlotView, SigningPrompt } from "@/lib/signatures/view";
import { prisma } from "@/server/db";
import { isCommitteeStaff } from "@/server/authz/staff";
import { versionBoundValues } from "@/server/intake/bound";
import { loadSignaturePanel } from "@/server/signatures/views";
import { protocolFlow } from "@/server/workflow/read";

export type ReceiptRow = { id: string; code: string; label: string; choice: "YES" | "NO" | "NA" | null; suggested: boolean };

export type ReceiptView = {
  instanceId: string;
  revision: number;
  submissionTypes: { value: string; label: string }[];
  submissionType: string | null;
  submissionOther: string;
  /** What the running workflow says was submitted; saved when F-26 has no answer yet. */
  detectedType: string | null;
  rows: ReceiptRow[];
  remarks: string;
  receivedDate: string | null;
  /** The day the submission reached REC Staff; saved when F-26 has no date yet. */
  receivedOn: string;
  signatures: SignatureSlotView[];
  signing: SigningPrompt;
};

export type ScreeningDetails = {
  code: string | null;
  title: string;
  versionLabel: string;
  researchers: string[];
  contactNumbers: string[];
  emails: string[];
  institution: string;
  workflowName: string;
};

type Flow = NonNullable<Awaited<ReturnType<typeof protocolFlow>>>;
export type ScreeningTask = Flow["mine"][number];

/** The open screening task this person can act on, or null. Staff only. */
export async function openScreeningTask(userId: string, protocolId: string): Promise<{ flow: Flow; task: ScreeningTask } | null> {
  if (!(await isCommitteeStaff(userId))) return null;
  const flow = await protocolFlow(protocolId, userId);
  const task = flow?.mine.find((item) => isScreeningTask(item));
  return flow && task ? { flow, task } : null;
}

/**
 * Everything the Screening tab shows: the study details as F-26 prints them, and the F-26 copy
 * of the version being screened with its answers, suggestions and the "Received by" signature.
 */
export async function loadScreening(
  user: { id: string; passwordHash: string | null; totpEnabledAt: Date | null; totpSecret: string | null },
  protocolId: string,
  flow: Flow,
  taskId: string,
): Promise<{ details: ScreeningDetails; receipt: ReceiptView | null }> {
  const versionId = flow.instance.protocolVersionId;
  const [version, bound, task, copy] = await Promise.all([
    prisma.protocolVersion.findUniqueOrThrow({ where: { id: versionId }, select: { label: true } }),
    versionBoundValues(prisma, versionId),
    prisma.task.findUniqueOrThrow({ where: { id: taskId }, select: { createdAt: true } }),
    prisma.formInstance.findFirst({
      where: { ownerType: "PROTOCOL_VERSION", ownerId: versionId, filledByMemberId: null, formDefinition: { code: RECEIPT_FORM } },
      include: { formDefinition: { select: { schema: true } } },
    }),
  ]);
  const list = (key: string) => (Array.isArray(bound[key]) ? (bound[key] as unknown[]).map(String).filter(Boolean) : []);
  const details: ScreeningDetails = {
    code: typeof bound["protocol.code"] === "string" ? (bound["protocol.code"] as string) : null,
    title: String(bound["protocol.title"] ?? ""),
    versionLabel: version.label,
    researchers: list("protocol.researchers"),
    contactNumbers: list("protocol.contactNumbers"),
    emails: list("protocol.emails"),
    institution: String(bound["protocol.institution"] ?? ""),
    workflowName: flow.instance.version.definition.name,
  };
  if (!copy) return { details, receipt: null };
  const check = validateSchema(copy.formDefinition.schema);
  if (!check.ok) return { details, receipt: null };
  const schema = check.schema;
  const data = (copy.data ?? {}) as Record<string, unknown>;
  const typeField = findField(schema, RECEIPT_FIELDS.submissionType);
  const table = findField(schema, RECEIPT_FIELDS.documents);
  const answers = (data[RECEIPT_FIELDS.documents] ?? {}) as Record<string, Record<string, { choice?: string; reason?: string } | undefined>>;
  const rows: ReceiptRow[] = (table?.rows ?? []).map((row) => {
    const cell = answers[row.id]?.[RECEIPT_FIELDS.column];
    const choice = cell?.choice === "YES" || cell?.choice === "NO" || cell?.choice === "NA" ? cell.choice : null;
    return { id: row.id, code: row.code, label: row.label, choice, suggested: choice != null && cell?.reason === SUGGESTED_REASON };
  });
  const grants = await prisma.userRole.findMany({ where: { userId: user.id, revokedAt: null }, select: { role: { select: { key: true } } } });
  const panel = await loadSignaturePanel({
    userId: user.id,
    hasPassword: Boolean(user.passwordHash),
    hasAuthenticator: Boolean(user.totpEnabledAt && user.totpSecret),
    protocolId,
    instanceId: copy.id,
    schema,
    roles: grants.map((grant) => grant.role.key),
  });
  const text = (key: string) => (typeof data[key] === "string" ? (data[key] as string) : "");
  return {
    details,
    receipt: {
      instanceId: copy.id,
      revision: copy.revision,
      submissionTypes: (typeField?.options ?? []).map((option) => ({ value: option.value, label: option.label })),
      submissionType: text(RECEIPT_FIELDS.submissionType) || null,
      submissionOther: text(RECEIPT_FIELDS.submissionOther),
      detectedType: receiptSubmissionType(flow.instance.version.definition.submissionType),
      rows,
      remarks: text(RECEIPT_FIELDS.remarks),
      receivedDate: text(RECEIPT_FIELDS.receivedDate) || null,
      receivedOn: manilaDay(task.createdAt),
      signatures: panel.byField[RECEIPT_FIELDS.receivedBy] ?? [],
      signing: {
        instanceId: copy.id,
        hasPassword: panel.hasPassword,
        hasAuthenticator: panel.hasAuthenticator,
        fresh: panel.fresh,
        email: panel.email,
      },
    },
  };
}
