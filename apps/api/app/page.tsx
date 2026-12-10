import { loadConfig } from '@piyre/config';
export const dynamic = 'force-dynamic';
export default function Home() {
  const config = loadConfig();
  return (
    <main>
      <p className="label">PIYRE / VOLANTIUS</p>
      <h1>PIYRE API</h1>
      <p>Servicio base de contratos y salud.</p>
      <div className="notice" role="status">
        Entorno {config.mode}. Sin dinero real.
      </div>
    </main>
  );
}
