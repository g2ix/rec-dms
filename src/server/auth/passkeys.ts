import "server-only";
import type { Prisma, PrismaClient } from "@prisma/client";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type AuthenticatorTransportFuture,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { AuditAction } from "@/lib/audit-log";
import { audit } from "@/server/audit";
import { prisma } from "@/server/db";
import { AppError } from "@/server/errors";

type Db = PrismaClient | Prisma.TransactionClient;
type Meta = Prisma.InputJsonObject;

/** Where passkeys are bound: the site's host name and full origin, taken from the request. */
export type RelyingParty = { rpID: string; origin: string };

export const RP_NAME = "USC REC-DMS";

/** What the browser needs to create a passkey for this person; the challenge is kept by the caller. */
export async function registrationOptions(db: Db, rp: RelyingParty, userId: string): Promise<PublicKeyCredentialCreationOptionsJSON> {
  const user = await db.user.findUniqueOrThrow({ where: { id: userId }, include: { passkeys: true } });
  return generateRegistrationOptions({
    rpName: RP_NAME,
    rpID: rp.rpID,
    userName: user.email ?? user.displayName,
    userDisplayName: user.displayName,
    userID: new TextEncoder().encode(user.id),
    attestationType: "none",
    excludeCredentials: user.passkeys.map((key) => ({ id: key.credentialId, transports: key.transports as AuthenticatorTransportFuture[] })),
    authenticatorSelection: { residentKey: "required", userVerification: "required" },
  });
}

export async function registerPasskey(
  db: Db,
  input: { rp: RelyingParty; userId: string; challenge: string; response: RegistrationResponseJSON; label: string; meta?: Meta },
): Promise<{ id: string }> {
  let verification;
  try {
    verification = await verifyRegistrationResponse({
      response: input.response,
      expectedChallenge: input.challenge,
      expectedOrigin: input.rp.origin,
      expectedRPID: input.rp.rpID,
      requireUserVerification: true,
    });
  } catch (error) {
    throw new AppError("PASSKEY_FAILED", `The passkey could not be added: ${error instanceof Error ? error.message : "check failed"}.`, 400);
  }
  const info = verification.registrationInfo;
  if (!verification.verified || !info) throw new AppError("PASSKEY_FAILED", "The passkey could not be added.", 400);
  const taken = await db.passkey.findUnique({ where: { credentialId: info.credential.id } });
  if (taken) throw new AppError("PASSKEY_FAILED", "That passkey is already added.", 409);
  const row = await db.passkey.create({
    data: {
      userId: input.userId,
      credentialId: info.credential.id,
      publicKey: Buffer.from(info.credential.publicKey),
      counter: BigInt(info.credential.counter),
      transports: info.credential.transports ?? [],
      label: input.label.trim().slice(0, 80) || "Passkey",
    },
  });
  await audit.record(db as Prisma.TransactionClient, {
    actorUserId: input.userId,
    action: AuditAction.passkeyAdded,
    entityType: "passkey",
    entityId: row.id,
    diff: { label: row.label },
    meta: input.meta ?? {},
  });
  return { id: row.id };
}

/**
 * What the browser needs to use a passkey. With a person: only their passkeys (confirming who
 * is signing). Without one: any passkey on the device for this site (signing in).
 */
export async function authenticationOptions(db: Db, rp: RelyingParty, userId: string | null): Promise<PublicKeyCredentialRequestOptionsJSON> {
  const keys = userId ? await db.passkey.findMany({ where: { userId } }) : [];
  if (userId && keys.length === 0) throw new AppError("PASSKEY_FAILED", "This account has no passkey yet.", 400);
  return generateAuthenticationOptions({
    rpID: rp.rpID,
    userVerification: "required",
    allowCredentials: keys.map((key) => ({ id: key.credentialId, transports: key.transports as AuthenticatorTransportFuture[] })),
  });
}

/** Checks a passkey answer and returns whose it is. With expectedUserId, only that person's passkey counts. */
export async function verifyPasskey(
  db: Db,
  input: { rp: RelyingParty; challenge: string; response: AuthenticationResponseJSON; expectedUserId?: string | null },
): Promise<{ userId: string; passkeyId: string }> {
  const key = await db.passkey.findUnique({ where: { credentialId: input.response.id } });
  if (!key || (input.expectedUserId && key.userId !== input.expectedUserId)) {
    throw new AppError("PASSKEY_FAILED", "That passkey is not on this account.", 400);
  }
  let verification;
  try {
    verification = await verifyAuthenticationResponse({
      response: input.response,
      expectedChallenge: input.challenge,
      expectedOrigin: input.rp.origin,
      expectedRPID: input.rp.rpID,
      requireUserVerification: true,
      credential: {
        id: key.credentialId,
        publicKey: new Uint8Array(key.publicKey),
        counter: Number(key.counter),
        transports: key.transports as AuthenticatorTransportFuture[],
      },
    });
  } catch (error) {
    throw new AppError("PASSKEY_FAILED", `The passkey could not be checked: ${error instanceof Error ? error.message : "check failed"}.`, 400);
  }
  if (!verification.verified) throw new AppError("PASSKEY_FAILED", "The passkey could not be checked.", 400);
  await db.passkey.update({
    where: { id: key.id },
    data: { counter: BigInt(verification.authenticationInfo.newCounter), lastUsedAt: new Date() },
  });
  return { userId: key.userId, passkeyId: key.id };
}

export async function removePasskey(db: Db, input: { userId: string; passkeyId: string; meta?: Meta }): Promise<void> {
  const key = await db.passkey.findUnique({ where: { id: input.passkeyId } });
  if (!key || key.userId !== input.userId) throw new AppError("NOT_FOUND", "That passkey was not found.", 404);
  await db.passkey.delete({ where: { id: key.id } });
  await audit.record(db as Prisma.TransactionClient, {
    actorUserId: input.userId,
    action: AuditAction.passkeyRemoved,
    entityType: "passkey",
    entityId: key.id,
    diff: { label: key.label },
    meta: input.meta ?? {},
  });
}

export async function listPasskeys(userId: string) {
  return prisma.passkey.findMany({ where: { userId }, orderBy: { createdAt: "asc" }, select: { id: true, label: true, createdAt: true, lastUsedAt: true } });
}
