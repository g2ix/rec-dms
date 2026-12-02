"use server";

import { cookies } from "next/headers";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import type { PublicKeyCredentialCreationOptionsJSON, PublicKeyCredentialRequestOptionsJSON, RegistrationResponseJSON } from "@simplewebauthn/server";
import { signTotpCookie } from "@/lib/totp-cookie";
import { env } from "@/lib/env";
import { actionFailure } from "@/server/action-state";
import { auditRequestMeta } from "@/server/audit";
import { accountHasPin, deviceForToken, devicePolicy, deviceStanding, revokeDevice, setAccountPin } from "@/server/auth/device";
import { authenticationOptions, registerPasskey, registrationOptions, removePasskey, verifyPasskey } from "@/server/auth/passkeys";
import {
  clearDeviceToken,
  trustAfterFullCheck,
  confirmStepUpForRequest,
  readDeviceToken,
  relyingParty,
  requestDeviceLabel,
  saveChallenge,
  stepUpFieldsSchema,
  takeChallenge,
} from "@/server/auth/stepup-request";
import { totpNextPath } from "@/server/auth/totp-gate";
import { prisma } from "@/server/db";
import { AppError } from "@/server/errors";
import { requireUser } from "@/server/session";
import { signingStepUpFresh } from "@/server/stepup";

type Outcome<T = object> = ({ ok: true } & T) | { ok: false; message: string };

function failed(error: unknown, fallback: string): { ok: false; message: string } {
  return { ok: false, message: actionFailure(error, fallback).error };
}

/** What this browser can use to confirm: a PIN when it is trusted, and passkeys on the account. */
export type StepUpOptions = {
  device: { trusted: boolean; hasPin: boolean; recheckDue: boolean; trustedUntil: string | null };
  hasPasskey: boolean;
  /** The account has a PIN, so trusting a device needs no new one. */
  accountPin: boolean;
  recheckDays: number;
};

export async function stepUpOptionsAction(): Promise<StepUpOptions> {
  const user = await requireUser({ totp: false });
  const [standing, passkeys, policy, accountPin] = await Promise.all([
    deviceStanding(prisma, user.id, await readDeviceToken(user.id)),
    prisma.passkey.count({ where: { userId: user.id } }),
    devicePolicy(prisma),
    accountHasPin(prisma, user.id),
  ]);
  return {
    device: {
      trusted: standing.trusted,
      hasPin: standing.hasPin,
      recheckDue: standing.recheckDue,
      trustedUntil: standing.trustedUntil?.toISOString() ?? null,
    },
    hasPasskey: passkeys > 0,
    accountPin,
    recheckDays: policy.recheckDays,
  };
}

/** Confirm it is you, with nothing else after: for the account page and other sensitive changes. */
export async function confirmIdentityAction(input: unknown): Promise<Outcome> {
  try {
    const user = await requireUser({ totp: false });
    await confirmStepUpForRequest(user.id, stepUpFieldsSchema.parse(input));
    revalidatePath("/app/account/devices");
    return { ok: true };
  } catch (error) {
    return failed(error, "It could not be confirmed.");
  }
}

/** Starts a passkey confirmation for the signed-in person. */
export async function passkeyConfirmOptionsAction(): Promise<Outcome<{ options: PublicKeyCredentialRequestOptionsJSON }>> {
  try {
    const user = await requireUser({ totp: false });
    const options = await authenticationOptions(prisma, await relyingParty(), user.id);
    await saveChallenge("confirm", options.challenge, user.id);
    return { ok: true, options };
  } catch (error) {
    return failed(error, "The passkey could not be started.");
  }
}

async function requireFresh(userId: string) {
  if (!(await signingStepUpFresh(userId))) throw new AppError("STEP_UP_REQUIRED", "Confirm it is you first.", 403);
}

export async function passkeyRegisterOptionsAction(): Promise<Outcome<{ options: PublicKeyCredentialCreationOptionsJSON }>> {
  try {
    const user = await requireUser({ totp: false });
    await requireFresh(user.id);
    const options = await registrationOptions(prisma, await relyingParty(), user.id);
    await saveChallenge("register", options.challenge, user.id);
    return { ok: true, options };
  } catch (error) {
    return failed(error, "The passkey could not be started.");
  }
}

