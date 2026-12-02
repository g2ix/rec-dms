import { BusyButton } from "@/components/ui/busy-button";
import { TotpSetupDialog } from "@/components/account/totp-setup-dialog";
import { beginTotpAction, totpSetup } from "@/server/auth/totp-actions";
import { totpCheckPending } from "@/server/auth/totp-gate";
import { requireUser } from "@/server/session";

export const metadata = { title: "Authenticator" };

export default async function SecurityPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string }>;
}) {
  // While the post-sign-in check is pending, the signed-in layout draws it as a modal over the
  // locked shell and does not render this page.
  if (await totpCheckPending(await requireUser({ totp: false }))) return null;
  const setup = await totpSetup();
  const query = await searchParams;
  return (
    <article className="rec-stack">
      <h1 className="title">Authenticator</h1>
      <p className="body rec-muted">
        REC Staff, Chairs, and System Admins enter a 6-digit code from an authenticator app after they sign in. The code changes every 30 seconds.
      </p>
      {query.error && !setup.secret ? (
        <p className="rec-alert" role="alert">
          {query.error}
        </p>
      ) : null}
      {setup.enrolled ? (
        <p className="body-sm">Your authenticator is on. You enter a code from it each time you sign in.</p>
      ) : setup.secret ? (
        <div>
          <TotpSetupDialog uri={setup.uri} secret={setup.secret} qrSvg={setup.qrSvg} error={query.error} />
        </div>
      ) : (
        <StartForm />
      )}
    </article>
  );
}

function StartForm() {
  return (
    <form action={beginTotpAction}>
      <BusyButton type="submit" variant="primary">
        Set up authenticator
      </BusyButton>
    </form>
  );
}
