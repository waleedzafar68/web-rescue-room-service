import { Suspense } from "react";
import { UsersBody } from "../_views/users";
import { Loading } from "../_ui/frame";

export default function Page({ searchParams }: PageProps<"/admin/users">) {
  return (
    <Suspense fallback={<Loading />}>
      <UsersBody searchParams={searchParams} />
    </Suspense>
  );
}
