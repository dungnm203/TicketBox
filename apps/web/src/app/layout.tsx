import type { Metadata } from 'next';
import type { ReactNode } from 'react';

export const metadata: Metadata = {
  title: 'Ticketbox — Concurrency, Scaling & CAP Lab',
  description: 'Giao diện tối giản kiểm chứng đặt vé, race condition và CAP',
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="vi">
      <body style={{ fontFamily: 'system-ui, sans-serif', margin: 0, padding: '24px' }}>
        {children}
      </body>
    </html>
  );
}
