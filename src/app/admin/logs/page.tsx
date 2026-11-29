import { Suspense } from "react";
import { LogsBody } from "../_views/logs";
import { Loading } from "../_ui/frame";

export default function Page({ searchParams }: PageProps<"/admin/logs">) {
  return (
    <Suspense fallback={<Loading />}>
      <LogsBody searchParams={searchParams} />
    </Suspense>
  );
}
