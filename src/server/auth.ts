import "server-only";
import { headers } from "next/headers";
import NextAuth from "next-auth";
import Credentials from "next-auth/providers/credentials";
import type { AuthenticationResponseJSON } from "@simplewebauthn/server";
import Google from "next-auth/providers/google";
import Nodemailer from "next-auth/providers/nodemailer";
import { normalizeEmail } from "@/lib/email";
import { MAGIC_LINK_TTL_SECONDS, magicLinkLifetime } from "@/lib/magic-link";
import { env } from "@/lib/env";
import { AuditAction } from "@/lib/audit-log";
import { prisma } from "@/server/db";
import { smtpOptions } from "@/server/mail/smtp";
import { audit, auditRequestMeta, diffOf, recordAudit } from "@/server/audit";
import { AppError } from "@/server/errors";
import { createRecAdapter } from "@/server/auth/adapter";
import { defaultMailer } from "@/server/auth/mailer";
import { authConfig } from "@/server/auth.config";
import { clearLinkIntent, readLinkIntent } from "@/server/auth/link-intent";
import { claimUnlinkedProviderAccount, findOrStartSelfMerge } from "@/server/auth/linking";
import { clientIp, rateLimiter, SIGN_IN_LIMIT } from "@/server/auth/rate-limit";
import { verifyPasskey } from "@/server/auth/passkeys";
import { authenticatePassword } from "@/server/auth/register";
import { relyingParty, takeChallenge } from "@/server/auth/stepup-request";
import { ensureVerifiedEmail } from "@/server/auth/users";
import { isCommitteeStaff } from "@/server/authz/staff";

async function profileEmail(profile: unknown, fallback?: string | null): Promise<string | null> {
  if (profile && typeof profile === "object" && "email" in profile && typeof profile.email === "string") {
    return profile.email;
  }
  return fallback ?? null;
}

