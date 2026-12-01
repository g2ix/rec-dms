import Link from "next/link";
import { StatusBadge } from "@/components/ui/status-badge";
import { ActionForm } from "@/components/ui/action-result";
import { BusyButton } from "@/components/ui/busy-button";
import { TaskCommentList } from "@/components/workflow/task-comments";
import { ReturnNotes } from "@/components/workflow/return-notes";
import { SignOffForm, type SignOff } from "@/components/workflow/sign-off-form";
import { isScreeningTask } from "@/lib/workflow/screening";
import { listPanels } from "@/server/protocols/read";
import { returnNotesPanel } from "@/server/revision/notes";
import { dueState } from "@/lib/workflow/due";
import { formatManila } from "@/lib/time";
import { isCommitteeStaff } from "@/server/authz/staff";
import { manilaDay } from "@/lib/workflow/calendar";
import { nextMeeting, parseMeetingSchedule, ruleFor } from "@/lib/reports/meetings";
import { slotsOf } from "@/lib/workflow/graph";
import { prisma } from "@/server/db";
import { settingValue } from "@/server/effective";
import { claimTaskAction, completeTaskAction, declareConflictAction, reassignTaskAction, requestExtensionAction } from "@/server/workflow/actions";
import type { TaskComment } from "@/server/workflow/comments";
import { protocolFlow, reviewerOptions, slotReviewerOptions } from "@/server/workflow/read";
import { readRule } from "@/server/workflow/who";

const DUE = {
  overdue: { tone: "danger" as const, label: "Overdue" },
  soon: { tone: "warning" as const, label: "Due soon" },
  scheduled: null,
  none: null,
};

export async function ProtocolFlow({
  protocolId,
  userId,
  comments,
}: {
  protocolId: string;
  userId: string;
  comments: TaskComment[];
}) {
  const flow = await protocolFlow(protocolId, userId);
  if (!flow) return null;
  const staff = await isCommitteeStaff(userId);
  return (
    <section className="rec-stack">
      <h2 className="heading">Review</h2>
      {staff ? (
        <p className="body-sm rec-muted">
          {flow.instance.version.definition.name} · version <span className="code">{flow.instance.version.number}</span> · {flow.instance.status}
        </p>
      ) : null}
      {flow.current.length === 0 ? (
        <p className="body">This pass has no open step.</p>
      ) : (
        flow.current.map((step) => <p key={step.key} className="body">{step.name}</p>)
      )}
      {flow.open.map((task) => {
        const due = DUE[dueState(task.dueAt)];
        return (
          <article key={task.id} className="rec-card rec-stack">
            <h3 className="subheading">{task.title}</h3>
            <p className="body-sm">
              {task.assigneeName ?? "Unclaimed"}
              {staff && isShared(task.candidateRule) ? " · any REC Staff member can process it" : ""}
            </p>
            {task.dueAt ? <p className="body-sm">{formatManila(task.dueAt, "d MMM yyyy, h:mm a")}</p> : null}
            {due ? <StatusBadge tone={due.tone} label={due.label} /> : null}
          </article>
        );
      })}
      {flow.extension?.step ? (
        <ActionForm
          action={requestExtensionAction}
          className="rec-card rec-stack"
          submitLabel="Request extension"
          busyLabel="Requesting…"
          variant="secondary"
        >
          <p className="body-sm">Ask the Panel Chair for a later revision deadline. The request stays open until they approve a new date or deny it.</p>
          <input type="hidden" name="instanceId" value={flow.extension.instanceId} />
          <input type="hidden" name="protocolId" value={protocolId} />
        </ActionForm>
      ) : null}
      {flow.mine.map((task) =>
        isScreening(task) ? (
          <article key={task.id} className="rec-card rec-stack">
            <p className="body">Check the files, confirm the Document Receipt Form (F-26), sign it, and decide on the Screening tab.</p>
            <div className="rec-actions">
              <Link className="rec-btn rec-btn--primary" href={`/app/protocols/${protocolId}/screening`}>
                <span>Open Screening</span>
              </Link>
            </div>
          </article>
        ) : task.step && task.step.type !== "WAIT_PROPONENT" ? (
          <div key={task.id} className="rec-stack">
            {(task.assigneeUserId != null || task.shared) && !task.side && !task.redesignate ? (
              <ReturnNotesFor protocolId={protocolId} userId={userId} taskId={task.id} />
            ) : null}
            <TaskForm protocolId={protocolId} task={task} unclaimed={task.assigneeUserId == null && !task.shared} />
            {task.canDeclareConflict && task.assigneeUserId ? <ConflictForm protocolId={protocolId} taskId={task.id} /> : null}
          </div>
        ) : null,
      )}
      {staff
        ? flow.open.map((task) => (
            <Reassign
              key={`reassign-${task.id}`}
              protocolId={protocolId}
              taskId={task.id}
              ruleRole={roleOf(task.candidateRule)}
              holder={task.assigneeName}
            />
          ))
        : null}
      <TaskCommentList comments={comments} level="h3" />
    </section>
  );
}

