import { loadConfig } from '@piyre/config';
export const dynamic = 'force-dynamic';
export default function Home() {
  const config = loadConfig();
  return (
    <main>
      <p className="label">PIYRE / VOLANTIUS</p>
      <h1>Pide. Aparta. Paga. Recoge.</h1>
      <p>Portal de consumidores. El catálogo y checkout se implementarán en fases posteriores.</p>
      <div className="notice" role="status">
        Entorno {config.mode}. Sin dinero real.
      </div>
    </main>
  );
}
