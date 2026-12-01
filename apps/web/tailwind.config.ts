import type { Config } from 'tailwindcss';

const config: Config = {
  content: ['./src/**/*.{js,ts,jsx,tsx,mdx}'],
  theme: {
    extend: {
      colors: {
        seal: {
          ground: '#0C0D0D',
          surface: '#0F172A',
          elevated: '#162033',
          border: '#243247',
          borderActive: '#475569',
          ink: '#F1F5F9',
          secondary: '#CBD5E1',
          muted: '#94A3B8',
          ember: '#FF4D1C',
          emberHover: '#E03E11',
          amber: '#FFB347',
          peacockBg: '#0B3D2E',
          peacockBorder: '#0F766E',
          peacockTeal: '#1C9BB8',
          peacockInk: '#34D399',
          slashBg: '#3A0A0A',
          slashBorder: '#A10E0E',
          slashInk: '#FF6B4A',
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
