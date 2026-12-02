import { Suspense } from "react";
import { DeepBody } from "../../_views/deep";
import { Loading } from "../../_ui/frame";

export default function Page({ params }: PageProps<"/admin/deep/[id]">) {
  return (
    <Suspense fallback={<Loading />}>
      <DeepBody params={params} />
    </Suspense>
  );
}
