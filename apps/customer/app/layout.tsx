import type { ReactNode } from 'react';
import './style.css';
export const dynamic = 'force-dynamic';
export const metadata = { title: 'PIYRE | customer', description: 'Fundación sandbox de PIYRE' };
export default function Layout({ children }: { children: ReactNode }) {
  return (
    <html lang="es-MX">
      <body>{children}</body>
    </html>
  );
}
