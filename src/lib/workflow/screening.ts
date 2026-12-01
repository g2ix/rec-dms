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
