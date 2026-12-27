import type { Config } from 'tailwindcss';

const config: Config = {
  content: [
    './src/pages/**/*.{js,ts,jsx,tsx,mdx}',
    './src/components/**/*.{js,ts,jsx,tsx,mdx}',
    './src/app/**/*.{js,ts,jsx,tsx,mdx}',
  ],
  theme: {
    extend: {
      colors: {
        canvas: '#FBF9F6',
        surface: '#FFFFFF',
        linen: '#F4F0EA',
        line: '#E8E2D9',
        brand: {
          50: '#FFF4EE',
          100: '#FDE7DA',
          200: '#FBD0B8',
          500: '#C2410C',
          600: '#A93809',
          700: '#8A2C06',
        },
        ink: {
          900: '#1C1917',
          700: '#44403C',
          500: '#57534E',
          400: '#78716C',
          300: '#A8A29E',
        },
        herb: {
          50: '#F0FDF4',
          200: '#BBF7D0',
          600: '#15803D',
          700: '#166534',
        },
      },
      fontFamily: {
        sans: ['var(--font-dm-sans)', 'system-ui', '-apple-system', 'sans-serif'],
        mono: ['ui-monospace', 'SFMono-Regular', 'Menlo', 'monospace'],
      },
      boxShadow: {
        card: '0 1px 2px rgba(28, 25, 23, 0.04)',
        soft: '0 4px 20px rgba(28, 25, 23, 0.06)',
      },
    },
  },
  plugins: [],
};

export default config;
