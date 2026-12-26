import "./global.css";
import type { Metadata } from "next";
import type { ReactNode } from "react";
import { Provider } from "@/components/provider";

export const metadata: Metadata = {
  title: { template: "%s | Seifert", default: "Seifert" },
  description:
    "Seifert runs Terraform plans and applies on behalf of its users, with approvals and an audit trail.",
};

export default function Layout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <body className="flex flex-col min-h-screen">
        <Provider>{children}</Provider>
      </body>
    </html>
  );
}
