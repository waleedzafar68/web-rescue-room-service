// The per-model knobs matrix for one scope: rows are All models plus each model, columns the five
// knobs. Each cell is the value stored at this level (empty: inherit) and the value in effect, with
// where it comes from.

import type { LimitsMatrix } from "@/lib/admin";
import { LimitsRow } from "./forms";
import { TableRegion, th } from "./frame";

export function LimitsTable({ matrix }: { matrix: LimitsMatrix }) {
  const group = matrix.scope === "group";
  const totalLabel = group ? "$ group total per day" : "$ service total per day";
  return (
    <TableRegion
      id="limits-caption"
      caption={group ? `Limits for ${matrix.groupName}` : "Global limits"}
      note="An empty field inherits. Under each field: the value in effect and where it comes from. Audits and dollars are per user unless the column says total."
    >
      <thead>
        <tr>
          <th scope="col" className={th}>
            Model
          </th>
          <th scope="col" className={th}>
            Enabled
          </th>
          <th scope="col" className={th}>
            Audits per user per day
          </th>
          <th scope="col" className={th}>
            $ per user per day
          </th>
          <th scope="col" className={th}>
            $ per user per month
          </th>
          <th scope="col" className={th}>
            {totalLabel}
          </th>
          <th scope="col" className={th}>
            <span className="sr-only">Save</span>
          </th>
        </tr>
      </thead>
      <tbody>
        {matrix.rows.map((row) => (
          <LimitsRow
            key={row.modelId ?? "all"}
            scope={matrix.scope}
            groupId={matrix.groupId}
            row={row}
            level={group ? (row.modelId ? "group+model" : "group") : row.modelId ? "global+model" : "global"}
            totalLabel={totalLabel}
          />
        ))}
      </tbody>
    </TableRegion>
  );
}
