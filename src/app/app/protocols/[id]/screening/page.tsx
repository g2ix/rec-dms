import Link from "next/link";
import { CrumbLeaf } from "@/components/shell/crumbs";
import { ReceiptForm } from "@/components/workflow/receipt-form";
import { ScreeningPanel } from "@/components/workflow/screening-panel";
import { ScreeningViewer } from "@/components/workflow/screening-viewer";
import { ReturnNotesFor, TaskForm, requiredUploads } from "@/components/workflow/protocol-flow";
import { loadScreening, openScreeningTask, screeningDocuments } from "@/server/screening/receipt";
import { requireUser } from "@/server/session";

/**
 * The Screening tab: one place for REC Staff to check a submission. The documents open beside
 * the F-26 checklist; the type of submission and date are filled in; one sign-off signs F-26 and
 * submits the Return / Complete decision.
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
  const [{ details, receipt }, docs] = await Promise.all([
    loadScreening(user, id, flow, task.id),
    screeningDocuments(flow.instance.protocolVersionId),
  ]);
  const slot = receipt?.signatures[0] ?? null;

  return (
    <div className="rec-screen-split">
      <CrumbLeaf label="Screening" />
      <div className="rec-stack rec-screen-split__main">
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
        <TaskForm
          protocolId={id}
          task={task}
          unclaimed={task.assigneeUserId == null && !task.shared}
          signOff={
            receipt && slot
              ? {
                  instanceId: receipt.instanceId,
                  fieldPath: slot.fieldPath,
                  signed: slot.status === "signed",
                  remaining: receipt.rows.filter((row) => !row.choice).length,
                  prompt: receipt.signing,
                  canSign: slot.canSign || slot.status === "signed",
                }
              : undefined
          }
        />
        {receipt && !slot ? (
          <p className="rec-alert" role="alert">
            This version&rsquo;s F-26 has no &ldquo;Received by&rdquo; signature, so it cannot be signed here. Open it from the Forms tab.
          </p>
        ) : null}
      </div>
      <ScreeningViewer protocolId={id} docs={docs} />
    </div>
  );
}
