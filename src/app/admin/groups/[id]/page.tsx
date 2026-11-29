import { Suspense } from "react";
import { GroupBody } from "../../_views/groups";
import { Loading } from "../../_ui/frame";

export default function Page({ params }: PageProps<"/admin/groups/[id]">) {
  return (
    <Suspense fallback={<Loading />}>
      <GroupBody params={params} />
    </Suspense>
  );
}
