"use server";

// Every admin mutation. Next.js accepts a server action only as a same-origin POST (it compares
// Origin with Host). Each action then checks requireAdmin() itself, validates the form with zod
// (errors go back per field), and calls the library function, which re-validates and writes the
// change and its audit_log row in one transaction. A denied caller gets NOT_FOUND and nothing runs.

import { refresh } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import {
  createGroup,
  deleteGroup,
  getDeepAuditsLimit,
  getLimitsMatrix,
  InputError,
  renameGroup,
  setDeepAuditsLimit,
  setUserGroup,
  setUserStatus,
  updateSettings,
  upsertLimits,
  type LimitsView,
} from "@/lib/admin";
import type { Actor } from "@/lib/audit-log";
import { getDb, type Db } from "@/lib/db";
import { KNOBS } from "@/lib/limits";
import { MAX_COMPARE_ENTRIES, MODEL_IDS } from "@/lib/models";
import { parseUsd } from "@/lib/money";
import { adminAction } from "./_lib/gate";

export interface ActionState {
  ok: boolean;
  message: string;
  fieldErrors?: Record<string, string>;
  values?: Record<string, string>; // what was submitted, so a refused form keeps its input
}

const NOT_FOUND: ActionState = { ok: false, message: "Not found." };

async function guarded<S extends z.ZodType>(
  name: string,
  schema: S,
  form: FormData,
  fn: (db: Db, actor: Actor, input: z.output<S>) => Promise<string | { redirectTo: string }>,
): Promise<ActionState> {
  const admin = await adminAction(name);
  if (!admin) return NOT_FOUND;
  const db = getDb();
  if (!db) return { ok: false, message: "The database is not configured, so nothing can be changed." };
  const values = Object.fromEntries([...form.entries()].filter((e): e is [string, string] => typeof e[1] === "string" && !e[0].startsWith("$")));
  const parsed = schema.safeParse(values);
  if (!parsed.success) {
    const fieldErrors: Record<string, string> = {};
    for (const i of parsed.error.issues) fieldErrors[String(i.path[0] ?? "form")] ??= i.message;
    return { ok: false, message: "Nothing was saved: check the marked fields.", fieldErrors, values };
  }
  let result: string | { redirectTo: string };
  try {
    result = await fn(db, admin.actor, parsed.data);
  } catch (err) {
    if (err instanceof InputError) return { ok: false, message: err.message, values };
    console.error(`[admin] ${name} failed (${(err as Error)?.name ?? "error"})`);
    return { ok: false, message: "Something went wrong, and nothing was changed. Try again.", values };
  }
  if (typeof result !== "string") redirect(result.redirectTo);
  refresh();
  return { ok: true, message: result };
}

const zUuid = z.uuid({ error: "Choose a group." });
const zUserId = z.string().trim().min(1).max(200);
const zConfirm = z.literal("yes", { error: "Tick the box to confirm." });
const inherit = " Leave it empty to inherit.";
const zAudits = z
  .string()
  .trim()
  .refine((v) => v === "" || (/^\d{1,6}$/.test(v) && Number(v) <= 100_000), `Enter a whole number from 0 to 100000.${inherit}`);
const zUsd = z
  .string()
  .trim()
  .transform((v) => v.replace(/^\$\s*/, ""))
  .refine((v) => v === "" || (/^\d{1,6}(\.\d{1,6})?$/.test(v) && Number(v) <= 100_000), `Enter dollars like 1.50, from 0 to 100000.${inherit}`);

// ---------------------------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------------------------

export async function setAiEnabled(_: ActionState, form: FormData): Promise<ActionState> {
  return guarded("setAiEnabled", z.object({ value: z.enum(["on", "off"]), confirm: zConfirm }), form, async (db, actor, v) => {
    await updateSettings(db, actor, { aiEnabled: v.value === "on" });
    return v.value === "on" ? "AI is on again." : "AI is off: no live audits or comparisons will start.";
  });
}

export async function setCompareMax(_: ActionState, form: FormData): Promise<ActionState> {
  const values = z.object({ value: z.string().regex(new RegExp(`^[1-${MAX_COMPARE_ENTRIES}]$`), `Choose 1 to ${MAX_COMPARE_ENTRIES}.`) });
  return guarded("setCompareMax", values, form, async (db, actor, v) => {
    await updateSettings(db, actor, { compareMaxModels: Number(v.value) });
    return "Saved.";
  });
}

export async function setNewUserGroup(_: ActionState, form: FormData): Promise<ActionState> {
  return guarded("setNewUserGroup", z.object({ groupId: z.union([z.literal(""), zUuid]) }), form, async (db, actor, v) => {
    await updateSettings(db, actor, { newUserGroupId: v.groupId || null });
    return "Saved.";
  });
}

// ---------------------------------------------------------------------------------------------
// Limits: one level (scope, group, model) per form. Empty fields inherit; only changed knobs go to
// upsertLimits, so an unchanged row writes no audit entry.
// ---------------------------------------------------------------------------------------------

