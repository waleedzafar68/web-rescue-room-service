import { Suspense } from "react";
import { UserBody } from "../../_views/user";
import { Loading } from "../../_ui/frame";

export default function Page({ params }: PageProps<"/admin/users/[id]">) {
  return (
    <Suspense fallback={<Loading />}>
      <UserBody params={params} />
    </Suspense>
  );
}
