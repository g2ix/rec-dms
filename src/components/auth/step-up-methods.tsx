"use client";

import { useEffect, useState, useTransition } from "react";
import Link from "next/link";
import { browserSupportsWebAuthn, startAuthentication } from "@simplewebauthn/browser";
import { BusyButton } from "@/components/ui/busy-button";
import { Checkbox } from "@/components/ui/checkbox";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Radio, RadioGroup } from "@/components/ui/radio";
import { pinProblem, PIN_LENGTH } from "@/lib/auth/device";
import { passkeyConfirmOptionsAction, stepUpOptionsAction, type StepUpOptions } from "@/server/auth/device-actions";
import { sendSigningCodeAction } from "@/server/signatures/actions";

/** What the person sends to confirm it is them. Exactly one way is filled in. */
export type StepUpCredentials = {
  password?: string;
  code?: string;
  totp?: string;
  pin?: string;
  /** The passkey answer, as JSON. */
  passkey?: string;
  /** Trust this device after the check, with a PIN for next time. */
  trust?: boolean;
  trustPin?: string;
};

export type StepUpPrompt = { hasPassword: boolean; hasAuthenticator: boolean; fresh: boolean; email: string | null };

type Method = "pin" | "passkey" | "authenticator" | "password" | "email";

const LABEL: Record<Method, string> = {
  pin: "Your PIN",
  passkey: "Passkey (fingerprint, face or screen lock)",
  authenticator: "Authenticator app",
  password: "Password",
  email: "Emailed code",
};

/** The device and passkey options for this browser, loaded once the prompt is shown. */
export function useStepUpOptions(skip: boolean): StepUpOptions | null {
  const [options, setOptions] = useState<StepUpOptions | null>(null);
  useEffect(() => {
    if (skip) return;
    let live = true;
    stepUpOptionsAction()
      .then((value) => {
        if (live) setOptions(value);
      })
      .catch(() => {
        if (live) setOptions({ device: { trusted: false, hasPin: false, recheckDue: false, trustedUntil: null }, hasPasskey: false, accountPin: false, recheckDays: 90 });
      });
    return () => {
      live = false;
    };
  }, [skip]);
  return options;
}

/**
 * The ways to confirm it is you, in the order that asks least: your PIN on a trusted device, a
 * passkey, then the authenticator app, the password or an emailed code. After one of the last
 * three the person may trust this device (setting their PIN if the account has none yet), so next
 * time the PIN is enough here. One PIN works on every device they trust.
 *
 * `onChange` gets what to send and whether it is ready. A passkey is checked on the spot and
 * handed to `onPasskey`, which sends it at once.
 */
