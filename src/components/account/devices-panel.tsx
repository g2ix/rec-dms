"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { browserSupportsWebAuthn, startRegistration } from "@simplewebauthn/browser";
import { StepUpConfirm } from "@/components/forms/signature-field";
import type { StepUpPrompt } from "@/components/auth/step-up-methods";
import { BusyButton } from "@/components/ui/busy-button";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { StatusBadge } from "@/components/ui/status-badge";
import { pinProblem, PIN_LENGTH } from "@/lib/auth/device";
import {
  confirmIdentityAction,
  forgetDeviceAction,
  passkeyRegisterAction,
  passkeyRegisterOptionsAction,
  removePasskeyAction,
  setAccountPinAction,
} from "@/server/auth/device-actions";

type DeviceRow = { id: string; label: string; thisDevice: boolean; trusted: boolean; until: string; lastUsed: string };
type PasskeyRow = { id: string; label: string; added: string; lastUsed: string | null };

export function DevicesPanel({
  recheckDays,
  fresh,
  prompt,
  current,
  accountPin,
  devices,
  passkeys,
}: {
  recheckDays: number;
  fresh: boolean;
  prompt: StepUpPrompt;
  current: { id: string; trusted: boolean; until: string } | null;
  accountPin: boolean;
  devices: DeviceRow[];
  passkeys: PasskeyRow[];
}) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const [pin, setPin] = useState("");
  const [passkeyName, setPasskeyName] = useState("");
  const [passkeyOk] = useState(() => typeof window !== "undefined" && browserSupportsWebAuthn());

  function run(task: () => Promise<{ ok: true } | { ok: false; message: string }>, done: string) {
    setError(null);
    setMessage(null);
    startTransition(async () => {
      const result = await task();
      if (!result.ok) {
        setError(result.message);
        return;
      }
      setMessage(done);
      router.refresh();
    });
  }

  function addPasskey() {
    run(async () => {
      const start = await passkeyRegisterOptionsAction();
      if (!start.ok) return start;
      try {
        const answer = await startRegistration({ optionsJSON: start.options });
        return passkeyRegisterAction(answer, passkeyName.trim());
      } catch {
        return { ok: false, message: "The passkey was not saved. Your device may have cancelled it; try again." };
      }
    }, "Passkey added. Use it to sign in or confirm on any device it is saved on.");
  }

  const pinIssue = pin.length === PIN_LENGTH ? pinProblem(pin) : null;

  return (
    <div className="rec-stack">
      {error ? (
        <p className="rec-alert" role="alert">
          {error}
        </p>
      ) : null}
      {message ? (
        <p className="rec-banner" role="status">
          {message}
        </p>
      ) : null}

      <section className="rec-card rec-stack" aria-labelledby="this-device">
        <h2 id="this-device" className="heading">
          This device
        </h2>
        {current?.trusted ? (
          <p className="body-sm">
            <StatusBadge tone="success" label="Trusted" /> until {current.until}. {accountPin ? "Your PIN confirms it is you here." : "Set your PIN below to sign with it."}
          </p>
        ) : current ? (
          <p className="body-sm">
            <StatusBadge tone="warning" label="Check due" /> Its trust has ended. Confirm it is you below and tick &ldquo;Trust this device&rdquo; to renew it.
          </p>
        ) : (
          <p className="body-sm rec-muted">Not trusted. Confirm it is you below and tick &ldquo;Trust this device&rdquo; to trust it for {recheckDays} days.</p>
        )}

        {fresh ? (
          <p className="body-sm rec-muted">Confirmed. For the next 10 minutes you can set your PIN and add passkeys here.</p>
        ) : (
          <StepUpConfirm
            prompt={prompt}
            idPrefix="devices"
            busy={pending}
            error={null}
            label="Confirm"
            onConfirm={(credentials) => run(() => confirmIdentityAction(credentials), "Confirmed.")}
          />
        )}

      </section>

      <section className="rec-card rec-stack" aria-labelledby="your-pin">
        <h2 id="your-pin" className="heading">
          Your PIN
        </h2>
        <p className="body-sm rec-muted">
          {accountPin
            ? "Your PIN is set. It confirms it is you on every device you trust, and nowhere else."
            : "No PIN yet. Set one to sign with it on the devices you trust."}{" "}
          Five wrong PINs in a row clear it on every device.
        </p>
        {!fresh ? (
          <p className="body-sm rec-muted">Confirm it is you above to {accountPin ? "change" : "set"} it.</p>
        ) : (
          <div className="rec-stack">
            <Field
              label={accountPin ? "New PIN" : "Choose your PIN"}
              htmlFor="device-pin"
              help="6 digits, not a run like 123456 or one digit repeated."
              error={pinIssue ?? undefined}
            >
              <Input
                id="device-pin"
                type="password"
                inputMode="numeric"
                autoComplete="new-password"
                maxLength={PIN_LENGTH}
                value={pin}
                onChange={(event) => setPin(event.target.value.replace(/\D/g, ""))}
              />
            </Field>
            <div className="rec-actions">
              <BusyButton
                type="button"
                variant="primary"
                busy={pending}
                busyLabel="Saving…"
                disabled={pin.length !== PIN_LENGTH || Boolean(pinIssue)}
                onClick={() => run(() => setAccountPinAction(pin), "PIN saved. It works on every device you trust.")}
              >
                Save PIN
              </BusyButton>
            </div>
          </div>
        )}
      </section>

      <section className="rec-card rec-stack" aria-labelledby="passkeys">
        <h2 id="passkeys" className="heading">
          Passkeys
        </h2>
        <p className="body-sm rec-muted">
          A passkey signs you in and confirms signatures with your fingerprint, face or screen lock. No email or code is needed.
        </p>
        {passkeys.length > 0 ? (
          <ul className="rec-methods">
            {passkeys.map((key) => (
              <li key={key.id} className="rec-actions">
                <p className="body-sm">
                  <strong>{key.label}</strong> · added {key.added}
                  {key.lastUsed ? ` · last used ${key.lastUsed}` : ""}
                </p>
                <BusyButton type="button" variant="ghost" busy={pending} onClick={() => run(() => removePasskeyAction(key.id), "Passkey removed.")}>
                  Remove
                </BusyButton>
              </li>
            ))}
          </ul>
        ) : (
          <p className="body-sm">No passkey yet.</p>
        )}
        {!passkeyOk ? (
          <p className="body-sm rec-muted">This browser cannot make passkeys. Try a current Chrome, Safari, Edge or Firefox.</p>
        ) : fresh ? (
          <div className="rec-stack">
            <Field label="Name (optional)" htmlFor="passkey-name" help="Such as “My phone”. Left empty, the browser and system are used.">
              <Input id="passkey-name" maxLength={80} value={passkeyName} onChange={(event) => setPasskeyName(event.target.value)} />
            </Field>
            <div className="rec-actions">
              <BusyButton type="button" variant="primary" busy={pending} busyLabel="Waiting for your device…" onClick={addPasskey}>
                Add a passkey
              </BusyButton>
            </div>
          </div>
        ) : (
          <p className="body-sm rec-muted">Confirm it is you above to add a passkey.</p>
        )}
      </section>

      <section className="rec-card rec-stack" aria-labelledby="trusted-devices">
        <h2 id="trusted-devices" className="heading">
          Trusted devices
        </h2>
        {devices.length > 0 ? (
          <ul className="rec-methods">
            {devices.map((device) => (
              <li key={device.id} className="rec-actions">
                <p className="body-sm">
                  <strong>{device.label}</strong>
                  {device.thisDevice ? " (this device)" : ""} · {device.trusted ? `trusted until ${device.until}` : "check due"}
 · last used {device.lastUsed}
                </p>
                <BusyButton
                  type="button"
                  variant="ghost"
                  busy={pending}
                  onClick={() => run(() => forgetDeviceAction(device.id), "Device removed. It needs a full check again.")}
                >
                  Remove
                </BusyButton>
              </li>
            ))}
          </ul>
        ) : (
          <p className="body-sm">No trusted devices.</p>
        )}
        <p className="caption rec-muted">Remove a device you lost, sold or shared. It then needs a full check before it is trusted again.</p>
      </section>
    </div>
  );
}
