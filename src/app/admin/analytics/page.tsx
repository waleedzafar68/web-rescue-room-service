import { Suspense } from "react";
import { AnalyticsBody } from "../_views/analytics";
import { Loading } from "../_ui/frame";

export default function Page() {
  return (
    <Suspense fallback={<Loading />}>
      <AnalyticsBody />
    </Suspense>
  );
}