export function StepUpMethods({
  prompt,
  idPrefix,
  onChange,
  onPasskey,
  onEnter,
}: {
  prompt: StepUpPrompt;
  idPrefix: string;
  onChange: (credentials: StepUpCredentials, ready: boolean) => void;
  onPasskey: (credentials: StepUpCredentials) => void;
  onEnter?: () => void;
}) {
  const options = useStepUpOptions(prompt.fresh);
  const [passkeyOk] = useState(() => typeof window !== "undefined" && browserSupportsWebAuthn());
  const fallback: Method = prompt.hasPassword ? "password" : "email";
  const methods: Method[] = [
    ...(options?.device.hasPin ? (["pin"] as const) : []),
    ...(options?.hasPasskey && passkeyOk ? (["passkey"] as const) : []),
    ...(prompt.hasAuthenticator ? (["authenticator"] as const) : []),
    fallback,
  ];
  const [chosen, setChosen] = useState<Method | null>(null);
  const method: Method = chosen && methods.includes(chosen) ? chosen : methods[0]!;
  const [secret, setSecret] = useState("");
  const [trust, setTrust] = useState(false);
  const [trustPin, setTrustPin] = useState("");
  const [sent, setSent] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [sending, startSending] = useTransition();
  const [checking, startChecking] = useTransition();

  const full = method === "authenticator" || method === "password" || method === "email";
  // A PIN is asked for only when the account has none yet; one PIN serves every trusted device.
  const needsPin = trust && !options?.accountPin;
  const trustProblem = needsPin ? pinProblem(trustPin) : null;
  const secretReady =
    method === "pin" || method === "authenticator" ? secret.replace(/\s/g, "").length === PIN_LENGTH : method === "email" ? sent && secret.trim().length === 6 : method === "password" ? secret.length > 0 : false;

  useEffect(() => {
    const value = secret.trim();
    const credentials: StepUpCredentials =
      method === "pin"
        ? { pin: value }
        : method === "authenticator"
          ? { totp: value.replace(/\s/g, "") }
          : method === "password"
            ? { password: secret }
            : method === "email"
              ? { code: value }
              : {};
    if (full && trust) Object.assign(credentials, needsPin ? { trust: true, trustPin } : { trust: true });
    onChange(credentials, secretReady && !(full && trustProblem));
    // onChange is the parent's setter; it is stable enough for this.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [method, secret, trust, trustPin, secretReady, trustProblem, full, needsPin]);

  function pick(next: Method) {
    setChosen(next);
    setSecret("");
    setNote(null);
  }

  function sendCode() {
    setNote(null);
    startSending(async () => {
      const result = await sendSigningCodeAction();
      if (result?.error) {
        setNote(result.error);
        return;
      }
      setSent(true);
    });
  }

  function confirmWithPasskey() {
    setNote(null);
    startChecking(async () => {
      const start = await passkeyConfirmOptionsAction();
      if (!start.ok) {
        setNote(start.message);
        return;
      }
      try {
        const answer = await startAuthentication({ optionsJSON: start.options });
        onPasskey({ passkey: JSON.stringify(answer) });
      } catch {
        setNote("The passkey was not used. Try again or confirm another way.");
      }
    });
  }

  const enter = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter" && onEnter) {
      event.preventDefault();
      onEnter();
    }
  };

  return (
    <div className="rec-stack">
      {options?.device.recheckDue ? (
        <p className="body-sm rec-muted">This device&rsquo;s trust has ended. Confirm with one of these to trust it again.</p>
      ) : null}
      {methods.length > 1 ? (
        <RadioGroup label="Confirm it is you with">
          {methods.map((item) => (
            <Radio key={item} name={`step-up-${idPrefix}`} label={LABEL[item]} checked={method === item} onChange={() => pick(item)} />
          ))}
        </RadioGroup>
      ) : null}

      {method === "pin" ? (
        <Field label="PIN" htmlFor={`step-up-pin-${idPrefix}`} help="The 6-digit PIN you set for this device.">
          <Input
            id={`step-up-pin-${idPrefix}`}
            type="password"
            inputMode="numeric"
            autoComplete="off"
            maxLength={PIN_LENGTH}
            value={secret}
            onChange={(event) => setSecret(event.target.value.replace(/\D/g, ""))}
            onKeyDown={enter}
          />
        </Field>
      ) : method === "passkey" ? (
        <div className="rec-stack">
          <p className="body-sm rec-muted">Your device asks for your fingerprint, face or screen lock.</p>
          <div className="rec-actions">
            <BusyButton type="button" variant="primary" busy={checking} busyLabel="Waiting for your device…" onClick={confirmWithPasskey}>
              Use passkey
            </BusyButton>
          </div>
        </div>
      ) : method === "authenticator" ? (
        <Field label="Authenticator code" htmlFor={`step-up-totp-${idPrefix}`} help="The 6-digit code your authenticator app shows now.">
          <Input
            id={`step-up-totp-${idPrefix}`}
            inputMode="numeric"
            autoComplete="one-time-code"
            maxLength={7}
            value={secret}
            onChange={(event) => setSecret(event.target.value)}
            onKeyDown={enter}
          />
        </Field>
      ) : method === "password" ? (
        <Field label="Password" htmlFor={`step-up-password-${idPrefix}`} help="Confirms it is you.">
          <Input
            id={`step-up-password-${idPrefix}`}
            type="password"
            autoComplete="current-password"
            value={secret}
            onChange={(event) => setSecret(event.target.value)}
            onKeyDown={enter}
          />
        </Field>
      ) : (
        <div className="rec-stack">
          <p className="body-sm rec-muted">{prompt.email ? `We email a code to ${prompt.email}.` : "A code is emailed to your contact email."}</p>
          <div className="rec-actions">
            <BusyButton type="button" variant={sent ? "secondary" : "primary"} busy={sending} busyLabel="Sending…" onClick={sendCode}>
              {sent ? "Email a new code" : "Email a code"}
            </BusyButton>
          </div>
          {sent ? (
            <>
              <p className="body-sm" role="status">
                Code sent. It can take a minute; check Spam if it is not in your inbox.
              </p>
              <Field label="Code" htmlFor={`step-up-code-${idPrefix}`}>
                <Input
                  id={`step-up-code-${idPrefix}`}
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  maxLength={6}
                  value={secret}
                  onChange={(event) => setSecret(event.target.value)}
                  onKeyDown={enter}
                />
              </Field>
            </>
          ) : null}
        </div>
      )}

      {full ? (
        <div className="rec-stack rec-step-up__trust">
          <Checkbox
            checked={trust}
            onChange={(event) => setTrust(event.target.checked)}
            label={`Trust this device${options ? ` for ${options.recheckDays} days` : ""} and use ${options?.accountPin ? "your PIN" : "a PIN"} here next time`}
          />
          {trust && options?.accountPin ? (
            <p className="caption rec-muted">Your PIN then works on this device too. Trust only your own phone or computer, not a shared one.</p>
          ) : null}
          {needsPin ? (
            <Field
              label="Choose your 6-digit PIN"
              htmlFor={`step-up-trust-pin-${idPrefix}`}
              help="One PIN for your account. It works only on devices you trust, so trust only your own phone or computer."
              error={trustPin.length === PIN_LENGTH ? (trustProblem ?? undefined) : undefined}
            >
              <Input
                id={`step-up-trust-pin-${idPrefix}`}
                type="password"
                inputMode="numeric"
                autoComplete="new-password"
                maxLength={PIN_LENGTH}
                value={trustPin}
                onChange={(event) => setTrustPin(event.target.value.replace(/\D/g, ""))}
              />
            </Field>
          ) : null}
        </div>
      ) : null}

      {note ? (
        <p className="rec-alert" role="alert">
          {note}
        </p>
      ) : null}
      {method === "email" && sent && !options?.hasPasskey ? (
        <p className="caption rec-muted">
          Email slow or not arriving? Add a <Link href="/app/account/devices">passkey or trusted device</Link> once, and you will not need it.
        </p>
      ) : null}
    </div>
  );
}
