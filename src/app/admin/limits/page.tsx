import { Suspense } from "react";
import { LimitsBody } from "../_views/limits";
import { Loading } from "../_ui/frame";

export default function Page() {
  return (
    <Suspense fallback={<Loading />}>
      <LimitsBody />
    </Suspense>
  );
}
