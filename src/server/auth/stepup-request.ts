import "server-only";
import { createHash } from "node:crypto";
import { cookies, headers } from "next/headers";
import { z } from "zod";
import type { AuthenticationResponseJSON } from "@simplewebauthn/server";
import { auditRequestMeta } from "@/server/audit";
import { deviceForToken, deviceLabel, trustDevice } from "@/server/auth/device";
import type { RelyingParty } from "@/server/auth/passkeys";
import { openSecret, sealSecret } from "@/server/auth/totp";
import { prisma } from "@/server/db";
import { AppError } from "@/server/errors";
import { confirmSigningStepUp, type StepUpMethod } from "@/server/stepup";

/**
 * The shared trusted-device cookie from before tokens were kept per account. Still read, so a
 * device trusted then stays trusted, but never written: one browser used by two accounts would
 * overwrite one account's token with the other's.
 */
const LEGACY_DEVICE_COOKIE = "recdms_device";
const DEVICE_MAX_AGE = 400 * 24 * 60 * 60;
/** The open passkey challenge, sealed, for five minutes. */
const CHALLENGE_COOKIE = "recdms_webauthn";
const CHALLENGE_MAX_AGE = 5 * 60;

function cookieOptions(maxAge: number) {
  return { httpOnly: true, sameSite: "lax" as const, secure: process.env.NODE_ENV === "production", path: "/", maxAge };
}

/** The trusted-device token for one account, httpOnly so page scripts never see it. */
export function deviceCookieName(userId: string): string {
  return `recdms_device_${createHash("sha256").update(userId).digest("hex").slice(0, 16)}`;
}

/** This account's device token in a cookie jar; the legacy shared cookie when it has none yet. */
export function deviceTokenIn(jar: { get(name: string): { value: string } | undefined }, userId: string): string | null {
  return jar.get(deviceCookieName(userId))?.value ?? jar.get(LEGACY_DEVICE_COOKIE)?.value ?? null;
}

export async function readDeviceToken(userId: string): Promise<string | null> {
  return deviceTokenIn(await cookies(), userId);
}

export async function writeDeviceToken(userId: string, token: string): Promise<void> {
  const jar = await cookies();
  jar.set(deviceCookieName(userId), token, cookieOptions(DEVICE_MAX_AGE));
  if (jar.get(LEGACY_DEVICE_COOKIE)?.value === token) jar.delete(LEGACY_DEVICE_COOKIE);
}

/** Forget this account's token here, whether it sits in its own cookie or the legacy one. */
export async function clearDeviceToken(userId: string): Promise<void> {
  const jar = await cookies();
  const token = deviceTokenIn(jar, userId);
  jar.delete(deviceCookieName(userId));
  if (token && jar.get(LEGACY_DEVICE_COOKIE)?.value === token) jar.delete(LEGACY_DEVICE_COOKIE);
}

export async function requestDeviceLabel(): Promise<string> {
  return deviceLabel((await headers()).get("user-agent"));
}

/** Passkeys belong to the host the page is on, so previews and production each keep their own. */
export async function relyingParty(): Promise<RelyingParty> {
  const list = await headers();
  const host = (list.get("x-forwarded-host") ?? list.get("host") ?? "").split(",")[0]!.trim();
  if (!host) throw new AppError("PASSKEY_FAILED", "Passkeys are not available here.", 400);
  const local = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host);
  const proto = (list.get("x-forwarded-proto") ?? (local ? "http" : "https")).split(",")[0]!.trim();
  return { rpID: host.replace(/:\d+$/, ""), origin: `${proto}://${host}` };
}

type ChallengePurpose = "register" | "confirm" | "sign-in";

export async function saveChallenge(purpose: ChallengePurpose, challenge: string, userId: string | null): Promise<void> {
  const sealed = sealSecret(JSON.stringify({ purpose, challenge, userId, exp: Date.now() + CHALLENGE_MAX_AGE * 1000 }));
  (await cookies()).set(CHALLENGE_COOKIE, sealed, cookieOptions(CHALLENGE_MAX_AGE));
}

