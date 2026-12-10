import { loadConfig } from '@piyre/config';
export const dynamic = 'force-dynamic';
export default function Home() {
  const config = loadConfig();
  return (
    <main>
      <p className="label">PIYRE / VOLANTIUS</p>
      <h1>PIYRE Comercios</h1>
      <p>Portal de comercios. Los saldos y retiros todavía no están habilitados.</p>
      <div className="notice" role="status">
        Entorno {config.mode}. Sin dinero real.
      </div>
    </main>
  );
}
