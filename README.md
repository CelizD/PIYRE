# PIYRE

Pide. Aparta. Paga. Recoge. — Volantius.
F00 cerrada para sandbox. F01 fundación técnica; F03 cierre sandbox según [acta formal](docs/F03_ACTA_CIERRE_FORMAL.md). F04 cierre técnico sandbox según [acta formal](docs/F04_ACTA_CIERRE_FORMAL.md), efectiva con CI aprobado y fusión; F05 cierre técnico sandbox según [acta formal](docs/F05_ACTA_CIERRE_FORMAL.md), efectiva con CI aprobado y fusión: [F05.01 Inventario](docs/F05_01_INVENTORY_MANAGEMENT.md), [F05.02 Cupos](docs/F05_02_PICKUP_CAPACITY.md), [F05.03 Reservas](docs/F05_03_ATOMIC_RESERVATIONS.md), [F05.04 Expiración](docs/F05_04_EXPIRY_ABUSE.md), [F05.05 Independencia financiera](docs/F05_05_FINANCIAL_ISOLATION.md), [F05.06 Auditoría integral](docs/F05_06_INTEGRAL_AUDIT.md). [F06 en desarrollo](docs/F06_ENTRY.md): [F06.01 Carrito](docs/F06_01_CART_MANAGEMENT.md), [F06.02 Cotización](docs/F06_02_QUOTE_ENGINE.md). No dinero real. Node 24.22.3, pnpm 10.34.9.

## Desarrollo

```sh
corepack enable
corepack prepare pnpm@10.34.9 --activate
pnpm install --frozen-lockfile
cp .env.example .env
docker compose up -d --wait
pnpm dev
```

Windows PowerShell: Copy-Item .env.example .env. Docker Desktop requiere estar iniciado.
Puertos locales 3100 customer, 3101 merchant, 3102 admin, 3103 api, 3104 worker; PostgreSQL 55432. /health liveness, /ready readiness; API y worker requieren PostgreSQL. Sin DB responden 503. No se procesan pedidos, pagos ni retiros.

## Verificación

```sh
pnpm check
pnpm audit --audit-level high
pnpm sbom
pnpm smoke
pnpm exec playwright install chromium
pnpm test:e2e
docker compose down
```

Revisar docs/F00_STATUS.md, docs/F01_SCOPE.md y AGENTS.md. Mantener flags live apagados. Dependencias exactas y lock. No se ha otorgado licencia abierta de este código; derechos reservados por su titular.
