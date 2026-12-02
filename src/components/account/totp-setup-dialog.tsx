"use client";

import { useState } from "react";
import { Check, Copy } from "lucide-react";
import { Icon } from "@/components/icons";
import { BusyButton } from "@/components/ui/busy-button";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogTrigger } from "@/components/ui/dialog";
import { confirmTotpAction } from "@/server/auth/totp-actions";

/**
 * The scan-and-confirm step of authenticator setup, drawn as a modal. It opens by itself when the
 * page loads with a setup in progress (right after "Set up authenticator", or after a wrong code),
 * and the button reopens it if it was closed while the setup key is still valid.
 */
export function TotpSetupDialog({
  uri,
  secret,
  qrSvg,
  error,
}: {
  uri: string | null;
  secret: string;
  qrSvg: string | null;
  error?: string;
}) {
  return (
    <Dialog defaultOpen>
      <DialogTrigger className="rec-btn rec-btn--primary">
        <span>Set up authenticator</span>
      </DialogTrigger>
      <DialogContent title="Set up your authenticator">
        <form action={confirmTotpAction} className="rec-form">
          <DialogDescription className="body-sm">
            Scan this QR code with your authenticator app, such as Google Authenticator or Microsoft Authenticator. It is added as{" "}
            <strong>USC REC-DMS</strong>.
          </DialogDescription>
          {error ? (
            <p className="rec-alert" role="alert">
              {error}
            </p>
          ) : null}
          {qrSvg ? (
            <div
              className="rec-totp-qr"
              role="img"
              aria-label="QR code for setting up your authenticator app"
              // The SVG is generated on the server by the qrcode package from our own otpauth link.
              dangerouslySetInnerHTML={{ __html: qrSvg }}
            />
          ) : null}
          <details className="rec-totp-manual">
            <summary className="body-sm">Can&apos;t scan? Enter the key instead</summary>
            <p className="caption rec-muted">Account name: USC REC-DMS. Key type: time-based.</p>
            <CopyableKey secret={secret} />
            {uri ? (
              <p className="caption">
                <a href={uri}>Open the setup link on this device</a>
              </p>
            ) : null}
          </details>
          <label className="rec-field">
            <span className="label">Enter the 6-digit code from the app</span>
            <input className="rec-input" name="code" inputMode="numeric" autoComplete="one-time-code" required autoFocus />
          </label>
          <DialogFooter>
            <DialogClose className="rec-btn rec-btn--secondary">
              <span>Cancel</span>
            </DialogClose>
            <BusyButton type="submit" variant="primary">
              Turn on authenticator
            </BusyButton>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function CopyableKey({ secret }: { secret: string }) {
  const [copied, setCopied] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(secret);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard blocked: the key stays on screen to select by hand.
    }
  }
  return (
    <div className="rec-totp-key">
      <span className="code">{secret}</span>
      <Button type="button" variant="ghost" onClick={copy} aria-live="polite">
        <Icon icon={copied ? Check : Copy} size={16} />
        <span>{copied ? "Copied" : "Copy"}</span>
      </Button>
    </div>
  );
}