/** INTAKE-04: the returner pins comments to sections before choosing a return outcome. */
export async function ReturnNotesFor({ protocolId, userId, taskId }: { protocolId: string; userId: string; taskId: string }) {
  const panel = await returnNotesPanel(userId, protocolId);
  if (!panel || panel.taskId !== taskId) return null;
  return <ReturnNotes protocolId={protocolId} anchors={panel.anchors} drafts={panel.drafts} />;
}

function isShared(value: unknown): boolean {
  const rule = readRule(value);
  return rule?.kind === "ROLE" && rule.role === "REC_STAFF";
}

/** Uploads the submission step (the first one that asks for files) requires: what screening checks for. */
export function requiredUploads(steps: { uploads?: { kind: string; required?: boolean }[] }[]): string[] {
  const submission = steps.find((step) => (step.uploads?.length ?? 0) > 0);
  return [...new Set((submission?.uploads ?? []).filter((upload) => upload.required).map((upload) => upload.kind))];
}

const isScreening = (task: MineTask) => isScreeningTask(task);

function roleOf(value: unknown): string | null {
  const rule = readRule(value);
  if (rule?.kind === "ROLE" || rule?.kind === "PANEL_ROLE_OF_PROTOCOL") return rule.role;
  return null;
}

export type MineTask = NonNullable<Awaited<ReturnType<typeof protocolFlow>>>["mine"][number];

async function meetingDefault(protocolId: string): Promise<string | undefined> {
  const protocol = await prisma.protocol.findUnique({ where: { id: protocolId }, select: { panel: { select: { code: true } } } });
  const rule = ruleFor(parseMeetingSchedule(await settingValue(prisma, "meetings.schedule")), protocol?.panel?.code);
  return rule ? nextMeeting(manilaDay(new Date()), rule) : undefined;
}

