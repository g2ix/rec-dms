/** The F-26 field ids the Screening tab reads and writes. */
export const RECEIPT_FORM = "F-26";
export const RECEIPT_FIELDS = {
  submissionType: "submission_type",
  submissionOther: "submission_other",
  documents: "documents",
  column: "present",
  remarks: "remarks",
  receivedBy: "received_by",
  receivedDate: "received_date",
} as const;

/**
 * The document each F-26 row is checked against, as a viewer key: an upload kind or a form code.
 * Rows 5 to 10 (ICF, assent form, instrument and its permission, CVs) are appendices of the
 * manuscript, so they open it. Row 12 (fee) opens the payment receipt when one was uploaded; row
 * 13 (amendments) has no document of its own.
 */
export const RECEIPT_ROW_DOCS: Record<string, string> = {
  p1: "upload:COVER_LETTER",
  p2: "form:F-27",
  p3: "form:F-28",
  p4: "upload:MANUSCRIPT",
  p5: "upload:MANUSCRIPT",
  p6: "upload:MANUSCRIPT",
  p7: "upload:MANUSCRIPT",
  p8: "upload:MANUSCRIPT",
  p9: "upload:MANUSCRIPT",
  p10: "upload:MANUSCRIPT",
  p11: "form:F-30",
  p12: "upload:FEE_RECEIPT",
  p14: "upload:SUPPORTING",
};

/** What the prefill writes as the reason on a row it suggested; staff confirming the row clears it. */
export const SUGGESTED_REASON = "Suggested from the submission";

/**
 * The F-26 "Type of submission" option for a workflow's submission type. The workflow running on
 * the protocol already says what was submitted, so staff only confirm it.
 */
export function receiptSubmissionType(workflowType: string | null | undefined): string | null {
  switch (workflowType) {
    case "INITIAL":
      return "INITIAL";
    case "RESUBMISSION":
      return "RESUBMISSION";
    case "CONTINUING":
      return "CONTINUING";
    case "AMENDMENT":
      return "AMENDMENT";
    case "TERMINATION":
      return "TERMINATION";
    case "FINAL_REPORT":
    case "COMPLETION":
      return "COMPLETION";
    default:
      return null;
  }
}

type ScreeningLike = {
  shared: boolean;
  side: unknown;
  redesignate: boolean;
  outcomeHints: Record<string, { returns?: boolean } | undefined>;
};

/** A REC Staff step that can either send the protocol back or move it on: the screening of a submission. */
export function isScreeningTask(task: ScreeningLike): boolean {
  if (!task.shared || task.side || task.redesignate) return false;
  const hints = Object.values(task.outcomeHints);
  return hints.some((hint) => hint?.returns) && hints.some((hint) => !hint?.returns);
}
