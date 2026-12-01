import { cookies } from "next/headers";
import { DevicesPanel } from "@/components/account/devices-panel";
import { formatManila } from "@/lib/time";
import { deviceForToken, deviceIsCurrent, devicePolicy, trustedUntil } from "@/server/auth/device";
import { listPasskeys } from "@/server/auth/passkeys";
import { DEVICE_COOKIE } from "@/server/auth/stepup-request";
import { prisma } from "@/server/db";
import { requireUser } from "@/server/session";
import { contactEmail, signingStepUpFresh } from "@/server/stepup";

export const metadata = { title: "Devices and passkeys" };

export default async function DevicesPage() {
  const user = await requireUser();
  const jar = await cookies();
  const [policy, devices, passkeys, current, fresh, email] = await Promise.all([
    devicePolicy(prisma),
    prisma.trustedDevice.findMany({ where: { userId: user.id, revokedAt: null }, orderBy: { lastUsedAt: "desc" } }),
    listPasskeys(user.id),
    deviceForToken(prisma, user.id, jar.get(DEVICE_COOKIE)?.value),
    signingStepUpFresh(user.id),
    contactEmail(user.id),
  ]);
  const day = (date: Date) => formatManila(date, "d MMM yyyy");
  return (
    <article className="rec-stack">
      <h1 className="title">Devices and passkeys</h1>
      <p className="body rec-muted">
        Confirm it is you once on your own phone or computer and trust it. After that, your 6-digit PIN is enough there when you sign
        forms, and the authenticator check after sign-in is skipped, until the device is due again in {policy.recheckDays} days. One PIN
        works on every device you trust. A passkey uses your
        fingerprint, face or screen lock instead, works on any device it is saved on, and can sign you in without an email.
      </p>
      <DevicesPanel
        recheckDays={policy.recheckDays}
        fresh={fresh}
        prompt={{ hasPassword: Boolean(user.passwordHash), hasAuthenticator: Boolean(user.totpEnabledAt && user.totpSecret), fresh: false, email }}
        accountPin={Boolean(user.signingPinHash)}
        current={
          current
            ? {
                id: current.id,
                trusted: deviceIsCurrent(current, policy),
                until: day(trustedUntil(current, policy)),
              }
            : null
        }
        devices={devices.map((device) => ({
          id: device.id,
          label: device.label,
          thisDevice: device.id === current?.id,
          trusted: deviceIsCurrent(device, policy),
          until: day(trustedUntil(device, policy)),
          lastUsed: day(device.lastUsedAt),
        }))}
        passkeys={passkeys.map((key) => ({
          id: key.id,
          label: key.label,
          added: day(key.createdAt),
          lastUsed: key.lastUsedAt ? day(key.lastUsedAt) : null,
        }))}
      />
    </article>
  );
}
