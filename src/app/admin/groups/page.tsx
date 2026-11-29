import { Suspense } from "react";
import { GroupsBody } from "../_views/groups";
import { Loading } from "../_ui/frame";

export default function Page({ searchParams }: PageProps<"/admin/groups">) {
  return (
    <Suspense fallback={<Loading />}>
      <GroupsBody searchParams={searchParams} />
    </Suspense>
  );
}
