import { cookies, headers } from "next/headers";
import Link from "next/link";
import { Clock } from "lucide-react";
import { profileGaps } from "@/lib/profile";
import { getPersonProfile } from "@/server/profiles/profile";
import { Icon } from "@/components/icons";
import { TotpGate } from "@/components/auth/totp-gate";
import { AppShell } from "@/components/shell/app-shell";
import { EMPTY_NAV_CAPABILITIES, ROLE_LABEL, type NavCapabilities } from "@/components/shell/nav";
import { PagePlaceholder } from "@/components/shell/page-placeholder";
import { redirect } from "next/navigation";
import { TOTP_PATH, totpCheckPending, totpNextPath, totpRequiredRoles } from "@/server/auth/totp-gate";
import { devicePolicy, deviceStanding } from "@/server/auth/device";
import { DEVICE_COOKIE } from "@/server/auth/stepup-request";
import { resolveRoleView } from "@/server/auth/view";
import { prisma } from "@/server/db";
import {
  canEditForms,
  canEditHolidays,
  canManageFees,
  canEditSettings,
  canEditWorkflow,
  canManageUsers,
  canReviewRetention,
  canViewAudit,
} from "@/server/authz/policy";
import { userAdminFacts } from "@/server/authz/user-admin";
import { AppError } from "@/server/errors";
import { attentionByRole } from "@/server/notifications/attention";
import { requireUser } from "@/server/session";

function navCapabilitiesFromFacts(facts: Awaited<ReturnType<typeof userAdminFacts>>): NavCapabilities {
  return {
    manageUsers: canManageUsers(facts),
    viewAudit: canViewAudit(facts),
    editForms: canEditForms(facts),
    editWorkflow: canEditWorkflow(facts),
    editSettings: canEditSettings(facts),
    editHolidays: canEditHolidays(facts),
    reviewRetention: canReviewRetention(facts),
    manageFees: canManageFees(facts),
  };
}

export async function SignedInChrome({
  children,
  pageTitle,
}: {
  children: React.ReactNode;
  pageTitle?: string;
}) {
  let user;
  try {
    user = await requireUser();
  } catch (error) {
    // A page cannot change cookies while it renders; the route handler ends the session.
    if (error instanceof AppError && (error.code === "SUSPENDED" || error.code === "UNAUTHENTICATED")) {
      redirect("/api/session/end");
    }
    throw error;
  }
  const jar = await cookies();
  const { view: roleView, views: roleViews } = await resolveRoleView(user.id, jar.get("activeView")?.value);
  const headerList = await headers();
  if (headerList.get("x-rec-pathname") === TOTP_PATH && (await totpCheckPending(user))) {
    // The authenticator check: draw the shell for the page the person was heading to, with a
    // skeleton in place of the page. Nothing below loads counts, admin facts or page data.
    const next = totpNextPath(new URLSearchParams(headerList.get("x-rec-search") ?? "").get("next"));
    const [standing, passkeys, policy] = await Promise.all([
      deviceStanding(prisma, user.id, jar.get(DEVICE_COOKIE)?.value),
      prisma.passkey.count({ where: { userId: user.id } }),
      devicePolicy(prisma),
    ]);
    return (
      <TotpGate
        next={next}
        trusted={standing.trusted}
        hasPasskey={passkeys > 0}
        recheckDays={policy.recheckDays}
        roles={totpRequiredRoles()}
        name={user.displayName}
        role={ROLE_LABEL[roleView]}
        background={
          <AppShell
            locked
            collapsed={jar.get("sidebar")?.value === "rail"}
            pathnameOverride={next.split("?")[0]}
            roleView={roleView}
            roleViews={roleViews}
            account={{ name: user.displayName, email: user.email ?? "" }}
          >
            <PagePlaceholder />
          </AppShell>
        }
      />
    );
  }
  const showAdminNav = roleView === "staff" || roleView === "chair";
  const pendingUser = user.status === "PENDING_APPROVAL";
  const [attention, adminFacts, profileMissing] = await Promise.all([
    attentionByRole(user.id, roleViews),
    showAdminNav ? userAdminFacts(user.id) : null,
    pendingUser ? getPersonProfile(user.id).then((profile) => profileGaps(profile).length > 0) : false,
  ]);
  const waiting = attention.roles.find((item) => item.view === roleView)?.tasks ?? 0;
  // Account notices show in every role, so only role-tagged notices and tasks mark a role.
  const roleWaiting = Object.fromEntries(attention.roles.map((item) => [item.view, item.tasks + item.unread]));
  return (
    <AppShell
      collapsed={jar.get("sidebar")?.value === "rail"}
      pageTitle={pageTitle}
      roleView={roleView}
      roleViews={roleViews}
      navCapabilities={adminFacts ? navCapabilitiesFromFacts(adminFacts) : EMPTY_NAV_CAPABILITIES}
      account={{ name: user.displayName, email: user.email ?? "" }}
      counts={waiting > 0 ? { "/app/tasks": { value: waiting, waiting: true } } : undefined}
      roleWaiting={roleWaiting}
    >
      {user.status === "PENDING_APPROVAL" ? (
        <p className="rec-banner rec-banner--pending" role="status">
          <Icon icon={Clock} size={18} />
          <span>
            <strong>Your account is waiting for REC Staff approval.</strong>{" "}
            {profileMissing ? (
              <>
                REC Staff can approve it once your profile is complete.{" "}
                <Link href="/app/account/profile">Complete your profile</Link>.
              </>
            ) : (
              <>You can prepare everything now. You can submit once your account is approved.</>
            )}
          </span>
        </p>
      ) : null}
      {children}
    </AppShell>
  );
}
