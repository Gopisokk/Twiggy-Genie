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
        brand: {
          50: '#fff5f0',
          100: '#ffe7db',
          200: '#ffcab3',
          500: '#fc8019',
          600: '#e8670a',
          700: '#c24f08',
        },
        ink: {
          900: '#171a29',
          700: '#3d4152',
          500: '#686b78',
          300: '#93959f',
        },
      },
      fontFamily: {
        sans: ['var(--font-plus-jakarta)', 'system-ui', 'sans-serif'],
        mono: ['var(--font-jetbrains-mono)', 'monospace'],
      },
      boxShadow: {
        soft: '0 8px 30px rgba(23, 26, 41, 0.06)',
        card: '0 2px 12px rgba(23, 26, 41, 0.05)',
      },
    },
  },
  plugins: [],
};

export default config;
