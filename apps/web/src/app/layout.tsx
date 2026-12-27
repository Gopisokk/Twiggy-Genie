import type { Metadata } from 'next';
import { DM_Sans } from 'next/font/google';
import './globals.css';
import { AuthProvider } from '@/components/auth-context';
import { Navbar } from '@/components/navbar';

const dmSans = DM_Sans({
  subsets: ['latin'],
  weight: ['400', '500', '600', '700'],
  variable: '--font-dm-sans',
  display: 'swap',
});

export const metadata: Metadata = {
  title: 'Twiggy Genie — Food delivery, thoughtfully tailored',
  description:
    'Browse trusted local restaurants, order by chat or voice, plan group meals, and dine safely around your diet and allergies.',
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" className={dmSans.variable}>
      <body className="min-h-screen bg-canvas text-ink-900 font-sans">
        <AuthProvider>
          <Navbar />
          <main className="pb-20 md:pb-8">{children}</main>
        </AuthProvider>
      </body>
    </html>
  );
}