export async function TaskForm({
  protocolId,
  task,
  unclaimed,
  signOff,
}: {
  protocolId: string;
  task: MineTask;
  unclaimed: boolean;
  /** On the Screening tab: the decision also signs F-26. */
  signOff?: SignOff;
}) {
  const step = task.step;
  if (!step) return null;
  const side = task.side;
  const redesignate = task.redesignate;
  const outcomes = redesignate ? [] : (side?.outcomes ?? step.outcomes);
  const slots = !side && !redesignate ? slotsOf(step) : [];
  const roles = step.assignReviewers?.roles ?? [];
  const reviewers = !side && !redesignate && step.assignReviewers && slots.length === 0 ? await reviewerOptions(protocolId, roles) : [];
  const slotOptions = await Promise.all(slots.map(async (slot) => ({ slot, people: await slotReviewerOptions(protocolId, slot) })));
  const redesignateOptions = redesignate && task.slot ? await slotReviewerOptions(protocolId, task.slot) : [];
  const meetingDay = step.capture?.meetingDate && !side ? await meetingDefault(protocolId) : undefined;
  const title = redesignate ? "Re-designate the reviewer" : side?.name ?? step.name;
  const screening = isScreening(task);
  const panels = screening ? await listPanels() : [];
  const currentPanelId = screening
    ? ((await prisma.protocol.findUnique({ where: { id: protocolId }, select: { panelId: true } }))?.panelId ?? null)
    : null;
  if (unclaimed) {
    return (
      <form action={claimTaskAction} className="rec-card rec-stack">
        <input type="hidden" name="taskId" value={task.id} />
        <input type="hidden" name="protocolId" value={protocolId} />
        <BusyButton type="submit" variant="primary">
          Claim {title}
        </BusyButton>
      </form>
    );
  }
  const body = (
    <>
      <input type="hidden" name="taskId" value={task.id} />
      <input type="hidden" name="protocolId" value={protocolId} />
      {task.slot && !redesignate ? <p className="body-sm">Your slot: {task.slot.label}</p> : null}
      {task.reviewDueDate ? <p className="body-sm">Review due: {task.reviewDueDate}</p> : null}
      {task.noteToReviewers ? (
        <p className="body-sm">
          <span className="label">Note from the chair</span> {task.noteToReviewers}
        </p>
      ) : null}
      {screening && outcomes ? (
        <fieldset className="rec-stack">
          <legend className="label">Decision</legend>
          <div className="rec-decisions">
            {[...outcomes]
              .sort((a, b) => Number(Boolean(task.outcomeHints[b.key]?.returns)) - Number(Boolean(task.outcomeHints[a.key]?.returns)))
              .map((outcome) => {
                const hint = task.outcomeHints[outcome.key];
                return (
                  <label key={outcome.key} className={`rec-decision ${hint?.returns ? "rec-decision--return" : "rec-decision--accept"}`}>
                    <input type="radio" name="outcome" value={outcome.key} required />
                    <span className="rec-decision__text">
                      <span className="body">{hint?.returns ? "Return to the proponents for editing" : "Complete: send to the panel"}</span>
                      <span className="caption rec-muted">
                        {hint?.returns
                          ? "Add your comments to the sections above first. The proponents (and the adviser) are told, and see each comment where it applies."
                          : `${hint?.assignsCode ? "The protocol code is assigned automatically. " : ""}The Panel Chair of the panel below decides the type of review.`}
                      </span>
                    </span>
                  </label>
                );
              })}
          </div>
          {panels.length > 0 ? (
            <label className="rec-field">
              <span className="label">Panel to review it</span>
              <select className="rec-select" name="panelId" defaultValue={currentPanelId ?? ""}>
                {currentPanelId ? null : <option value="">Choose…</option>}
                {panels.map((panel) => (
                  <option key={panel.id} value={panel.id}>
                    {panel.code} · {panel.name}
                  </option>
                ))}
              </select>
              <span className="rec-field__help">Filled in from the discipline. Used only when you complete it; a return keeps the panel as it is.</span>
            </label>
          ) : null}
        </fieldset>
      ) : outcomes && outcomes.length > 0 ? (
        <fieldset className="rec-stack">
          <legend className="label">Outcome</legend>
          {outcomes.map((outcome) => (
            <label key={outcome.key} className="rec-choice">
              <input type="radio" name="outcome" value={outcome.key} required />
              <span>
                {outcome.label}
                {outcome.requiresComment ? " (give the reason in the comment)" : ""}
              </span>
            </label>
          ))}
        </fieldset>
      ) : null}
      {side?.effect === "SET_DUE" ? (
        <label className="rec-field">
          <span className="label">New due date</span>
          <input className="rec-input" type="date" name="newDueAt" />
        </label>
      ) : null}
      {step.capture?.meetingDate && !side && !redesignate ? (
        <label className="rec-field">
          <span className="label">Meeting date</span>
          <input className="rec-input" type="date" name="meetingDate" defaultValue={meetingDay} required />
        </label>
      ) : null}
      {redesignate ? (
        <label className="rec-field">
          <span className="label">New reviewer{task.slot ? ` · ${task.slot.label}` : ""}</span>
          <select className="rec-select" name={task.slot ? `reviewerSlot:${task.slot.key}` : "reviewerUserId"} required>
            {redesignateOptions.map((person) => (
              <option key={person.id} value={person.id}>
                {person.name}
                {person.detail ? ` · ${person.detail}` : ""} · {GROUP_LABEL[person.group]} · {person.openTasks} open
              </option>
            ))}
          </select>
        </label>
      ) : null}
      {slotOptions.map(({ slot, people }) => (
        <label key={slot.key} className="rec-field">
          <span className="label">{slot.label}</span>
          {people.length === 0 ? <span className="rec-field__help">No one eligible for this slot is free of a conflict.</span> : null}
          <select className="rec-select" name={`reviewerSlot:${slot.key}`} defaultValue="">
            <option value="">Choose…</option>
            {people.map((person) => (
              <option key={person.id} value={person.id}>
                {person.name}
                {person.detail ? ` · ${person.detail}` : ""} · {GROUP_LABEL[person.group]} · {person.openTasks} open
              </option>
            ))}
          </select>
          {slot.forms?.length ? <span className="rec-field__help">Fills {slot.forms.join(", ")}.</span> : null}
        </label>
      ))}
      {step.assignReviewers && !side && !redesignate && slots.length === 0 ? (
        <fieldset className="rec-stack">
          <legend className="label">
            Reviewers (
            {step.assignReviewers.max != null
              ? `${step.assignReviewers.min ?? 1} to ${step.assignReviewers.max}`
              : `at least ${step.assignReviewers.min ?? 1}`}
            )
          </legend>
          {reviewers.length === 0 ? <p className="body-sm">No one holding those roles is free of a conflict.</p> : null}
          {reviewers.map((reviewer) => (
            <label key={reviewer.id} className="rec-choice">
              <input type="checkbox" name="reviewerUserId" value={reviewer.id} />
              <span>
                {reviewer.name} · {reviewer.openTasks} open {reviewer.openTasks === 1 ? "task" : "tasks"}
              </span>
            </label>
          ))}
        </fieldset>
      ) : null}
      {step.capture?.reviewDueDate && !side && !redesignate ? (
        <label className="rec-field">
          <span className="label">Review due date</span>
          <input className="rec-input" type="date" name="reviewDueDate" />
        </label>
      ) : null}
      {step.capture?.noteToReviewers && !side && !redesignate ? (
        <label className="rec-field rec-field--wide">
          <span className="label">Note to reviewers</span>
          <textarea className="rec-input" name="noteToReviewers" rows={3} />
          <span className="rec-field__help">Shown on the reviewers&rsquo; tasks and in their assignment email.</span>
        </label>
      ) : null}
      {step.feeOverride && !side && !redesignate ? (
        <label className="rec-field rec-field--wide">
          <span className="label">Reason to release with the bill open (REC Staff)</span>
          <input className="rec-input" name="feeOverrideReason" />
          <span className="rec-field__help">Needed only when the bill for this review is not paid in full. The bill stays open.</span>
        </label>
      ) : null}
      <label className="rec-field rec-field--wide">
        <span className="label">{screening ? "Overall note (optional)" : "Comment"}</span>
        <textarea className="rec-input" name="comment" rows={3} />
        {screening ? (
          <span className="rec-field__help">A general message that goes with your decision. Comments on a specific section go in the box above.</span>
        ) : null}
      </label>
    </>
  );
  if (signOff) {
    const returnOutcomes = Object.entries(task.outcomeHints)
      .filter(([, hint]) => hint?.returns)
      .map(([key]) => key);
    return (
      <SignOffForm signOff={signOff} returnOutcomes={returnOutcomes}>
        {body}
      </SignOffForm>
    );
  }
  return (
    <ActionForm action={completeTaskAction} className="rec-card rec-stack" submitLabel={screening ? "Submit decision" : `Complete ${title}`} busyLabel="Completing…">
      {body}
    </ActionForm>
  );
}

