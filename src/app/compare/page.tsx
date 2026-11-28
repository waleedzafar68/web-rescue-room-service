import type { Metadata } from "next";
import { CompareRoom } from "../_ui/compare-room";

export const metadata: Metadata = {
  title: "Compare models · Web Rescue Room",
  description: "Run the same website audit on two to four AI models and see where their repair plans agree.",
};

export default function Compare() {
  return <CompareRoom />;
}
