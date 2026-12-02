import type { Config } from 'tailwindcss';

const config: Config = {
  content: ['./src/**/*.{js,ts,jsx,tsx,mdx}'],
  theme: {
    extend: {
      colors: {
        seal: {
          ground: '#F7F8FA',
          surface: '#FFFFFF',
          elevated: '#F1F5F9',
          border: '#E2E8F0',
          borderActive: '#CBD5E1',
          ink: '#0C0D0D',
          heading: '#0F172A',
          secondary: '#475569',
          muted: '#64748B',
          ember: '#FF4D1C',
          emberHover: '#E03E11',
          amber: '#B45309',
          amberBg: '#FFFBEB',
          amberBorder: '#FDE68A',
          peacockBg: '#ECFDF5',
          peacockMint: '#F0FDFA',
          peacockBorder: '#99F6E4',
          peacockTeal: '#1C9BB8',
          peacockInk: '#0F766E',
          slashBg: '#FEF2F2',
          slashBorder: '#FECACA',
          slashInk: '#A10E0E',
        },
      },
      fontFamily: {
        display: ['Aeonik', 'var(--font-inter)', 'Inter', 'sans-serif'],
        sans: [
          'var(--font-inter)',
          'Inter',
          '-apple-system',
          'BlinkMacSystemFont',
          'sans-serif',
        ],
        mono: [
          'var(--font-mono)',
          'JetBrains Mono',
          'ui-monospace',
          'monospace',
        ],
      },
      transitionTimingFunction: {
        seal: 'cubic-bezier(0.16, 1, 0.3, 1)',
      },
    },
  },
  plugins: [],
};

export default config;
