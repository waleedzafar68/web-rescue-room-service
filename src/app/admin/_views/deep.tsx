import { notFound } from "next/navigation";
import { getDb } from "@/lib/db";
import { getDeepAudit } from "@/lib/deep/store";
import { DeepReport } from "../../_ui/deep-report";
import { adminPage } from "../_lib/gate";
import { AdminFrame, NoDatabase } from "../_ui/frame";

// Any user's deep audit, read only: no polling and no cancel (base null). Linked from the run ledger.
export async function DeepBody({ params }: { params: Promise<{ id: string }> }) {
  const a = await adminPage("/admin/deep/[id]");
  const who = a.user.email ?? a.user.id;
  const db = getDb();
  if (!db)
    return (
      <AdminFrame section="logs" who={who} title="Deep audit">
        <NoDatabase />
      </AdminFrame>
    );
  const { id } = await params;
  const view = await getDeepAudit(db, id, { admin: true });
  if (!view) notFound();
  return (
    <AdminFrame section="logs" who={who} title="Deep audit">
      <div className="mt-6">
        <DeepReport initial={view} base={null} pagesBase={`/admin/deep/${view.id}/pages`} pdfHref={`/admin/deep/${view.id}/pdf`} />
      </div>
    </AdminFrame>
  );
}
