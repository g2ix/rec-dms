import Link from "next/link";
import { CrumbLeaf } from "@/components/shell/crumbs";
import { ReceiptForm } from "@/components/workflow/receipt-form";
import { ScreeningPanel } from "@/components/workflow/screening-panel";
import { ReturnNotesFor, TaskForm, requiredUploads } from "@/components/workflow/protocol-flow";
import { loadScreening, openScreeningTask } from "@/server/screening/receipt";
import { requireUser } from "@/server/session";

/**
 * The Screening tab: one place for REC Staff to check a submission. The study details, the files
 * and forms, F-26 as a checklist with the type of submission and date filled in, the signature,
 * and the Return / Complete decision.
 */
export default async function ScreeningPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const user = await requireUser();
  const open = await openScreeningTask(user.id, id);
  if (!open) {
    return (
      <section className="rec-card rec-stack">
        <CrumbLeaf label="Screening" />
        <h2 className="heading">Nothing to screen</h2>
        <p className="body">No submission on this protocol is waiting for REC Staff to screen it.</p>
        <p className="body-sm">
          <Link href={`/app/protocols/${id}`}>Back to the Overview</Link>
        </p>
      </section>
    );
  }
  const { flow, task } = open;
  const { details, receipt } = await loadScreening(user, id, flow, task.id);
  const signed = receipt?.signatures.some((slot) => slot.status === "signed") ?? false;

  return (
    <div className="rec-stack">
      <CrumbLeaf label="Screening" />
      <section className="rec-card rec-stack" aria-labelledby="screening-details">
        <div className="rec-card__head">
          <h2 id="screening-details" className="heading">
            Screen the submission
          </h2>
          <span className="caption rec-muted">{details.workflowName}</span>
        </div>
        <dl className="rec-receipt__details">
          <div>
            <dt className="label">Protocol code</dt>
            <dd className="body-sm">{details.code ?? <span className="rec-muted">Assigned when you complete the screening</span>}</dd>
          </div>
          <div>
            <dt className="label">Version</dt>
            <dd className="body-sm">{details.versionLabel}</dd>
          </div>
          <div className="rec-receipt__wide">
            <dt className="label">Protocol title</dt>
            <dd className="body-sm">{details.title}</dd>
          </div>
          <div>
            <dt className="label">Researchers</dt>
            <dd className="body-sm">{details.researchers.join("; ") || "—"}</dd>
          </div>
          <div>
            <dt className="label">Contact numbers</dt>
            <dd className="body-sm">{details.contactNumbers.join("; ") || "—"}</dd>
          </div>
          <div>
            <dt className="label">Emails</dt>
            <dd className="body-sm">{details.emails.join("; ") || "—"}</dd>
          </div>
          <div>
            <dt className="label">Institution</dt>
            <dd className="body-sm">{details.institution || "—"}</dd>
          </div>
        </dl>
      </section>

      <ScreeningPanel protocolId={id} userId={user.id} requiredUploads={requiredUploads(flow.steps)} />

      {receipt ? <ReceiptForm receipt={receipt} /> : <p className="body-sm rec-muted">This version has no Document Receipt Form (F-26).</p>}

      <ReturnNotesFor protocolId={id} userId={user.id} taskId={task.id} />
      {receipt && !signed ? (
        <p className="body-sm rec-muted">Sign F-26 before you submit your decision: it records what was received, for a return too.</p>
      ) : null}
      <TaskForm protocolId={id} task={task} unclaimed={task.assigneeUserId == null && !task.shared} />
    </div>
  );
}