const LimitsForm = z.object({
  scope: z.enum(["global", "group"]),
  groupId: z.union([z.literal(""), zUuid]),
  modelId: z.enum(["", ...MODEL_IDS]),
  enabled: z.enum(["", "on", "off"], { error: "Choose inherit, on or off." }),
  auditsPerUserDay: zAudits,
  usdPerUserDay: zUsd,
  usdPerUserMonth: zUsd,
  usdTotalDay: zUsd,
});

const sameUsd = (a: string | null, b: string | null) => (a === null || b === null ? a === b : parseUsd(a) === parseUsd(b));

export async function saveLimits(_: ActionState, form: FormData): Promise<ActionState> {
  return guarded("saveLimits", LimitsForm, form, async (db, actor, v) => {
    const groupId = v.scope === "group" ? v.groupId || null : null;
    const matrix = await getLimitsMatrix(db, v.scope, groupId);
    const stored = matrix.rows.find((r) => (r.modelId ?? "") === v.modelId)!.stored;
    const next: LimitsView = {
      enabled: v.enabled === "" ? null : v.enabled === "on",
      auditsPerUserDay: v.auditsPerUserDay === "" ? null : Number(v.auditsPerUserDay),
      usdPerUserDay: v.usdPerUserDay || null,
      usdPerUserMonth: v.usdPerUserMonth || null,
      usdTotalDay: v.usdTotalDay || null,
    };
    const changed = Object.fromEntries(
      KNOBS.filter((k) => (k === "enabled" || k === "auditsPerUserDay" ? next[k] !== stored[k] : !sameUsd(next[k], stored[k]))).map((k) => [k, next[k]]),
    );
    if (!Object.keys(changed).length) return "No changes to save.";
    await upsertLimits(db, actor, { scope: v.scope, groupId, modelId: v.modelId || null, values: changed });
    return "Saved.";
  });
}

// The deep audits per user per day knob of one level (outside the matrix: its own column).
const DeepAuditsForm = z.object({
  scope: z.enum(["global", "group"]),
  groupId: z.union([z.literal(""), zUuid]),
  value: z
    .string()
    .trim()
    .refine((v) => v === "" || (/^\d{1,4}$/.test(v) && Number(v) <= 1_000), `Enter a whole number from 0 to 1000.${inherit}`),
});

export async function saveDeepAudits(_: ActionState, form: FormData): Promise<ActionState> {
  return guarded("saveDeepAudits", DeepAuditsForm, form, async (db, actor, v) => {
    const groupId = v.scope === "group" ? v.groupId || null : null;
    const value = v.value === "" ? null : Number(v.value);
    if ((await getDeepAuditsLimit(db, v.scope, groupId)).stored === value) return "No changes to save.";
    await setDeepAuditsLimit(db, actor, { scope: v.scope, groupId, value });
    return "Saved.";
  });
}

// ---------------------------------------------------------------------------------------------
// Users
// ---------------------------------------------------------------------------------------------

export async function changeUserGroup(_: ActionState, form: FormData): Promise<ActionState> {
  return guarded("changeUserGroup", z.object({ userId: zUserId, groupId: zUuid }), form, async (db, actor, v) => {
    const u = await setUserGroup(db, actor, v);
    return `Moved to ${u.groupName}.`;
  });
}

const StatusForm = z
  .object({ userId: zUserId, status: z.enum(["active", "suspended"]), reason: z.string().trim().max(500, "Keep the reason under 500 characters.").default("") })
  .refine((v) => v.status === "active" || v.reason.length > 0, { path: ["reason"], error: "Give a reason for the suspension." });

export async function changeUserStatus(_: ActionState, form: FormData): Promise<ActionState> {
  return guarded("changeUserStatus", StatusForm, form, async (db, actor, v) => {
    await setUserStatus(db, actor, { userId: v.userId, status: v.status, reason: v.reason || null });
    return v.status === "suspended" ? "Suspended. It takes effect on their next request." : "Reactivated.";
  });
}

// ---------------------------------------------------------------------------------------------
// Groups
// ---------------------------------------------------------------------------------------------

const zName = z.string().trim().min(1, "Give the group a name.").max(60, "Keep the name to 60 characters.");
const zDescription = z.string().trim().max(500, "Keep the description under 500 characters.").default("");

export async function createGroupAction(_: ActionState, form: FormData): Promise<ActionState> {
  return guarded("createGroup", z.object({ name: zName, description: zDescription }), form, async (db, actor, v) => {
    const g = await createGroup(db, actor, v);
    return `Created ${g.name}.`;
  });
}

export async function renameGroupAction(_: ActionState, form: FormData): Promise<ActionState> {
  return guarded("renameGroup", z.object({ groupId: zUuid, name: zName, description: zDescription }), form, async (db, actor, v) => {
    await renameGroup(db, actor, v);
    return "Saved.";
  });
}

export async function deleteGroupAction(_: ActionState, form: FormData): Promise<ActionState> {
  return guarded("deleteGroup", z.object({ groupId: zUuid, confirm: zConfirm }), form, async (db, actor, v) => {
    const r = await deleteGroup(db, actor, { groupId: v.groupId });
    return { redirectTo: `/admin/groups?moved=${r.movedUsers}` };
  });
}
