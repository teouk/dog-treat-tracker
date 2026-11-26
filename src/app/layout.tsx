import type { Metadata } from "next";
import { Archivo } from "next/font/google";
import "./globals.css";
import { Providers } from "@/components/Providers";

/*
 * One family, used across its width axis: wide for figures and the
 * wordmark, narrow for SKU codes. latin-ext covers the Turkish product
 * names that come in from the master workbook.
 */
const archivo = Archivo({
  variable: "--font-archivo",
  subsets: ["latin", "latin-ext"],
  axes: ["wdth"],
});

export const metadata: Metadata = {
  title: "Glorious Treats & Chews Inventory",
  description: "Dog treats & chews inventory management",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    // Dark is the default working theme; the script only removes it for
    // someone who has explicitly switched to light, so dark never flashes.
    <html lang="en" className="dark" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: `
          (function() {
            try {
              if (localStorage.getItem('theme') === 'light') {
                document.documentElement.classList.remove('dark');
              }
            } catch (e) {}
          })();
        `}} />
      </head>
      <body className={`${archivo.variable} antialiased`}>
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}
