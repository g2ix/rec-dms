"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { StepUpMethods, type StepUpCredentials, type StepUpPrompt } from "@/components/auth/step-up-methods";
import { useActionResult } from "@/components/ui/action-result";
import { BusyButton } from "@/components/ui/busy-button";
import { StatusBadge } from "@/components/ui/status-badge";
import { flushRegisteredAutosaves } from "@/lib/forms/flush-registry";
import type { FormField } from "@/lib/forms/schema";
import type { SignatureSlotView, SigningPrompt } from "@/lib/signatures/view";
import { signFieldAction } from "@/server/signatures/actions";

export function SignatureFields({
  field,
  slots,
  signing,
}: {
  field: FormField;
  slots: SignatureSlotView[];
  signing: SigningPrompt | null;
}) {
  return (
    <div className="rec-field rec-field--wide">
      <p className="label" id={`${field.id}-label`}>
        {field.label}
        {field.validation?.required ? null : <span className="rec-muted"> (optional)</span>}
      </p>
      {field.help ? <p className="rec-field__help">{field.help}</p> : null}
      {slots.length === 0 ? (
        <p className="body-sm rec-muted">This signature is collected when the form names who signs it.</p>
      ) : (
        <div className="rec-sign" role="group" aria-labelledby={`${field.id}-label`}>
          {slots.map((slot) => (
            <SignatureSlot key={slot.fieldPath} slot={slot} signing={signing} />
          ))}
        </div>
      )}
    </div>
  );
}

export function SignatureSlot({ slot, signing }: { slot: SignatureSlotView; signing: SigningPrompt | null }) {
  return (
    <div className="rec-sign__slot">
      <p className="body-sm">{slot.label}</p>
      {slot.status === "void" ? (
        <p className="rec-sign__void" role="status">
          <StatusBadge tone="danger" label="Signature void — re-sign required" />
        </p>
      ) : null}
      {slot.status !== "unsigned" && slot.imageDataUrl ? (
        <div className="rec-sign__plate">
          {/* The plate stays white in dark mode so the ink stays readable. */}
          {/* Data URL of a private signature. next/image does not load these. */}
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={slot.imageDataUrl} alt={`Signature of ${slot.signerName ?? slot.label}`} />
        </div>
      ) : null}
      {slot.status !== "unsigned" && slot.signerName && slot.signedAtLabel ? (
        <p className="rec-sign__meta caption">
          <span>Signed electronically by {slot.signerName}, {slot.signedAtLabel}</span>
          {slot.verifyRef ? <span className="code">{slot.verifyRef}</span> : null}
        </p>
      ) : null}
      {slot.status === "unsigned" && !slot.canSign && slot.waiting ? <p className="body-sm rec-muted">{slot.waiting}</p> : null}
      {slot.canSign && signing ? <SignPrompt slot={slot} signing={signing} /> : null}
      {slot.canSign && !signing ? <p className="body-sm rec-muted">Open this form on the protocol to sign.</p> : null}
    </div>
  );
}

function SignPrompt({ slot, signing }: { slot: SignatureSlotView; signing: SigningPrompt }) {
  const router = useRouter();
  const showResult = useActionResult();
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  function sign(credentials: StepUpCredentials) {
    setError(null);
    startTransition(async () => {
      await flushRegisteredAutosaves();
      const result = await signFieldAction({ instanceId: signing.instanceId, fieldPath: slot.fieldPath, ...credentials });
      if (!result.ok) {
        setError(result.message);
        return;
      }
      router.refresh();
      showResult(result.result);
    });
  }

  return <StepUpConfirm prompt={signing} idPrefix={slot.fieldPath} busy={pending} error={error} onConfirm={sign} />;
}

export type { StepUpCredentials };

/**
 * The confirmation before a signature: nothing while a recent one still holds. Otherwise the PIN
 * on a trusted device, a passkey, the authenticator app, the password, or an emailed code.
 */
export function StepUpConfirm({
  prompt,
  idPrefix,
  busy,
  error,
  label = "Sign",
  onConfirm,
}: {
  prompt: StepUpPrompt;
  idPrefix: string;
  busy: boolean;
  error: string | null;
  label?: string;
  onConfirm: (credentials: StepUpCredentials) => void;
}) {
  const [credentials, setCredentials] = useState<StepUpCredentials>({});
  const [ready, setReady] = useState(false);

  function confirm() {
    if (prompt.fresh) return onConfirm({});
    if (ready) onConfirm(credentials);
  }

  return (
    <div className="rec-stack">
      {error ? (
        <p className="rec-alert" role="alert">
          {error}
        </p>
      ) : null}
      {prompt.fresh ? null : (
        <StepUpMethods
          prompt={prompt}
          idPrefix={idPrefix}
          onChange={(next, isReady) => {
            setCredentials(next);
            setReady(isReady);
          }}
          onPasskey={onConfirm}
          onEnter={confirm}
        />
      )}
      <div className="rec-actions">
        <BusyButton type="button" variant="primary" busy={busy} busyLabel="Signing…" onClick={confirm} disabled={!prompt.fresh && !ready}>
          {label}
        </BusyButton>
      </div>
    </div>
  );
}