const GROUP_LABEL = { panel: "This panel", alternate: "Alternate", other: "Other panel" } as const;

function ConflictForm({ protocolId, taskId }: { protocolId: string; taskId: string }) {
  return (
    <ActionForm action={declareConflictAction} className="rec-card rec-stack" submitLabel="Declare a conflict of interest" busyLabel="Recording…" variant="secondary">
      <input type="hidden" name="taskId" value={taskId} />
      <input type="hidden" name="protocolId" value={protocolId} />
      <p className="body-sm">If you have a conflict of interest, the task moves to the next person and REC Staff are told.</p>
      <label className="rec-field rec-field--wide">
        <span className="label">Reason</span>
        <textarea className="rec-input" name="reason" rows={2} required />
      </label>
    </ActionForm>
  );
}

async function Reassign({
  protocolId,
  taskId,
  ruleRole,
  holder,
}: {
  protocolId: string;
  taskId: string;
  ruleRole: string | null;
  holder: string | null;
}) {
  const people = ruleRole ? await reviewerOptions(protocolId, [ruleRole]) : [];
  if (people.length === 0) return null;
  return (
    <details className="rec-disclosure">
      <summary className="body-sm">Hand this task to someone else{holder ? ` (now with ${holder})` : ""}</summary>
      <p className="caption rec-muted">
        {ruleRole === "REC_STAFF"
          ? "You don't need this to process it: any REC Staff member can complete this task. Use it to make one person responsible, for example during leave."
          : "Moves the task to another person with the same role. They are notified, and the reason is kept in the audit log."}
      </p>
      <form action={reassignTaskAction} className="rec-actions">
      <input type="hidden" name="taskId" value={taskId} />
      <input type="hidden" name="protocolId" value={protocolId} />
      <label className="rec-field">
        <span className="label">Reassign to</span>
        <select className="rec-select" name="userId" required>
          {people.map((person) => (
            <option key={person.id} value={person.id}>
              {person.name} · {person.openTasks} open
            </option>
          ))}
        </select>
      </label>
      <label className="rec-field">
        <span className="label">Reason</span>
        <input className="rec-input" name="reason" required />
      </label>
      <BusyButton type="submit">Reassign</BusyButton>
      </form>
    </details>
  );
}
