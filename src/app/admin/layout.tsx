import type { Metadata } from "next";

// Static on purpose: nothing here names the dashboard. Each page checks requireAdmin() inside its
// own Suspense boundary and shows the plain 404 page to anyone else.
export const metadata: Metadata = { robots: { index: false, follow: false } };

export default function AdminLayout({ children }: LayoutProps<"/admin">) {
  return children;
}