/** The challenge for this purpose and person, used once. */
export async function takeChallenge(purpose: ChallengePurpose, userId: string | null): Promise<string> {
  const jar = await cookies();
  const sealed = jar.get(CHALLENGE_COOKIE)?.value;
  jar.delete(CHALLENGE_COOKIE);
  const opened = sealed ? openSecret(sealed) : null;
  let parsed: { purpose?: string; challenge?: string; userId?: string | null; exp?: number } | null = null;
  try {
    parsed = opened ? JSON.parse(opened) : null;
  } catch {
    parsed = null;
  }
  if (!parsed?.challenge || parsed.purpose !== purpose || (parsed.userId ?? null) !== userId || (parsed.exp ?? 0) < Date.now()) {
    throw new AppError("PASSKEY_FAILED", "The passkey request expired. Try again.", 400);
  }
  return parsed.challenge;
}

/** The ways to confirm, as a form or an action sends them. */
export const stepUpFieldsSchema = z.object({
  password: z.string().max(256).optional(),
  code: z.string().max(16).optional(),
  totp: z.string().max(16).optional(),
  pin: z.string().max(16).optional(),
  /** A passkey answer, as JSON from the browser. */
  passkey: z.string().max(16_000).optional(),
  /** Trust this device after the check. */
  trust: z.boolean().optional(),
  /** The PIN for the device being trusted. */
  trustPin: z.string().max(16).optional(),
});
export type StepUpFields = z.infer<typeof stepUpFieldsSchema>;

export function stepUpFieldsFromForm(formData: FormData): StepUpFields {
  const text = (name: string) => String(formData.get(name) ?? "").trim() || undefined;
  return {
    password: text("password"),
    code: text("code"),
    totp: text("totp"),
    pin: text("pin"),
    passkey: text("passkey"),
    trust: formData.get("trust") === "on" || formData.get("trust") === "true",
    trustPin: text("trustPin"),
  };
}

/** True when the person sent a way to confirm, so the action should check it. */
export function hasStepUpCredentials(fields: StepUpFields, hasPassword: boolean): boolean {
  return Boolean(fields.pin || fields.passkey || fields.totp || (hasPassword ? fields.password : fields.code));
}

/**
 * Confirms it is the person, reading the device and passkey cookies of this request and setting
 * the device cookie when they chose to trust it.
 */
export async function confirmStepUpForRequest(userId: string, fields: StepUpFields): Promise<{ method: StepUpMethod }> {
  const deviceToken = await readDeviceToken(userId);
  const meta = await auditRequestMeta({});
  let passkey: { response: AuthenticationResponseJSON; challenge: string; rp: RelyingParty } | undefined;
  if (fields.passkey) {
    let response: AuthenticationResponseJSON;
    try {
      response = JSON.parse(fields.passkey) as AuthenticationResponseJSON;
    } catch {
      throw new AppError("PASSKEY_FAILED", "The passkey answer could not be read.", 400);
    }
    passkey = { response, challenge: await takeChallenge("confirm", userId), rp: await relyingParty() };
  }
  const result = await confirmSigningStepUp({
    userId,
    password: fields.password,
    code: fields.code,
    totp: fields.totp,
    pin: fields.pin,
    passkey,
    deviceToken,
    trust: fields.trust ? { label: await requestDeviceLabel(), pin: fields.trustPin ?? null } : null,
    meta,
  });
  if (result.deviceToken) await writeDeviceToken(userId, result.deviceToken);
  return { method: result.method };
}

/** After a full check at sign-in: trust this device when asked, else renew it if it was trusted. */
export async function trustAfterFullCheck(userId: string, trust: boolean): Promise<void> {
  const token = await readDeviceToken(userId);
  if (trust) {
    const meta = await auditRequestMeta({});
    const label = await requestDeviceLabel();
    const trusted = await prisma.$transaction((tx) => trustDevice(tx, { userId, token, label, meta }));
    await writeDeviceToken(userId, trusted.token);
    return;
  }
  const device = await deviceForToken(prisma, userId, token);
  if (device) await prisma.trustedDevice.update({ where: { id: device.id }, data: { verifiedAt: new Date(), lastUsedAt: new Date() } });
}
