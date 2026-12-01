"use server";

import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { signTotpCookie } from "@/lib/totp-cookie";
import { z } from "zod";
import { AuditAction } from "@/lib/audit-log";
import { knownRoleView } from "@/lib/role-view";
import { postSignInPath, SUSPENDED_SIGN_IN_MESSAGE } from "@/lib/auth-redirect";
import { env } from "@/lib/env";
import { normalizeEmail } from "@/lib/email";
import { codeSchema, emailOnlySchema, signInSchema, signUpSchema } from "@/lib/auth-schemas";
import { prisma } from "@/server/db";
import { audit, auditRequestMeta, diffOf } from "@/server/audit";
import { actionError, isNextRedirect, type ActionState } from "@/server/action-state";
import { authorize } from "@/server/authz";
import { assertMayMergeAccounts } from "@/server/users/roles";
import { issueEmailCode, verifyEmailCode } from "@/server/auth/codes";
import { writeLinkIntent } from "@/server/auth/link-intent";
import { removeSignInMethod, setContactEmail, setPassword, startEmailLink } from "@/server/auth/linking";
import { completeSelfMerge, confirmMergeStepUp, mergeAsAdmin } from "@/server/auth/merge";
import { assertPasswordAcceptable, hashPassword, verifyPassword } from "@/server/auth/passwords";
import { authenticatePassword, confirmRegistration, startRegistration } from "@/server/auth/register";
import { signIn, signOut } from "@/server/auth";
import { redirectToStartPage } from "@/server/auth/gate";
import { setStartRole, startRoleOf } from "@/server/auth/start-role";
import { ensureVerifiedEmail } from "@/server/auth/users";
import { AppError } from "@/server/errors";
import { requireUser } from "@/server/session";
import { studySelectionFromForm } from "@/lib/protocols/catalog";
import { createProtocolForUser } from "@/server/protocols/affiliation";
import { affiliationFromForm, savePersonProfile } from "@/server/profiles/profile";

function optionalCount(value: FormDataEntryValue | null, label: string): number | null {
  const text = String(value ?? "").trim();
  if (!text) return null;
  if (!/^\d+$/.test(text)) throw new AppError("INVALID", `Enter a whole number for ${label}.`, 400);
  return Number(text);
}

function afterSignIn(formData: FormData): string {
  return postSignInPath(String(formData.get("callbackUrl") ?? ""));
}

function isAuthErrorRedirect(value: unknown): value is string {
  return typeof value === "string" && authErrorPath(value).startsWith("/sign-in?") && authErrorPath(value).includes("error=");
}

function authErrorPath(value: string): string {
  if (value.startsWith("/")) return value;
  try {
    const url = new URL(value);
    return `${url.pathname}${url.search}`;
  } catch {
    return "/sign-in";
  }
}

export async function signOutAction() {
  await signOut({ redirectTo: "/sign-in" });
}

/**
 * Sign in with a passkey (fingerprint, face or screen lock). A passkey is a strong check on its
 * own, so the post-sign-in authenticator check is passed too.
 */
export async function signInWithPasskeyAction(response: string, callbackUrl: string): Promise<{ ok: false; error: string }> {
  try {
    const landed = await signIn("passkey", { response, redirect: false, redirectTo: "/app" });
    if (isAuthErrorRedirect(landed)) return { ok: false, error: "That passkey did not sign you in. Try again or use another way." };
    const credentialId = z.object({ id: z.string().min(1) }).parse(JSON.parse(response)).id;
    const key = await prisma.passkey.findUnique({ where: { credentialId }, select: { userId: true } });
    if (!key) return { ok: false, error: "That passkey is not on any account." };
    (await cookies()).set("recdms_totp", await signTotpCookie(key.userId, env.AUTH_SECRET), {
      httpOnly: true,
      sameSite: "lax",
      secure: process.env.NODE_ENV === "production",
      path: "/",
      maxAge: 12 * 60 * 60,
    });
    await redirectToStartPage(callbackUrl, await startRoleOf(key.userId));
    return { ok: false, error: "Signed in." };
  } catch (error) {
    if (isNextRedirect(error)) throw error;
    return { ok: false, error: "That passkey did not sign you in. Try again or use another way." };
  }
}

