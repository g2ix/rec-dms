import "server-only";
import { createHash, randomBytes } from "node:crypto";
import type { Prisma, PrismaClient, TrustedDevice } from "@prisma/client";
import { AuditAction } from "@/lib/audit-log";
import { DEFAULT_DEVICE_RECHECK_DAYS, DEVICE_SETTING, pinProblem, PIN_MAX_FAILURES } from "@/lib/auth/device";
import { audit } from "@/server/audit";
import { hashPassword, verifyPassword } from "@/server/auth/passwords";
import { prisma } from "@/server/db";
import { settingValue } from "@/server/effective";
import { AppError } from "@/server/errors";

type Db = PrismaClient | Prisma.TransactionClient;
type Meta = Prisma.InputJsonObject;

/** How long a device stays trusted, and the moment an admin asked every device to check again. */
export type DevicePolicy = { recheckDays: number; trustedAfter: Date | null };

export async function devicePolicy(db: Db = prisma, now = new Date()): Promise<DevicePolicy> {
  const [days, after] = await Promise.all([
    settingValue(db, DEVICE_SETTING.recheckDays, now),
    settingValue(db, DEVICE_SETTING.trustedAfter, now),
  ]);
  const recheckDays = typeof days === "number" && Number.isFinite(days) && days >= 1 ? Math.min(Math.floor(days), 365) : DEFAULT_DEVICE_RECHECK_DAYS;
  const parsed = typeof after === "string" ? new Date(after) : null;
  return { recheckDays, trustedAfter: parsed && !Number.isNaN(parsed.getTime()) ? parsed : null };
}

export function newDeviceToken(): string {
  return randomBytes(32).toString("base64url");
}

export function hashDeviceToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** When this device's trust ends: the last full check plus the re-check period. */
export function trustedUntil(device: Pick<TrustedDevice, "verifiedAt">, policy: DevicePolicy): Date {
  return new Date(device.verifiedAt.getTime() + policy.recheckDays * 24 * 60 * 60 * 1000);
}

/** Trusted now: not removed, checked within the period, and after any "check every device again". */
export function deviceIsCurrent(device: Pick<TrustedDevice, "verifiedAt" | "revokedAt">, policy: DevicePolicy, now = new Date()): boolean {
  if (device.revokedAt) return false;
  if (policy.trustedAfter && device.verifiedAt.getTime() < policy.trustedAfter.getTime()) return false;
  return trustedUntil(device, policy).getTime() > now.getTime();
}

/** The person's own device behind a cookie token, current or not; null for a stranger's token. */
export async function deviceForToken(db: Db, userId: string, token: string | null | undefined): Promise<TrustedDevice | null> {
  if (!token) return null;
  const device = await db.trustedDevice.findUnique({ where: { tokenHash: hashDeviceToken(token) } });
  return device && device.userId === userId && !device.revokedAt ? device : null;
}

/** This device's standing for the person: what the confirm prompts and the account page show. */
export type DeviceStanding = {
  trusted: boolean;
  /** Trusted, and the account has a PIN: the PIN confirms here. */
  hasPin: boolean;
  /** The trust ran out or an admin asked for a full check: it renews with one. */
  recheckDue: boolean;
  trustedUntil: Date | null;
  label: string | null;
};

export async function deviceStanding(db: Db, userId: string, token: string | null | undefined, now = new Date()): Promise<DeviceStanding> {
  const device = await deviceForToken(db, userId, token);
  if (!device) return { trusted: false, hasPin: false, recheckDue: false, trustedUntil: null, label: null };
  const [policy, pin] = await Promise.all([devicePolicy(db, now), accountHasPin(db, userId)]);
  const current = deviceIsCurrent(device, policy, now);
  return {
    trusted: current,
    hasPin: current && pin,
    recheckDue: !current,
    trustedUntil: current ? trustedUntil(device, policy) : null,
    label: device.label,
  };
}

/**
 * After a full check: trust this browser (or renew its trust). A PIN given here becomes the
 * account PIN, used on every trusted device. Returns the cookie token to set; an existing device
 * keeps its token.
 */
export async function trustDevice(
  db: Db,
  input: { userId: string; token: string | null | undefined; label: string; pin?: string | null; now?: Date; meta?: Meta },
): Promise<{ token: string; device: TrustedDevice }> {
  const now = input.now ?? new Date();
  if (input.pin != null) {
    const problem = pinProblem(input.pin);
    if (problem) throw new AppError("INVALID", problem, 400);
  }
  if (input.pin != null) await storeAccountPin(db, input.userId, input.pin);
  const pinSet = input.pin != null;
  const existing = await deviceForToken(db, input.userId, input.token);
  if (existing && input.token) {
    const device = await db.trustedDevice.update({
      where: { id: existing.id },
      data: { verifiedAt: now, lastUsedAt: now, label: input.label },
    });
    await audit.record(db as Prisma.TransactionClient, {
      actorUserId: input.userId,
      action: AuditAction.deviceTrusted,
      entityType: "trusted_device",
      entityId: device.id,
      diff: { renewed: true, pinSet },
      meta: input.meta ?? {},
    });
    return { token: input.token, device };
  }
  const token = newDeviceToken();
  const device = await db.trustedDevice.create({
    data: { userId: input.userId, tokenHash: hashDeviceToken(token), label: input.label, verifiedAt: now, lastUsedAt: now },
  });
  await audit.record(db as Prisma.TransactionClient, {
    actorUserId: input.userId,
    action: AuditAction.deviceTrusted,
    entityType: "trusted_device",
    entityId: device.id,
    diff: { label: input.label, pinSet },
    meta: input.meta ?? {},
  });
  return { token, device };
}

