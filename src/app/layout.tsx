import type { Metadata } from 'next';
import { Instrument_Serif, Plus_Jakarta_Sans, Space_Grotesk } from 'next/font/google';
import type { ReactNode } from 'react';
import { connection } from 'next/server';
import './globals.css';

const plusJakartaSans = Plus_Jakarta_Sans({
  subsets: ['latin'],
  weight: ['400', '500', '600', '700', '800'],
  variable: '--font-jakarta',
  display: 'swap',
});

const spaceGrotesk = Space_Grotesk({
  subsets: ['latin'],
  weight: ['500', '600', '700'],
  variable: '--font-space',
  display: 'swap',
});

const instrumentSerif = Instrument_Serif({
  subsets: ['latin'],
  weight: ['400'],
  style: ['italic'],
  variable: '--font-instrument',
  display: 'swap',
});

export const metadata: Metadata = {
  title: 'GetStudy',
  description: 'Your academic workspace.',
};

export default async function RootLayout({ children }: { children: ReactNode }) {
  // Opt into per-request dynamic rendering so Next.js injects the request CSP nonce
  // from src/proxy.ts onto all framework and RSC hydration scripts.
  await connection();
  return (
    <html
      lang="en"
      data-scroll-behavior="smooth"
      className={`dark ${plusJakartaSans.variable} ${spaceGrotesk.variable} ${instrumentSerif.variable}`}
    >
      <body className="bg-black text-zinc-200 antialiased m-0 p-0 selection:bg-white selection:text-black">{children}</body>
    </html>
  );
}
