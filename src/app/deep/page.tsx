import type { Metadata } from "next";
import { DeepRoom } from "../_ui/deep-room";

export const metadata: Metadata = {
  title: "Deep audit · Web Rescue Room",
  description: "Crawl a whole website, audit every page, and get one repair plan for the site.",
};

export default function DeepPage() {
  return <DeepRoom />;
}
