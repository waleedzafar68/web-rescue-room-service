"use client";

// The admin forms. Each posts to a server action (same-origin POST, admin-checked and validated on
// the server) and shows the action's message and per-field errors inline.

import { useActionState } from "react";
import type { DeepLimitView, EffectiveView, GroupView, LimitsMatrixRow } from "@/lib/admin";
import type { Knob, LimitSource } from "@/lib/limits";
import {
  changeUserGroup,
  changeUserStatus,
  createGroupAction,
  deleteGroupAction,
  renameGroupAction,
  saveDeepAudits,
  saveLimits,
  setAiEnabled,
  setCompareMax,
  setNewUserGroup,
  type ActionState,
} from "../actions";
import { SOURCE_TEXT, usdText } from "../_lib/format";

const INITIAL: ActionState = { ok: true, message: "" };
const input = "rounded-[4px] border-2 border-ink bg-sheet px-2 py-1.5 aria-[invalid=true]:border-red";
const label = "block text-sm font-bold";

function Message({ state, id }: { state: ActionState; id?: string }) {
  return (
    <p id={id} aria-live="polite" className={`min-h-[1.5rem] text-sm ${state.ok ? "" : "font-bold text-red"}`}>
      {state.message}
    </p>
  );
}

function FieldError({ id, msg }: { id: string; msg?: string }) {
  return msg ? (
    <p id={id} className="mt-1 text-sm font-bold text-red">
      {msg}
    </p>
  ) : null;
}

function Submit({ pending, children, tone = "ink", label: aria }: { pending: boolean; children: string; tone?: "ink" | "plain"; label?: string }) {
  return (
    <button type="submit" disabled={pending} aria-label={aria} className={`btn btn-${tone} min-h-[2.5rem] px-3 py-1.5`}>
      {pending ? "Saving…" : children}
    </button>
  );
}

const v = (s: ActionState, k: string, fallback: string) => s.values?.[k] ?? fallback;
const err = (s: ActionState, k: string) => s.fieldErrors?.[k];
const described = (s: ActionState, k: string, id: string, extra?: string) => [extra, err(s, k) ? `${id}-err` : null].filter(Boolean).join(" ") || undefined;

// ---------------------------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------------------------

export function AiSwitch({ aiEnabled }: { aiEnabled: boolean }) {
  const [state, action, pending] = useActionState(setAiEnabled, INITIAL);
  const turnOn = !aiEnabled;
  return (
    <form action={action} className="mt-3">
      <input type="hidden" name="value" value={turnOn ? "on" : "off"} />
      <label className="flex items-start gap-2">
        <input type="checkbox" name="confirm" value="yes" required className="mt-1.5 size-4 accent-ink" aria-describedby={described(state, "confirm", "ai-confirm")} />
        <span>{turnOn ? "Turn AI back on: live audits and comparisons can spend again, within the caps." : "Turn AI off now: no live audit or comparison starts, for anyone. Code-only audits keep working."}</span>
      </label>
      <FieldError id="ai-confirm-err" msg={err(state, "confirm")} />
      <div className="mt-3">
        <Submit pending={pending} tone={turnOn ? "ink" : "plain"}>
          {turnOn ? "Turn AI on" : "Turn AI off"}
        </Submit>
      </div>
      <Message state={state} />
    </form>
  );
}

export function CompareMaxForm({ value, max }: { value: number; max: number }) {
  const [state, action, pending] = useActionState(setCompareMax, INITIAL);
  return (
    <form action={action} className="mt-3 flex flex-wrap items-end gap-3">
      <div>
        <label htmlFor="compare-max" className={label}>
          Most configurations in one comparison
        </label>
        <select id="compare-max" name="value" defaultValue={v(state, "value", String(value))} className={`${input} mt-1`} aria-invalid={!!err(state, "value")} aria-describedby={described(state, "value", "compare-max")}>
          {Array.from({ length: max }, (_, i) => String(i + 1)).map((n) => (
            <option key={n}>{n}</option>
          ))}
        </select>
        <FieldError id="compare-max-err" msg={err(state, "value")} />
      </div>
      <Submit pending={pending}>Save</Submit>
      <div className="basis-full">
        <Message state={state} />
      </div>
    </form>
  );
}

