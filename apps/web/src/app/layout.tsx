import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import './globals.css';
import { Providers } from '../components/Providers';

export const metadata: Metadata = {
  title: 'QoreDark — Post-Quantum Dark RFQ & Sealed OTC Desk',
  description:
    'Confidential bilateral dark RFQ and atomic DvP settlement on QoreChain Diana (Chain 9800) powered by ML-KEM-1024 QoreSeal and ML-DSA-87 precompile verification.',
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" className="dark">
      <body className="min-h-screen bg-[#070B12] text-[#E6EDF7] font-sans antialiased selection:bg-emerald-500/30 selection:text-emerald-200">
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}