export async function passkeyRegisterAction(response: unknown, label: string): Promise<Outcome> {
  try {
    const user = await requireUser({ totp: false });
    await requireFresh(user.id);
    const challenge = await takeChallenge("register", user.id);
    await registerPasskey(prisma, {
      rp: await relyingParty(),
      userId: user.id,
      challenge,
      response: response as RegistrationResponseJSON,
      label: z.string().max(80).parse(label) || (await requestDeviceLabel()),
      meta: await auditRequestMeta({}),
    });
    revalidatePath("/app/account/devices");
    return { ok: true };
  } catch (error) {
    return failed(error, "The passkey could not be added.");
  }
}

export async function removePasskeyAction(passkeyId: string): Promise<Outcome> {
  try {
    const user = await requireUser({ totp: false });
    await removePasskey(prisma, { userId: user.id, passkeyId: z.string().uuid().parse(passkeyId), meta: await auditRequestMeta({}) });
    revalidatePath("/app/account/devices");
    return { ok: true };
  } catch (error) {
    return failed(error, "The passkey could not be removed.");
  }
}

/** Set or change the account PIN. Needs a confirmation in the last 10 minutes. */
export async function setAccountPinAction(pin: string): Promise<Outcome> {
  try {
    const user = await requireUser({ totp: false });
    await requireFresh(user.id);
    await setAccountPin(prisma, { userId: user.id, pin: String(pin), meta: await auditRequestMeta({}) });
    revalidatePath("/app/account/devices");
    return { ok: true };
  } catch (error) {
    return failed(error, "The PIN could not be set.");
  }
}

export async function forgetDeviceAction(deviceId: string): Promise<Outcome> {
  try {
    const user = await requireUser({ totp: false });
    const id = z.string().uuid().parse(deviceId);
    const current = await deviceForToken(prisma, user.id, await readDeviceToken(user.id));
    await prisma.$transaction((tx) => revokeDevice(tx, { userId: user.id, deviceId: id }));
    if (current?.id === id) await clearDeviceToken(user.id);
    revalidatePath("/app/account/devices");
    return { ok: true };
  } catch (error) {
    return failed(error, "The device could not be removed.");
  }
}

async function passTotpCheck(userId: string) {
  (await cookies()).set("recdms_totp", await signTotpCookie(userId, env.AUTH_SECRET), {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: 12 * 60 * 60,
  });
}

/** The post-sign-in authenticator check, passed by a device the person already trusts. */
export async function passTotpWithDeviceAction(next: string): Promise<Outcome<{ next: string }>> {
  try {
    const user = await requireUser({ totp: false });
    const standing = await deviceStanding(prisma, user.id, await readDeviceToken(user.id));
    if (!standing.trusted) throw new AppError("STEP_UP_REQUIRED", "This device is not trusted now. Enter the code from your app.", 403);
    await passTotpCheck(user.id);
    return { ok: true, next: totpNextPath(next) };
  } catch (error) {
    return failed(error, "This device could not be used.");
  }
}

/** The post-sign-in check, passed with a passkey; the person may trust this device too. */
export async function passTotpWithPasskeyAction(response: unknown, next: string, trust: boolean): Promise<Outcome<{ next: string }>> {
  try {
    const user = await requireUser({ totp: false });
    await verifyPasskey(prisma, {
      rp: await relyingParty(),
      challenge: await takeChallenge("confirm", user.id),
      response: response as Parameters<typeof verifyPasskey>[1]["response"],
      expectedUserId: user.id,
    });
    await trustAfterFullCheck(user.id, trust);
    await passTotpCheck(user.id);
    return { ok: true, next: totpNextPath(next) };
  } catch (error) {
    return failed(error, "The passkey could not be checked.");
  }
}

/** Starts a passkey sign-in: any passkey saved on this device for this site. */
export async function passkeySignInOptionsAction(): Promise<Outcome<{ options: PublicKeyCredentialRequestOptionsJSON }>> {
  try {
    const options = await authenticationOptions(prisma, await relyingParty(), null);
    await saveChallenge("sign-in", options.challenge, null);
    return { ok: true, options };
  } catch (error) {
    return failed(error, "The passkey sign-in could not be started.");
  }
}