export async function signInWithGoogle(_prev: ActionState, formData: FormData): Promise<ActionState> {
  void _prev;
  try {
    if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) {
      return { ok: false, error: "Google sign-in is not configured." };
    }
    // Any Google account: USC, another organization's Google Workspace, or a personal account.
    // Accounts outside the auto-approve domains wait for approval (auth.autoApproveDomains).
    await signIn("google", { redirectTo: afterSignIn(formData) });
    return null;
  } catch (error) {
    return actionError(error, "Google sign-in did not complete.");
  }
}

export async function signInWithPassword(_prev: ActionState, formData: FormData): Promise<ActionState> {
  const parsed = signInSchema.safeParse({
    email: formData.get("email"),
    password: formData.get("password"),
  });
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues[0]?.message ?? "Enter your email and password." };
  }
  try {
    const landed = await signIn("credentials", {
      email: parsed.data.email,
      password: parsed.data.password,
      redirect: false,
      redirectTo: "/app",
    });
    if (isAuthErrorRedirect(landed)) redirect(authErrorPath(landed));
    const row = await prisma.userEmail.findUnique({
      where: { email: normalizeEmail(parsed.data.email) },
      select: { defaultView: true, userId: true },
    });
    const startView = row?.defaultView ?? (row ? await startRoleOf(row.userId) : null);
    await redirectToStartPage(String(formData.get("callbackUrl") ?? ""), startView);
    return null;
  } catch (error) {
    if (isNextRedirect(error)) throw error;
    try {
      await authenticatePassword(parsed.data.email, parsed.data.password);
    } catch (inner) {
      const state = actionError(inner, SUSPENDED_SIGN_IN_MESSAGE);
      if (state?.error === SUSPENDED_SIGN_IN_MESSAGE) return state;
    }
    return { ok: false, error: "That email and password don't match. Try again or use a sign-in link." };
  }
}

export async function sendMagicLink(_prev: ActionState, formData: FormData): Promise<ActionState> {
  try {
    const parsed = emailOnlySchema.parse({ email: formData.get("email") });
    await signIn("nodemailer", { email: parsed.email, redirectTo: afterSignIn(formData) });
    return null;
  } catch (error) {
    return actionError(error, "The sign-in link could not be sent.");
  }
}

export async function signUpAction(_prev: ActionState, formData: FormData): Promise<ActionState> {
  try {
    const titleChoice = String(formData.get("title") ?? "");
    const suffixChoice = String(formData.get("suffix") ?? "");
    const parsed = signUpSchema.parse({
      firstName: formData.get("firstName"),
      middleName: formData.get("middleName") ?? "",
      familyName: formData.get("familyName"),
      title: titleChoice === "other" ? formData.get("titleOther") : titleChoice,
      suffix: suffixChoice === "other" ? formData.get("suffixOther") : suffixChoice,
      credentials: formData.get("credentials") ?? "",
      email: formData.get("email"),
      password: formData.get("password"),
    });
    const result = await startRegistration(parsed);
    redirect(`/verify?email=${encodeURIComponent(result.email)}`);
  } catch (error) {
    return actionError(error, "The account could not be created.");
  }
}

export async function verifyEmailAction(_prev: ActionState, formData: FormData): Promise<ActionState> {
  try {
    const parsed = codeSchema.parse({ email: formData.get("email"), code: formData.get("code") });
    await confirmRegistration(parsed.email, parsed.code);
    redirect("/sign-in?verified=1");
  } catch (error) {
    return actionError(error, "That code could not be confirmed.");
  }
}

export async function linkGoogleAction(_prev: ActionState, _formData: FormData): Promise<ActionState> {
  void _prev;
  void _formData;
  try {
    const user = await requireUser();
    if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) {
      return { ok: false, error: "Google sign-in is not configured." };
    }
    await writeLinkIntent(user.id);
    await signIn("google", { redirectTo: "/app/account/sign-in-methods" });
    return null;
  } catch (error) {
    return actionError(error, "Google could not be linked.");
  }
}

