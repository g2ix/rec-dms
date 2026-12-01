import { describe, expect, it } from "vitest";
import { isScreeningTask, receiptSubmissionType } from "@/lib/workflow/screening";

describe("screening", () => {
  it("detects the F-26 type of submission from the workflow", () => {
    expect(receiptSubmissionType("INITIAL")).toBe("INITIAL");
    expect(receiptSubmissionType("RESUBMISSION")).toBe("RESUBMISSION");
    expect(receiptSubmissionType("FINAL_REPORT")).toBe("COMPLETION");
    expect(receiptSubmissionType("SOMETHING_ELSE")).toBeNull();
    expect(receiptSubmissionType(null)).toBeNull();
  });

  it("treats a shared REC Staff step with a return and an accept as screening", () => {
    const hints = { ACCEPT: { returns: false }, RETURN_INCOMPLETE: { returns: true } };
    expect(isScreeningTask({ shared: true, side: null, redesignate: false, outcomeHints: hints })).toBe(true);
    expect(isScreeningTask({ shared: false, side: null, redesignate: false, outcomeHints: hints })).toBe(false);
    expect(isScreeningTask({ shared: true, side: null, redesignate: false, outcomeHints: { DONE: { returns: false } } })).toBe(false);
  });
});
