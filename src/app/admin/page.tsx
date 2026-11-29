import { Suspense } from "react";
import { OverviewBody } from "./_views/overview";
import { Loading } from "./_ui/frame";

export default function Page() {
  return (
    <Suspense fallback={<Loading />}>
      <OverviewBody />
    </Suspense>
  );
}