export async function addEmailAction(_prev: ActionState, formData: FormData): Promise<ActionState> {
  try {
    const user = await requireUser();
    const parsed = emailOnlySchema.parse({ email: formData.get("email") });
    const result = await startEmailLink(user.id, parsed.email);
    if (result.mergeSessionId) redirect(`/app/account/merge/${result.mergeSessionId}`);
    await issueEmailCode({ email: parsed.email, purpose: "LINK_EMAIL", userId: user.id });
    redirect(`/app/account/sign-in-methods?pending=${encodeURIComponent(normalizeEmail(parsed.email))}`);
  } catch (error) {
    return actionError(error, "That email could not be added.");
  }
}

export async function confirmEmailAction(_prev: ActionState, formData: FormData): Promise<ActionState> {
  try {
    const user = await requireUser();
    const parsed = codeSchema.parse({ email: formData.get("email"), code: formData.get("code") });
    await verifyEmailCode({ email: parsed.email, purpose: "LINK_EMAIL", code: parsed.code });
    const meta = await auditRequestMeta();
    await prisma.$transaction(async (tx) => {
      const row = await ensureVerifiedEmail(user.id, parsed.email, tx);
      await audit.record(tx, {
        actorUserId: user.id,
        action: AuditAction.identityLinked,
        entityType: "user_email",
        entityId: row.id,
        diff: diffOf({}, { email: normalizeEmail(parsed.email) }),
        meta,
      });
    });
    redirect("/app/account/sign-in-methods");
  } catch (error) {
    return actionError(error, "That code could not be confirmed.");
  }
}

export async function setPasswordAction(_prev: ActionState, formData: FormData): Promise<ActionState> {
  try {
    const user = await requireUser();
    const password = String(formData.get("password") ?? "");
    const current = String(formData.get("currentPassword") ?? "");
    if (user.passwordHash) {
      const matches = current ? await verifyPassword(user.passwordHash, current) : false;
      if (!matches) return { ok: false, error: "The current password is not right." };
    }
    assertPasswordAcceptable(password, [user.firstName, user.familyName, user.email ?? ""]);
    await setPassword(user.id, await hashPassword(password));
    redirect("/app/account/sign-in-methods");
  } catch (error) {
    return actionError(error, "The password could not be saved.");
  }
}

export async function removeMethodAction(formData: FormData) {
  const user = await requireUser();
  const kind = String(formData.get("kind") ?? "");
  try {
    if (kind === "password") await removeSignInMethod(user.id, { kind: "password" });
    if (kind === "oauth") {
      await removeSignInMethod(user.id, { kind: "oauth", accountId: String(formData.get("accountId") ?? "") });
    }
    if (kind === "email") {
      await removeSignInMethod(user.id, { kind: "email", emailId: String(formData.get("emailId") ?? "") });
    }
  } catch (error) {
    const state = actionError(error, "That method could not be removed.");
    redirect(`/app/account/sign-in-methods?error=${encodeURIComponent(state?.error ?? "")}`);
  }
  redirect("/app/account/sign-in-methods");
}

export async function setContactAction(formData: FormData) {
  const user = await requireUser();
  try {
    await setContactEmail(user.id, String(formData.get("emailId") ?? ""));
  } catch (error) {
    const state = actionError(error, "The contact email could not be changed.");
    redirect(`/app/account/sign-in-methods?error=${encodeURIComponent(state?.error ?? "")}`);
  }
  redirect("/app/account/sign-in-methods");
}

export async function sendStepUpAction(formData: FormData) {
  const user = await requireUser();
  const sessionId = String(formData.get("sessionId") ?? "");
  const side = String(formData.get("side") ?? "");
  const session = await prisma.mergeSession.findUnique({ where: { id: sessionId } });
  if (!session || session.primaryUserId !== user.id) redirect("/app/account/sign-in-methods");
  const userId = side === "secondary" ? session.secondaryUserId : session.primaryUserId;
  const email = await prisma.userEmail.findFirst({
    where: { userId, verifiedAt: { not: null } },
    orderBy: { isContact: "desc" },
  });
  if (!email) redirect(`/app/account/merge/${sessionId}?error=missing-email`);
  await issueEmailCode({ email: email.email, purpose: "STEP_UP", userId });
  redirect(`/app/account/merge/${sessionId}?sent=${side}`);
}

