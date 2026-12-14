import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { connection } from 'next/server';
import './globals.css';

export const metadata: Metadata = {
  title: 'GetStudy',
  description: 'Your academic workspace.',
};

export default async function RootLayout({ children }: { children: ReactNode }) {
  // Opt into per-request dynamic rendering so Next.js injects the request CSP nonce
  // from src/proxy.ts onto all framework and RSC hydration scripts.
  await connection();
  return (
    <html lang="en" data-scroll-behavior="smooth" className="dark">
      <head>
        <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="anonymous" />
        <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Instrument+Serif:ital@1&family=Plus+Jakarta+Sans:wght@400;500;600;700;800&family=Syne:wght@700&display=swap" />
      </head>
      <body className="bg-black text-zinc-200 antialiased m-0 p-0 selection:bg-white selection:text-black">{children}</body>
    </html>
  );
}
