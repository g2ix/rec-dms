import "server-only";
import type { Prisma, PrismaClient } from "@prisma/client";
import type { WorkflowGraph } from "@/lib/workflow/graph";
import { prisma } from "@/server/db";

type Db = PrismaClient | Prisma.TransactionClient;

/**
 * Where a proponent submission goes: to the adviser once one has accepted, held while an
 * invited adviser has not accepted yet, and to REC when the protocol has no adviser.
 */
export type AdviserState = "ACTIVE" | "PENDING" | "NONE";

export async function adviserState(db: Db, protocolId: string): Promise<AdviserState> {
  const advisers = await db.protocolMember.findMany({
    where: { protocolId, role: "ADVISER", status: { in: ["ACTIVE", "INVITED"] } },
    select: { status: true, userId: true },
  });
  if (advisers.some((member) => member.status === "ACTIVE" && member.userId)) return "ACTIVE";
  return advisers.length > 0 ? "PENDING" : "NONE";
}

/** True when one of the step's next steps is the adviser's: a proponent submission. */
export function leadsToAdviser(graph: WorkflowGraph, stepKey: string): boolean {
  return graph.transitions.some(
    (transition) => transition.from === stepKey && graph.steps.find((step) => step.key === transition.to)?.assignee?.kind === "PROTOCOL_ADVISER",
  );
}

/** Where completing a proponent step sends the protocol; ADVISER_PENDING holds it for the invited adviser. */
export type SubmitTo = "ADVISER" | "ADVISER_PENDING" | "REC";

export async function submitTo(graph: WorkflowGraph, stepKey: string, protocolId: string, db: Db = prisma): Promise<SubmitTo> {
  if (!leadsToAdviser(graph, stepKey)) return "REC";
  const state = await adviserState(db, protocolId);
  return state === "ACTIVE" ? "ADVISER" : state === "PENDING" ? "ADVISER_PENDING" : "REC";
}

export const ADVISER_PENDING_MESSAGE =
  "Your adviser has not accepted the invitation yet. Once they accept it, submit again and it goes to them for sign-off.";
