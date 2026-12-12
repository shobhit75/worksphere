import "./globals.css";
import type { ReactNode } from "react";

export const metadata = {
  title: "WorkSphere",
  description: "Multi-tenant project management and workflow automation",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