export function NewUserGroupForm({ groups, value }: { groups: Pick<GroupView, "id" | "name" | "isDefault" | "isAnonymous">[]; value: string | null }) {
  const [state, action, pending] = useActionState(setNewUserGroup, INITIAL);
  const def = groups.find((g) => g.isDefault);
  return (
    <form action={action} className="mt-3 flex flex-wrap items-end gap-3">
      <div>
        <label htmlFor="new-user-group" className={label}>
          New users join
        </label>
        <select id="new-user-group" name="groupId" defaultValue={v(state, "groupId", value ?? "")} className={`${input} mt-1`} aria-invalid={!!err(state, "groupId")} aria-describedby={described(state, "groupId", "new-user-group")}>
          <option value="">The default group{def ? ` (${def.name})` : ""}</option>
          {groups
            .filter((g) => !g.isDefault && !g.isAnonymous)
            .map((g) => (
              <option key={g.id} value={g.id}>
                {g.name}
              </option>
            ))}
        </select>
        <FieldError id="new-user-group-err" msg={err(state, "groupId")} />
      </div>
      <Submit pending={pending}>Save</Submit>
      <div className="basis-full">
        <Message state={state} />
      </div>
    </form>
  );
}

// ---------------------------------------------------------------------------------------------
// Limits matrix: one row is one level and one form. The inputs sit in their table cells and join the
// row's form through the form attribute (a form cannot wrap table cells).
// ---------------------------------------------------------------------------------------------

const KNOB_TEXT: Record<Knob, string> = {
  enabled: "Enabled",
  auditsPerUserDay: "Audits per user per day",
  usdPerUserDay: "$ per user per day",
  usdPerUserMonth: "$ per user per month",
  usdTotalDay: "$ total per day",
};

const plainUsd = (s: string | null) => (s === null ? "" : String(Number(s)));

function effectiveText(e: EffectiveView, k: Knob): string {
  const x = e[k];
  if (k === "enabled") return x.value ? "On" : "Off";
  if (k === "auditsPerUserDay") return String(x.value);
  return usdText(String(x.value));
}

export function LimitsRow({ scope, groupId, row, level, totalLabel }: { scope: "global" | "group"; groupId: string | null; row: LimitsMatrixRow; level: LimitSource; totalLabel: string }) {
  const [state, action, pending] = useActionState(saveLimits, INITIAL);
  const key = row.modelId ?? "all";
  const formId = `limits-${key}`;
  const stored: Record<Knob, string> = {
    enabled: row.stored.enabled === null ? "" : row.stored.enabled ? "on" : "off",
    auditsPerUserDay: row.stored.auditsPerUserDay === null ? "" : String(row.stored.auditsPerUserDay),
    usdPerUserDay: plainUsd(row.stored.usdPerUserDay),
    usdPerUserMonth: plainUsd(row.stored.usdPerUserMonth),
    usdTotalDay: plainUsd(row.stored.usdTotalDay),
  };
  const cell = (k: Knob) => {
    const id = `${formId}-${k}`;
    const src = row.effective[k].source;
    const common = {
      id,
      name: k,
      form: formId,
      defaultValue: v(state, k, stored[k]),
      "aria-invalid": !!err(state, k),
      "aria-describedby": described(state, k, id, `${id}-eff`),
      className: `${input} w-full min-w-[6.5rem]`,
    };
    return (
      <td key={k} className="border-b border-rule px-3 py-2 align-top">
        <label htmlFor={id} className="sr-only">
          {row.label}: {k === "usdTotalDay" ? totalLabel : KNOB_TEXT[k]}
        </label>
        {k === "enabled" ? (
          <select {...common}>
            <option value="">Inherit</option>
            <option value="on">On</option>
            <option value="off">Off</option>
          </select>
        ) : (
          <input {...common} type="text" inputMode={k === "auditsPerUserDay" ? "numeric" : "decimal"} autoComplete="off" placeholder="inherit" />
        )}
        <p id={`${id}-eff`} className="mt-1 text-xs whitespace-nowrap text-ink-soft">
          <span className={k === "enabled" ? `sev ${row.effective.enabled.value ? "sev-low" : "sev-critical"}` : ""}>Now {effectiveText(row.effective, k)}</span>
          <span className="block">{src === level ? "set here" : `from ${SOURCE_TEXT[src]}`}</span>
        </p>
        <FieldError id={`${id}-err`} msg={err(state, k)} />
      </td>
    );
  };
  return (
    <tr>
      <th scope="row" className="border-b border-rule px-3 py-2 align-top font-bold whitespace-nowrap">
        {row.label}
        {row.updatedBy && <span className="block text-xs font-normal text-ink-soft">by {row.updatedBy}</span>}
      </th>
      {(["enabled", "auditsPerUserDay", "usdPerUserDay", "usdPerUserMonth", "usdTotalDay"] as const).map(cell)}
      <td className="border-b border-rule px-3 py-2 align-top">
        <form id={formId} action={action}>
          <input type="hidden" name="scope" value={scope} />
          <input type="hidden" name="groupId" value={groupId ?? ""} />
          <input type="hidden" name="modelId" value={row.modelId ?? ""} />
          <Submit pending={pending} label={`Save ${row.label}`}>
            Save
          </Submit>
          <div className="mt-1 w-40">
            <Message state={state} />
          </div>
        </form>
      </td>
    </tr>
  );
}

