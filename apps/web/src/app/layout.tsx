import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import './globals.css';
import { Providers } from '../components/Providers';

export const metadata: Metadata = {
  title: 'Chancery — Post-Quantum Sealed OTC Desk',
  description:
    'Confidential bilateral dark RFQ and atomic DvP settlement on QoreChain Diana (Chain 9800) powered by ML-KEM-1024 QoreSeal and ML-DSA-87 precompile verification.',
  icons: { icon: '/favicon.svg' },
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <head>
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="anonymous" />
        <link
          rel="stylesheet"
          href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500;600&display=swap"
        />
      </head>
      <body className="min-h-screen bg-[#F7F8FA] text-[#0C0D0D] font-sans antialiased">
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}
