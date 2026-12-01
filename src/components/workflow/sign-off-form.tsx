"use client";

import { useRef, useState } from "react";
import { flushSync } from "react-dom";
import { StepUpMethods, type StepUpCredentials } from "@/components/auth/step-up-methods";
import { ActionForm } from "@/components/ui/action-result";
import type { SigningPrompt } from "@/lib/signatures/view";
import { useReceiptRemaining } from "@/lib/workflow/receipt-store";
import { signOffScreeningAction } from "@/server/screening/actions";

export type SignOff = {
  instanceId: string;
  fieldPath: string;
  signed: boolean;
  remaining: number;
  prompt: SigningPrompt;
  canSign: boolean;
};

/**
 * The screening decision with the F-26 signature: one button signs "Received by" and submits the
 * decision. Until every F-26 item is answered the button waits and says how many are left. A
 * return needs neither the signature nor the confirmation of who is signing.
 */
export function SignOffForm({ signOff, returnOutcomes, children }: { signOff: SignOff; returnOutcomes: string[]; children: React.ReactNode }) {
  const remaining = useReceiptRemaining(signOff.remaining);
  const [outcome, setOutcome] = useState<string | null>(null);
  const returning = outcome != null && returnOutcomes.includes(outcome);
  const needsSignature = !signOff.signed && !returning;
  const blocked = needsSignature && (remaining > 0 || !signOff.canSign);
  return (
    <ActionForm
      action={signOffScreeningAction}
      className="rec-card rec-stack"
      submitLabel={returning ? "Return to the proponents" : needsSignature ? "Sign F-26 and submit decision" : "Submit decision"}
      busyLabel={needsSignature ? "Signing and submitting…" : "Submitting…"}
      submitDisabled={blocked}
    >
      <h3 className="subheading">Sign off</h3>
      <input type="hidden" name="receiptInstanceId" value={signOff.instanceId} />
      <input type="hidden" name="receiptFieldPath" value={signOff.fieldPath} />
      <div
        className="rec-stack"
        onChange={(event) => {
          const target = event.target as HTMLInputElement;
          if (target.name === "outcome" && target.checked) setOutcome(target.value);
        }}
      >
        {children}
      </div>
      {returning ? (
        <p className="body-sm rec-muted">A return does not need F-26 signed. The proponents are told and see your comments.</p>
      ) : !needsSignature ? (
        <p className="body-sm rec-muted">F-26 is signed. Submitting records your decision.</p>
      ) : !signOff.canSign ? (
        <p className="rec-alert" role="alert">
          Only a REC Staff member can sign F-26 as &ldquo;Received by&rdquo;. Ask one to sign off this screening.
        </p>
      ) : remaining > 0 ? (
        <p className="rec-screening__missing body-sm" role="status">
          Answer the {remaining} remaining F-26 item{remaining === 1 ? "" : "s"} above, then sign off here.
        </p>
      ) : (
        <div className="rec-stack">
          <p className="body-sm">
            You sign F-26 as &ldquo;Received by&rdquo;, dated today, and your decision is submitted with it.
          </p>
          <StepUpInputs prompt={signOff.prompt} />
        </div>
      )}
    </ActionForm>
  );
}

/** The confirmation of who is signing, sent with the form as hidden fields. A passkey submits at once. */
function StepUpInputs({ prompt }: { prompt: SigningPrompt }) {
  const anchor = useRef<HTMLSpanElement>(null);
  const [credentials, setCredentials] = useState<StepUpCredentials>({});
  if (prompt.fresh) return null;
  const hidden = Object.entries(credentials).filter(([, value]) => value !== undefined && value !== "" && value !== false);
  return (
    <div className="rec-stack">
      <span ref={anchor} hidden />
      <StepUpMethods
        prompt={prompt}
        idPrefix="signoff"
        onChange={(next) => setCredentials(next)}
        onPasskey={(next) => {
          flushSync(() => setCredentials(next));
          anchor.current?.closest("form")?.requestSubmit();
        }}
      />
      {hidden.map(([name, value]) => (
        <input key={name} type="hidden" name={name} value={value === true ? "true" : String(value)} />
      ))}
    </div>
  );
}