// The deep audits per user per day knob of one level, outside the matrix (its own column).
export function DeepAuditsForm({ scope, groupId, view }: { scope: "global" | "group"; groupId: string | null; view: DeepLimitView }) {
  const [state, action, pending] = useActionState(saveDeepAudits, INITIAL);
  const src = view.effective.source;
  const set = scope === "global" ? src === "global" : src === "group";
  return (
    <form action={action} className="mt-3 flex flex-wrap items-end gap-3">
      <input type="hidden" name="scope" value={scope} />
      <input type="hidden" name="groupId" value={groupId ?? ""} />
      <div>
        <label htmlFor="deep-audits" className={label}>
          Deep audits per user per day
        </label>
        <input
          id="deep-audits"
          name="value"
          type="text"
          inputMode="numeric"
          autoComplete="off"
          placeholder="inherit"
          defaultValue={v(state, "value", view.stored === null ? "" : String(view.stored))}
          className={`${input} mt-1 w-32`}
          aria-invalid={!!err(state, "value")}
          aria-describedby={described(state, "value", "deep-audits", "deep-audits-hint deep-audits-eff")}
        />
        <FieldError id="deep-audits-err" msg={err(state, "value")} />
      </div>
      <Submit pending={pending}>Save</Submit>
      <p id="deep-audits-eff" className="basis-full text-sm">
        <span className={`sev ${view.effective.value > 0 ? "sev-low" : "sev-critical"} font-bold`}>Now {view.effective.value}</span>,{" "}
        {set ? "set here" : `from ${SOURCE_TEXT[src]}`}
      </p>
      <p id="deep-audits-hint" className="basis-full max-w-3xl text-sm text-ink-soft">
        0 turns deep audits off. Admins on the allow-list are not limited by this number. One deep audit may reserve at most half of what is left of the service&apos;s daily AI
        budget, and of the group&apos;s own when it sets one, so raise those to allow more deep audits a day.
      </p>
      <div className="basis-full">
        <Message state={state} />
      </div>
    </form>
  );
}

// ---------------------------------------------------------------------------------------------
// Users
// ---------------------------------------------------------------------------------------------

export function UserGroupForm({ userId, groups, groupId }: { userId: string; groups: Pick<GroupView, "id" | "name" | "isAnonymous">[]; groupId: string | null }) {
  const [state, action, pending] = useActionState(changeUserGroup, INITIAL);
  return (
    <form action={action} className="flex flex-wrap items-end gap-3">
      <input type="hidden" name="userId" value={userId} />
      <div>
        <label htmlFor="user-group" className={label}>
          Group
        </label>
        <select id="user-group" name="groupId" defaultValue={v(state, "groupId", groupId ?? "")} required className={`${input} mt-1`} aria-invalid={!!err(state, "groupId")} aria-describedby={described(state, "groupId", "user-group")}>
          {!groupId && <option value="">Choose a group</option>}
          {groups
            .filter((g) => !g.isAnonymous)
            .map((g) => (
              <option key={g.id} value={g.id}>
                {g.name}
              </option>
            ))}
        </select>
        <FieldError id="user-group-err" msg={err(state, "groupId")} />
      </div>
      <Submit pending={pending}>Change group</Submit>
      <div className="basis-full">
        <Message state={state} />
      </div>
    </form>
  );
}

