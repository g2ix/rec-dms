import "server-only";
import type { Prisma } from "@prisma/client";
import { verifyEmailCode } from "@/server/auth/codes";
import type { AuthenticationResponseJSON } from "@simplewebauthn/server";
import { renewDevice, trustDevice, verifyDevicePin } from "@/server/auth/device";
import { verifyPasskey, type RelyingParty } from "@/server/auth/passkeys";
import { verifyPassword } from "@/server/auth/passwords";
import { openSecret, totpCodeMatches } from "@/server/auth/totp";
import { rateLimiter } from "@/server/auth/rate-limit";
import { prisma } from "@/server/db";
import { AppError } from "@/server/errors";

export const SIGNING_STEP_UP_MS = 10 * 60 * 1000;
const CONFIRM_LIMIT = { limit: 10, windowMs: 15 * 60_000 };

type Tx = Prisma.TransactionClient;

export async function contactEmail(userId: string): Promise<string | null> {
  const row = await prisma.userEmail.findFirst({
    where: { userId },
    orderBy: [{ isContact: "desc" }, { isPrimary: "desc" }, { createdAt: "asc" }],
  });
  return row?.email ?? null;
}

export type StepUpMethod = "TOTP" | "PASSWORD" | "EMAIL_CODE" | "PASSKEY" | "PIN";

/** A passkey answer with the challenge it answers and the site it was made for. */
export type PasskeyProof = { response: AuthenticationResponseJSON; challenge: string; rp: RelyingParty };

/**
 * Confirms it is the person. On a trusted device a PIN is enough. A passkey works anywhere. Otherwise
 * the authenticator app, the password, or for accounts without one the emailed code. After one of
 * those full checks the person may trust this device (with a PIN), which also renews its trust.
 */
export async function confirmSigningStepUp(input: {
  userId: string;
  password?: string;
  code?: string;
  totp?: string;
  pin?: string;
  passkey?: PasskeyProof;
  /** The device cookie token, when the browser has one. */
  deviceToken?: string | null;
  /** Trust this device after a full check; a PIN set here confirms later on it. */
  trust?: { label: string; pin?: string | null } | null;
  now?: Date;
  meta?: Prisma.InputJsonObject;
}): Promise<{ expiresAt: Date; method: StepUpMethod; deviceToken: string | null }> {
  const now = input.now ?? new Date();
  const hit = await rateLimiter.hit(`stepup:${input.userId}`, CONFIRM_LIMIT.limit, CONFIRM_LIMIT.windowMs, now);
  if (!hit.ok) throw new AppError("RATE_LIMITED", "Too many confirmation attempts. Try again later.", 429);

  const user = await prisma.user.findUnique({ where: { id: input.userId } });
  if (!user || user.status === "MERGED" || user.status === "SUSPENDED") {
    throw new AppError("UNAUTHENTICATED", "Sign in to continue.", 401);
  }

  let method: StepUpMethod;
  let deviceId: string | null = null;
  if (input.pin !== undefined) {
    const device = await verifyDevicePin(prisma, { userId: user.id, token: input.deviceToken, pin: input.pin, now, meta: input.meta });
    method = "PIN";
    deviceId = device.id;
  } else if (input.passkey) {
    await verifyPasskey(prisma, { ...input.passkey, expectedUserId: user.id });
    method = "PASSKEY";
  } else if (input.totp !== undefined) {
    const secret = user.totpEnabledAt && user.totpSecret ? openSecret(user.totpSecret) : null;
    if (!secret) throw new AppError("STEP_UP_FAILED", "This account has no authenticator app set up.", 400);
    if (!totpCodeMatches(secret, input.totp)) {
      throw new AppError("STEP_UP_FAILED", "That authenticator code is not right. Enter the current 6-digit code.", 400);
    }
    method = "TOTP";
  } else if (user.passwordHash) {
    const password = input.password?.trim() ?? "";
    if (!password || !(await verifyPassword(user.passwordHash, password))) {
      throw new AppError("STEP_UP_FAILED", "Enter your password to confirm it is you.", 400);
    }
    method = "PASSWORD";
  } else {
    const email = await contactEmail(user.id);
    if (!email) throw new AppError("STEP_UP_FAILED", "This account has no contact email for a confirmation code.", 400);
    const code = input.code?.trim() ?? "";
    if (!code) throw new AppError("STEP_UP_FAILED", "Enter the code sent to your contact email.", 400);
    await verifyEmailCode({ email, purpose: "STEP_UP", code });
    method = "EMAIL_CODE";
  }

  // A full check renews the trust of this device, or trusts it now when the person asked to.
  let deviceToken: string | null = null;
  if (method !== "PIN") {
    if (input.trust) {
      const trusted = await prisma.$transaction((tx) =>
        trustDevice(tx, { userId: user.id, token: input.deviceToken, label: input.trust!.label, pin: input.trust!.pin, now, meta: input.meta }),
      );
      deviceToken = trusted.token;
      deviceId = trusted.device.id;
    } else {
      await renewDevice(prisma, user.id, input.deviceToken, now);
    }
  }

  const expiresAt = new Date(now.getTime() + SIGNING_STEP_UP_MS);
  await prisma.signingStepUp.create({
    data: { userId: user.id, confirmedAt: now, expiresAt, method, deviceId },
  });
  return { expiresAt, method, deviceToken };
}

export async function signingStepUpFresh(userId: string, now = new Date()): Promise<boolean> {
  const row = await prisma.signingStepUp.findFirst({
    where: { userId, expiresAt: { gt: now } },
    orderBy: { expiresAt: "desc" },
  });
  return Boolean(row);
}

export async function assertFreshSigningStepUp(tx: Tx, userId: string, now = new Date()): Promise<void> {
  const latest = await tx.signingStepUp.findFirst({
    where: { userId },
    orderBy: { confirmedAt: "desc" },
  });
  if (!latest) throw new AppError("STEP_UP_REQUIRED", "Confirm it is you before signing.", 403);
  if (latest.expiresAt.getTime() <= now.getTime()) {
    throw new AppError("STEP_UP_EXPIRED", "That confirmation has expired. Confirm again.", 403);
  }
}
