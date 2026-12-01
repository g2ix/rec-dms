"use client";

import { useState, useTransition } from "react";
import { ActionForm } from "@/components/ui/action-result";
import { BusyButton } from "@/components/ui/busy-button";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Radio, RadioGroup } from "@/components/ui/radio";
import type { SigningPrompt } from "@/lib/signatures/view";
import { useReceiptRemaining } from "@/lib/workflow/receipt-store";
import { signOffScreeningAction } from "@/server/screening/actions";
import { sendSigningCodeAction } from "@/server/signatures/actions";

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

type Method = "authenticator" | "password" | "email";

/** The confirmation of who is signing, as named inputs the form submits. Nothing while a recent one holds. */
function StepUpInputs({ prompt }: { prompt: SigningPrompt }) {
  const fallback: Method = prompt.hasPassword ? "password" : "email";
  const [method, setMethod] = useState<Method>(prompt.hasAuthenticator ? "authenticator" : fallback);
  const [sent, setSent] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [sending, startSending] = useTransition();
  if (prompt.fresh) return null;

  function sendCode() {
    setSendError(null);
    startSending(async () => {
      const result = await sendSigningCodeAction();
      if (result?.error) {
        setSendError(result.error);
        return;
      }
      setSent(true);
    });
  }

  return (
    <div className="rec-stack">
      {prompt.hasAuthenticator ? (
        <RadioGroup label="Confirm it is you with">
          <Radio name="signoff-method" label="Authenticator app" checked={method === "authenticator"} onChange={() => setMethod("authenticator")} />
          <Radio
            name="signoff-method"
            label={fallback === "password" ? "Password" : "Emailed code"}
            checked={method === fallback}
            onChange={() => setMethod(fallback)}
          />
        </RadioGroup>
      ) : null}
      {method === "authenticator" ? (
        <Field label="Authenticator code" htmlFor="signoff-totp" help="The 6-digit code your authenticator app shows now.">
          <Input id="signoff-totp" name="totp" inputMode="numeric" autoComplete="one-time-code" maxLength={7} required />
        </Field>
      ) : method === "password" ? (
        <Field label="Password" htmlFor="signoff-password" help="Confirms it is you. It lasts 10 minutes for signing.">
          <Input id="signoff-password" name="password" type="password" autoComplete="current-password" required />
        </Field>
      ) : (
        <div className="rec-stack">
          <p className="body-sm rec-muted">
            {prompt.email ? `We email a code to ${prompt.email}.` : "A code is emailed to your contact email."} It confirms it is you for 10 minutes.
          </p>
          <div className="rec-actions">
            <BusyButton type="button" busy={sending} busyLabel="Sending…" onClick={sendCode}>
              {sent ? "Email a new code" : "Email a code"}
            </BusyButton>
          </div>
          {sendError ? (
            <p className="rec-alert" role="alert">
              {sendError}
            </p>
          ) : null}
          {sent ? (
            <Field label="Code" htmlFor="signoff-code">
              <Input id="signoff-code" name="code" inputMode="numeric" autoComplete="one-time-code" minLength={6} maxLength={6} required />
            </Field>
          ) : null}
        </div>
      )}
    </div>
  );
}