export function UserStatusForm({ userId, status }: { userId: string; status: "active" | "suspended" }) {
  const [state, action, pending] = useActionState(changeUserStatus, INITIAL);
  const suspend = status === "active";
  return (
    <form action={action}>
      <input type="hidden" name="userId" value={userId} />
      <input type="hidden" name="status" value={suspend ? "suspended" : "active"} />
      <label htmlFor="status-reason" className={label}>
        {suspend ? "Reason for suspending (kept in the audit log; the user does not see it)" : "Note for the audit log (optional)"}
      </label>
      <textarea
        id="status-reason"
        name="reason"
        rows={2}
        maxLength={500}
        required={suspend}
        defaultValue={v(state, "reason", "")}
        className={`${input} mt-1 block w-full max-w-xl`}
        aria-invalid={!!err(state, "reason")}
        aria-describedby={described(state, "reason", "status-reason")}
      />
      <FieldError id="status-reason-err" msg={err(state, "reason")} />
      <div className="mt-3">
        <Submit pending={pending} tone={suspend ? "plain" : "ink"}>
          {suspend ? "Suspend this user" : "Reactivate this user"}
        </Submit>
      </div>
      <Message state={state} />
    </form>
  );
}

// ---------------------------------------------------------------------------------------------
// Groups
// ---------------------------------------------------------------------------------------------

function GroupFields({ state, name, description, prefix }: { state: ActionState; name: string; description: string; prefix: string }) {
  return (
    <>
      <div>
        <label htmlFor={`${prefix}-name`} className={label}>
          Name
        </label>
        <input
          id={`${prefix}-name`}
          name="name"
          required
          maxLength={60}
          defaultValue={v(state, "name", name)}
          className={`${input} mt-1 w-full max-w-xs`}
          aria-invalid={!!err(state, "name")}
          aria-describedby={described(state, "name", `${prefix}-name`)}
        />
        <FieldError id={`${prefix}-name-err`} msg={err(state, "name")} />
      </div>
      <div className="min-w-0 grow">
        <label htmlFor={`${prefix}-desc`} className={label}>
          Description (optional)
        </label>
        <input
          id={`${prefix}-desc`}
          name="description"
          maxLength={500}
          defaultValue={v(state, "description", description)}
          className={`${input} mt-1 w-full`}
          aria-invalid={!!err(state, "description")}
          aria-describedby={described(state, "description", `${prefix}-desc`)}
        />
        <FieldError id={`${prefix}-desc-err`} msg={err(state, "description")} />
      </div>
    </>
  );
}

export function CreateGroupForm() {
  const [state, action, pending] = useActionState(createGroupAction, INITIAL);
  return (
    <form action={action} className="mt-3 flex flex-wrap items-end gap-3">
      <GroupFields state={state} name="" description="" prefix="new-group" />
      <Submit pending={pending}>Create group</Submit>
      <div className="basis-full">
        <Message state={state} />
      </div>
    </form>
  );
}

export function RenameGroupForm({ group }: { group: Pick<GroupView, "id" | "name" | "description"> }) {
  const [state, action, pending] = useActionState(renameGroupAction, INITIAL);
  return (
    <form action={action} className="mt-3 flex flex-wrap items-end gap-3">
      <input type="hidden" name="groupId" value={group.id} />
      <GroupFields state={state} name={group.name} description={group.description} prefix="group" />
      <Submit pending={pending}>Save</Submit>
      <div className="basis-full">
        <Message state={state} />
      </div>
    </form>
  );
}

export function DeleteGroupForm({ group, defaultName }: { group: Pick<GroupView, "id" | "name" | "members">; defaultName: string }) {
  const [state, action, pending] = useActionState(deleteGroupAction, INITIAL);
  const who = group.members === 1 ? "its 1 member" : `its ${group.members} members`;
  return (
    <form action={action} className="mt-3">
      <input type="hidden" name="groupId" value={group.id} />
      <label className="flex items-start gap-2">
        <input type="checkbox" name="confirm" value="yes" required className="mt-1.5 size-4 accent-ink" aria-describedby={described(state, "confirm", "delete-confirm")} />
        <span>
          Delete {group.name}: move {who} to {defaultName} and remove this group&apos;s limits.
        </span>
      </label>
      <FieldError id="delete-confirm-err" msg={err(state, "confirm")} />
      <div className="mt-3">
        <Submit pending={pending} tone="plain">
          Delete group
        </Submit>
      </div>
      <Message state={state} />
    </form>
  );
}
