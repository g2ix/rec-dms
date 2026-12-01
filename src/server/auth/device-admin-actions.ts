"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { AuditAction } from "@/lib/audit-log";
import { DEVICE_SETTING } from "@/lib/auth/device";
import { actionFailure, type ActionState } from "@/server/action-state";
import { audit, auditRequestMeta } from "@/server/audit";
import { authorize } from "@/server/authz";
import { prisma } from "@/server/db";
import { saveSetting } from "@/server/settings/admin";
import { requireUser } from "@/server/session";

/** How many days a device stays trusted before it needs a full check again. */
export async function saveDeviceRecheckDaysAction(_prev: ActionState, formData: FormData): Promise<ActionState> {
  try {
    const user = await requireUser();
    await authorize(user, "settings.data");
    const days = z.coerce
      .number({ invalid_type_error: "Enter a number of days." })
      .int("Enter a whole number of days.")
      .min(1, "Use at least 1 day.")
      .max(365, "Use at most 365 days.")
      .parse(formData.get("days"));
    await saveSetting({ key: DEVICE_SETTING.recheckDays, valueText: JSON.stringify(days), effectiveFrom: null, actorUserId: user.id });
    revalidatePath("/admin/settings");
    return null;
  } catch (error) {
    return actionFailure(error, "The period could not be saved.");
  }
}

/** Every trusted device needs a full check (authenticator, password, emailed code or passkey) again. */
export async function recheckAllDevicesAction(_prev: ActionState): Promise<ActionState> {
  void _prev;
  try {
    const user = await requireUser();
    await authorize(user, "settings.data");
    const now = new Date().toISOString();
    await saveSetting({ key: DEVICE_SETTING.trustedAfter, valueText: JSON.stringify(now), effectiveFrom: null, actorUserId: user.id });
    const meta = await auditRequestMeta({});
    await prisma.$transaction((tx) =>
      audit.record(tx, { actorUserId: user.id, action: AuditAction.devicesRecheck, entityType: "setting", entityId: DEVICE_SETTING.trustedAfter, diff: { at: now }, meta }),
    );
    revalidatePath("/admin/settings");
    return null;
  } catch (error) {
    return actionFailure(error, "Devices could not be asked to confirm again.");
  }
}
