import { loadConfig } from '@piyre/config';
export const dynamic = 'force-dynamic';
export default function Home() {
  const config = loadConfig();
  return (
    <main>
      <p className="label">PIYRE / VOLANTIUS</p>
      <h1>PIYRE Administración</h1>
      <p>Operación de plataforma. Autenticación y autorización se implementarán en F03.</p>
      <div className="notice" role="status">
        Entorno {config.mode}. Sin dinero real.
      </div>
    </main>
  );
}