export const { handlers, auth, signIn, signOut } = NextAuth({
  ...authConfig,
  adapter: createRecAdapter(),
  providers: [
    ...(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET
      ? [
          Google({
            clientId: env.GOOGLE_CLIENT_ID,
            clientSecret: env.GOOGLE_CLIENT_SECRET,
            authorization: { params: { prompt: "select_account" } },
          }),
        ]
      : []),
    Nodemailer({
      // Auth.js requires `server`, but the link goes out through defaultMailer so MAIL_DRIVER applies.
      server: smtpOptions(),
      from: env.EMAIL_FROM,
      maxAge: MAGIC_LINK_TTL_SECONDS,
      async sendVerificationRequest({ identifier, url }) {
        await defaultMailer().send({
          to: identifier,
          subject: "Sign in to REC-DMS",
          text: `Use this link to sign in to REC-DMS:\n\n${url}\n\nIt works once and expires in ${magicLinkLifetime()}. If you did not ask for it, you can ignore this message.`,
        });
      },
    }),
    Credentials({
      credentials: {
        email: { label: "Email", type: "email" },
        password: { label: "Password", type: "password" },
      },
      async authorize(credentials, request) {
        const headerList = new Headers(request?.headers);
        const email = normalizeEmail(String(credentials?.email ?? ""));
        const failed = (reason: string) =>
          recordAudit(
            {
              action: AuditAction.signInFailed,
              entityType: "user",
              entityId: email || "unknown",
              meta: { reason, email },
            },
            headerList,
          );
        const hit = await rateLimiter.hit(`signin:${clientIp(headerList)}`, SIGN_IN_LIMIT.limit, SIGN_IN_LIMIT.windowMs);
        if (!hit.ok) {
          await failed("rate_limited");
          return null;
        }
        try {
          const user = await authenticatePassword(email, String(credentials?.password ?? ""));
          if (!user) {
            await failed("invalid_credentials");
            return null;
          }
          return { id: user.id, email: user.email ?? undefined };
        } catch (error) {
          if (error instanceof AppError && error.code === "SUSPENDED") {
            await failed("suspended");
            return null;
          }
          throw error;
        }
      },
    }),
    // Sign in with a passkey: the browser's answer to the challenge kept in a sealed cookie.
    Credentials({
      id: "passkey",
      name: "Passkey",
      credentials: { response: { type: "text" } },
      async authorize(credentials, request) {
        const headerList = new Headers(request?.headers);
        const hit = await rateLimiter.hit(`signin:${clientIp(headerList)}`, SIGN_IN_LIMIT.limit, SIGN_IN_LIMIT.windowMs);
        if (!hit.ok) return null;
        try {
          const response = JSON.parse(String(credentials?.response ?? "")) as AuthenticationResponseJSON;
          const { userId } = await verifyPasskey(prisma, {
            rp: await relyingParty(),
            challenge: await takeChallenge("sign-in", null),
            response,
          });
          const user = await prisma.user.findUnique({ where: { id: userId } });
          if (!user || user.status === "SUSPENDED" || user.status === "MERGED" || user.mergedIntoId) return null;
          return { id: user.id, email: user.email ?? undefined };
        } catch (error) {
          await recordAudit(
            { action: AuditAction.signInFailed, entityType: "user", entityId: "passkey", meta: { reason: error instanceof Error ? error.message : "passkey" } },
            headerList,
          );
          return null;
        }
      },
    }),
  ],
  callbacks: {
    ...authConfig.callbacks,
    async jwt({ token, user, account }) {
      const userId = user?.id ?? (typeof token.userId === "string" ? token.userId : undefined) ?? token.sub;
      if (userId) {
        token.sub = String(userId);
        token.userId = String(userId);
      }
      if (user) {
        const signedInEmail = typeof user.email === "string" ? normalizeEmail(user.email) : null;
        let view: string | null = null;
        if (account && account.provider !== "credentials" && account.provider !== "passkey" && account.providerAccountId) {
          const linked = await prisma.account.findUnique({
            where: {
              provider_providerAccountId: {
                provider: account.provider,
                providerAccountId: account.providerAccountId,
              },
            },
            select: { defaultView: true, email: true },
          });
          view = linked?.defaultView ?? null;
          if (!view && linked?.email) {
            const emailRow = await prisma.userEmail.findUnique({
              where: { email: normalizeEmail(linked.email) },
              select: { defaultView: true },
            });
            view = emailRow?.defaultView ?? null;
          }
        }
        if (!view && signedInEmail) {
          const emailRow = await prisma.userEmail.findUnique({
            where: { email: signedInEmail },
            select: { defaultView: true },
          });
          view = emailRow?.defaultView ?? null;
        }
        if (!view && userId) {
          // An email or Google account added after the start role was chosen still follows it.
          const anyRow = await prisma.userEmail.findFirst({
            where: { userId: String(userId), defaultView: { not: null } },
            orderBy: [{ isPrimary: "desc" }, { createdAt: "asc" }],
            select: { defaultView: true },
          });
          view = anyRow?.defaultView ?? null;
        }
        token.identityDefaultView = view;
      }
      if (userId) {
        try {
          const row = await prisma.user.findUnique({
            where: { id: String(userId) },
            select: { status: true, mergedIntoId: true, totpEnabledAt: true },
          });
          token.status = !row || row.mergedIntoId ? "MERGED" : row.status;
          token.needsTotp = Boolean(row?.totpEnabledAt) || (await isCommitteeStaff(String(userId)));
        } catch (error) {
          // A busy or unreachable database must not end the session: Auth.js treats a throw here
          // as a broken token and clears the cookie (or, while a page renders, fails the page).
          // Keep the status from the last good check; a sign-in without one still fails.
          if (user || typeof token.status !== "string") throw error;
          console.warn("[auth] status refresh failed; keeping the last known status", error);
        }
      }
      return token;
    },
    async signIn({ user, account, profile, email }) {
      if (account?.provider !== "credentials" && account?.provider !== "passkey") {
        const headerList = await headers();
        const hit = await rateLimiter.hit(
          `signin:${clientIp(headerList)}`,
          SIGN_IN_LIMIT.limit,
          SIGN_IN_LIMIT.windowMs,
        );
        if (!hit.ok) return "/sign-in?error=RateLimited";
      }

      if (email?.verificationRequest) {
        const existing = user.email
          ? await prisma.userEmail.findFirst({
              where: {
                email: normalizeEmail(user.email),
                verifiedAt: { not: null },
                user: { status: { notIn: ["MERGED", "SUSPENDED"] }, mergedIntoId: null },
              },
            })
          : null;
        return existing ? true : "/sign-in?sent=1";
      }

      const intent = await readLinkIntent();
      if (intent && account && account.provider !== "credentials" && account.provider !== "passkey") {
        const owner = await prisma.account.findUnique({
          where: {
            provider_providerAccountId: {
              provider: account.provider,
              providerAccountId: account.providerAccountId,
            },
          },
        });
        const sharedEmail = await profileEmail(profile, user.email);
        const emailOwner = sharedEmail
          ? await prisma.userEmail.findUnique({ where: { email: normalizeEmail(sharedEmail) } })
          : null;
        const otherUserId =
          owner && owner.userId !== intent.userId
            ? owner.userId
            : emailOwner && emailOwner.userId !== intent.userId
              ? emailOwner.userId
              : null;
        if (otherUserId) {
          const session = await findOrStartSelfMerge(intent.userId, otherUserId);
          await clearLinkIntent();
          return `/app/account/merge/${session.id}`;
        }
        return true;
      }

      if (account && account.type === "oidc" && account.provider === "google") {
        const verified = Boolean(
          profile && typeof profile === "object" && "email_verified" in profile && profile.email_verified === true,
        );
        const claimedId = await claimUnlinkedProviderAccount({
          provider: account.provider,
          providerAccountId: account.providerAccountId,
          email: await profileEmail(profile, user.email),
          emailVerified: verified,
          type: account.type,
        });
        if (claimedId) user.id = claimedId;
      }

      if (user.id) {
        const row = await prisma.user.findUnique({ where: { id: user.id } });
        if (row?.status === "SUSPENDED") {
          await recordAudit({
            actorUserId: user.id,
            action: AuditAction.signInFailed,
            entityType: "user",
            entityId: user.id,
            meta: { reason: "suspended" },
          });
          return "/sign-in?error=Suspended";
        }
        if (row && (row.status === "MERGED" || row.mergedIntoId)) {
          await recordAudit({
            actorUserId: user.id,
            action: AuditAction.signInFailed,
            entityType: "user",
            entityId: user.id,
            meta: { reason: "merged" },
          });
          return "/sign-in?error=AccessDenied";
        }
      }
      return true;
    },
  },
  events: {
    async signIn({ user, account }) {
      if (!user.id) return;
      await recordAudit({
        actorUserId: user.id,
        action: AuditAction.signIn,
        entityType: "user",
        entityId: user.id,
        meta: { provider: account?.provider ?? "credentials" },
      });
    },
    async signOut(message) {
      const token = message && "token" in message ? message.token : null;
      const userId =
        token && typeof token.userId === "string"
          ? token.userId
          : token && typeof token.sub === "string"
            ? token.sub
            : null;
      if (!userId) return;
      await recordAudit({
        actorUserId: userId,
        action: AuditAction.signOut,
        entityType: "user",
        entityId: userId,
      });
    },
    async linkAccount({ user, account, profile }) {
      const email = await profileEmail(profile, user.email);
      if (!user.id || !email) return;
      const normalized = normalizeEmail(email);
      const meta = await auditRequestMeta({ provider: account.provider, email: normalized });
      await prisma.$transaction(async (tx) => {
        await ensureVerifiedEmail(user.id!, normalized, tx);
        const linked = await tx.account.update({
          where: {
            provider_providerAccountId: {
              provider: account.provider,
              providerAccountId: account.providerAccountId,
            },
          },
          data: { email: normalized },
        });
        await audit.record(tx, {
          actorUserId: user.id,
          action: AuditAction.identityLinked,
          entityType: "account",
          entityId: linked.id,
          diff: diffOf({}, { provider: account.provider, email: normalized }),
          meta,
        });
      });
      await clearLinkIntent();
    },
  },
});