export async function confirmStepUpAction(_prev: ActionState, formData: FormData): Promise<ActionState> {
  try {
    const user = await requireUser();
    const side = formData.get("side") === "secondary" ? "secondary" : "primary";
    await confirmMergeStepUp({
      sessionId: String(formData.get("sessionId") ?? ""),
      actorUserId: user.id,
      side,
      password: String(formData.get("password") ?? "") || undefined,
      code: String(formData.get("code") ?? "") || undefined,
      email: String(formData.get("email") ?? "") || undefined,
    });
    redirect(`/app/account/merge/${String(formData.get("sessionId") ?? "")}`);
  } catch (error) {
    return actionError(error, "That confirmation was not accepted.");
  }
}

export async function completeMergeAction(_prev: ActionState, formData: FormData): Promise<ActionState> {
  try {
    const user = await requireUser();
    await completeSelfMerge(user.id, String(formData.get("sessionId") ?? ""));
    redirect("/app/account/sign-in-methods?merged=1");
  } catch (error) {
    return actionError(error, "The accounts could not be merged.");
  }
}

export async function adminMergeAction(_prev: ActionState, formData: FormData): Promise<ActionState> {
  try {
    const actor = await requireUser();
    await authorize(actor, "users.manage");
    const first = String(formData.get("firstUserId") ?? "");
    const second = String(formData.get("secondUserId") ?? "");
    const keep = String(formData.get("keep") ?? "first");
    const primaryUserId = keep === "second" ? second : first;
    const secondaryUserId = primaryUserId === first ? second : first;
    await assertMayMergeAccounts(actor.id, [primaryUserId, secondaryUserId]);
    await mergeAsAdmin(actor.id, primaryUserId, secondaryUserId);
    redirect("/admin/users/merge?merged=1");
  } catch (error) {
    return actionError(error, "The accounts could not be merged.");
  }
}

export async function createProtocolAction(_prev: ActionState, formData: FormData): Promise<ActionState> {
  try {
    const user = await requireUser();
    const resolved = await affiliationFromForm(formData);
    if (resolved.draft && formData.get("saveToProfile") === "yes") {
      await savePersonProfile(user.id, resolved.draft);
    }
    const title = z.string().trim().min(1, "Enter the protocol title.").max(300).parse(formData.get("title"));
    const disciplineId = z.string().uuid("Choose a discipline.").parse(formData.get("disciplineId"));
    const institution = z.string().trim().min(1, "Enter the institution.").max(160).parse(formData.get("institution"));
    const study = studySelectionFromForm(formData);
    const created = await createProtocolForUser(user.id, {
      title,
      affiliation: resolved.affiliation,
      disciplineId,
      institution,
      institutionAddress: String(formData.get("institutionAddress") ?? ""),
      researchType: study.researchType,
      researchTypeCodes: study.researchTypeCodes,
      researchTypeOther: study.researchTypeOther,
      durationMonths: optionalCount(formData.get("durationMonths"), "duration"),
      expectedParticipants: optionalCount(formData.get("expectedParticipants"), "expected participants"),
      studySite: String(formData.get("studySite") ?? ""),
      fundingSources: study.fundingSources,
      contactNumber: String(formData.get("contactNumber") ?? "") || null,
    });
    redirect(`/app/protocols/${created.protocol.id}`);
  } catch (error) {
    return actionError(error, "The protocol could not be created.");
  }
}

export type StartRoleState = { ok: true; saved: string } | { ok: false; error: string } | null;

/** Saves the role the app opens in after each sign-in. "last" keeps the role used last time. */
export async function saveStartRoleAction(_prev: StartRoleState, formData: FormData): Promise<StartRoleState> {
  try {
    const user = await requireUser();
    const raw = String(formData.get("startRole") ?? "");
    const view = raw === "last" ? null : knownRoleView(raw);
    if (raw !== "last" && !view) throw new AppError("INVALID", "Choose a role.", 400);
    await setStartRole(user.id, view);
    return { ok: true, saved: view ?? "last" };
  } catch (error) {
    return actionError(error, "Your start role could not be saved. Try again.");
  }
}