/** A full check on a device that is already trusted renews its trust, so the period starts again. */
export async function renewDevice(db: Db, userId: string, token: string | null | undefined, now = new Date()): Promise<void> {
  const device = await deviceForToken(db, userId, token);
  if (device) await db.trustedDevice.update({ where: { id: device.id }, data: { verifiedAt: now, lastUsedAt: now } });
}

export async function accountHasPin(db: Db, userId: string): Promise<boolean> {
  const user = await db.user.findUnique({ where: { id: userId }, select: { signingPinHash: true } });
  return Boolean(user?.signingPinHash);
}

async function storeAccountPin(db: Db, userId: string, pin: string): Promise<void> {
  await db.user.update({ where: { id: userId }, data: { signingPinHash: await hashPassword(pin), signingPinFailures: 0 } });
}

/**
 * The account PIN, accepted only on a current trusted device. Five wrong PINs in a row clear it
 * on every device: the person does a full check and sets a new one.
 */
export async function verifyDevicePin(db: Db, input: { userId: string; token: string | null | undefined; pin: string; now?: Date; meta?: Meta }): Promise<TrustedDevice> {
  const now = input.now ?? new Date();
  const device = await deviceForToken(db, input.userId, input.token);
  const policy = await devicePolicy(db, now);
  if (!device || !deviceIsCurrent(device, policy, now)) {
    throw new AppError("STEP_UP_FAILED", "Your PIN works only on a trusted device. Confirm another way and trust this one.", 400);
  }
  const user = await db.user.findUniqueOrThrow({ where: { id: input.userId }, select: { signingPinHash: true, signingPinFailures: true } });
  if (!user.signingPinHash) throw new AppError("STEP_UP_FAILED", "Your account has no PIN. Confirm another way and set one.", 400);
  if (await verifyPassword(user.signingPinHash, input.pin.trim())) {
    if (user.signingPinFailures > 0) await db.user.update({ where: { id: input.userId }, data: { signingPinFailures: 0 } });
    return db.trustedDevice.update({ where: { id: device.id }, data: { lastUsedAt: now } });
  }
  const failures = user.signingPinFailures + 1;
  if (failures >= PIN_MAX_FAILURES) {
    await db.user.update({ where: { id: input.userId }, data: { signingPinHash: null, signingPinFailures: 0 } });
    await audit.record(db as Prisma.TransactionClient, {
      actorUserId: input.userId,
      action: AuditAction.devicePinLocked,
      entityType: "user",
      entityId: input.userId,
      diff: { failures, deviceId: device.id },
      meta: input.meta ?? {},
    });
    throw new AppError("PIN_LOCKED", "Too many wrong PINs. Your PIN is cleared on every device: confirm another way and set a new one.", 400);
  }
  await db.user.update({ where: { id: input.userId }, data: { signingPinFailures: failures } });
  const left = PIN_MAX_FAILURES - failures;
  throw new AppError("STEP_UP_FAILED", `That PIN is not right. ${left} ${left === 1 ? "try" : "tries"} left.`, 400);
}

/** Set or change the account PIN. The caller makes sure the person confirmed it is them just now. */
export async function setAccountPin(db: Db, input: { userId: string; pin: string; meta?: Meta }): Promise<void> {
  const problem = pinProblem(input.pin);
  if (problem) throw new AppError("INVALID", problem, 400);
  await storeAccountPin(db, input.userId, input.pin);
  await audit.record(db as Prisma.TransactionClient, {
    actorUserId: input.userId,
    action: AuditAction.devicePinSet,
    entityType: "user",
    entityId: input.userId,
    diff: {},
    meta: input.meta ?? {},
  });
}

export async function revokeDevice(db: Db, input: { userId: string; deviceId: string; meta?: Meta }): Promise<void> {
  const device = await db.trustedDevice.findUnique({ where: { id: input.deviceId } });
  if (!device || device.userId !== input.userId || device.revokedAt) throw new AppError("NOT_FOUND", "That device was not found.", 404);
  await db.trustedDevice.update({ where: { id: device.id }, data: { revokedAt: new Date() } });
  await audit.record(db as Prisma.TransactionClient, {
    actorUserId: input.userId,
    action: AuditAction.deviceRevoked,
    entityType: "trusted_device",
    entityId: device.id,
    diff: { label: device.label },
    meta: input.meta ?? {},
  });
}

/** A short name for a browser from its user agent, such as "Chrome on Android". */
export function deviceLabel(userAgent: string | null | undefined): string {
  const ua = userAgent ?? "";
  const browser = /Edg\//.test(ua)
    ? "Edge"
    : /OPR\/|Opera/.test(ua)
      ? "Opera"
      : /SamsungBrowser/.test(ua)
        ? "Samsung Internet"
        : /Firefox\//.test(ua)
          ? "Firefox"
          : /Chrome\//.test(ua)
            ? "Chrome"
            : /Safari\//.test(ua)
              ? "Safari"
              : "Browser";
  const system = /Android/.test(ua)
    ? "Android"
    : /iPhone|iPad|iPod/.test(ua)
      ? "iPhone or iPad"
      : /Windows/.test(ua)
        ? "Windows"
        : /Mac OS X|Macintosh/.test(ua)
          ? "Mac"
          : /Linux/.test(ua)
            ? "Linux"
            : "this device";
  return `${browser} on ${system}`;
}
