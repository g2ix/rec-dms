"use client";

import { useActionState } from "react";
import { BusyButton } from "@/components/ui/busy-button";
import { recheckAllDevicesAction, saveDeviceRecheckDaysAction } from "@/server/auth/device-admin-actions";

/**
 * Trusted devices: how long they stay trusted, and a button that asks every device for a full
 * check again (after a lost phone, a leak, or a policy change).
 */
export function DevicePolicyForm({ days, lastRecheck, trustedCount }: { days: number; lastRecheck: string | null; trustedCount: number }) {
  const [saved, save, saving] = useActionState(saveDeviceRecheckDaysAction, null);
  const [rechecked, recheck, rechecking] = useActionState(recheckAllDevicesAction, null);
  return (
    <div className="rec-stack">
      <form action={save} className="rec-form">
        {saved?.error ? (
          <p className="rec-alert" role="alert">
            {saved.error}
          </p>
        ) : null}
        <label className="rec-field">
          <span className="label">Days a device stays trusted</span>
          <input className="rec-input" type="number" name="days" min={1} max={365} defaultValue={days} required />
          <span className="rec-field__help">After this, the device needs the authenticator, password, emailed code or a passkey again. 90 is about a quarter.</span>
        </label>
        <BusyButton type="submit" busy={saving} busyLabel="Saving…">
          Save
        </BusyButton>
      </form>
      <form
        action={recheck}
        className="rec-form"
        onSubmit={(event) => {
          if (!window.confirm(`Ask all ${trustedCount} trusted devices to confirm again? Each person does a full check the next time they sign in or sign.`)) {
            event.preventDefault();
          }
        }}
      >
        {rechecked?.error ? (
          <p className="rec-alert" role="alert">
            {rechecked.error}
          </p>
        ) : null}
        <p className="body-sm">
          {trustedCount} trusted {trustedCount === 1 ? "device" : "devices"} now.
          {lastRecheck ? ` Every device was last asked to confirm again on ${lastRecheck}.` : ""}
        </p>
        <BusyButton type="submit" variant="secondary" busy={rechecking} busyLabel="Asking…">
          Ask every device to confirm again
        </BusyButton>
      </form>
    </div>
  );
}
