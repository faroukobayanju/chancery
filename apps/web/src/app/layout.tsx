import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { Inter, JetBrains_Mono } from 'next/font/google';
import './globals.css';
import { Providers } from '../components/Providers';

const inter = Inter({
  subsets: ['latin'],
  weight: ['400', '500', '600', '700'],
  variable: '--font-inter',
  display: 'swap',
});

const jetbrainsMono = JetBrains_Mono({
  subsets: ['latin'],
  weight: ['400', '500', '600'],
  variable: '--font-mono',
  display: 'swap',
});

export const metadata: Metadata = {
  title: 'SealDesk — Post-Quantum Sealed OTC Desk',
  description:
    'Confidential bilateral dark RFQ and atomic DvP settlement on QoreChain Diana (Chain 9800) powered by ML-KEM-1024 QoreSeal and ML-DSA-87 precompile verification.',
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" className={`dark ${inter.variable} ${jetbrainsMono.variable}`}>
      <body className="min-h-screen bg-[#0C0D0D] text-[#F1F5F9] font-sans antialiased">
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}
