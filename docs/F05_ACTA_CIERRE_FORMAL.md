# Acta de cierre formal — F05 PIYRE v1.1

**Fecha:** 2026-12-13 (Tijuana). **Responsable del proyecto:** Volantius / CelizD.

**Decisión técnica:** GO para comenzar F06 en sandbox exclusivamente, efectivo cuando el CI de F05.06 esté aprobado en rama, PR y main integrado. NO-GO producción, dinero real, pagos programados, infraestructura alojada o piloto con comerciantes reales. Solicitud de cierre del responsable no equivale a revisión independiente ni aprobación de riesgos de producción.

## Evidencia y aceptación

- Baseline F05.05: `ea60e2438ee559ae9cb0ed40d45ab90f40ab8b91`, [CI main aprobado](https://github.com/CelizD/PIYRE/actions/runs/49147961873).
- F05.01 [Inventario](F05_01_INVENTORY_MANAGEMENT.md), F05.02 [capacidad](F05_02_PICKUP_CAPACITY.md), F05.03 [apartados](F05_03_ATOMIC_RESERVATIONS.md), F05.04 [expiración](F05_04_EXPIRY_ABUSE.md), F05.05 [independencia financiera](F05_05_FINANCIAL_ISOLATION.md).
- F05.06 [auditoría, matriz, riesgos, métricas, runbook y rollback](F05_06_INTEGRAL_AUDIT.md). Exige 4/4 AT críticos de F05, seis evidencias del mismo SHA, 23 migraciones y 84 tablas RLS, regresiones, restore y CI completo. Artifact `artifacts/f05/closure.json`. La rama `codex/f05-06-integral-audit` y su PR conservan SHA, CI candidato y fusión, y el CI del commit de main reproduce el resultado. Esta acta no declara éxito por sí sola.
- [Manifiesto SHA256](F05_MIGRATIONS.sha256): 23 migraciones; sin nuevas migraciones en cierre. El gate comprueba hashes en repo y PostgreSQL. No sustituye evidencias de staging/productivo.

## Límites y desviaciones

- Operación integral de backend/PostgreSQL y fronteras de sesión sintética; sin UI integrada de reservas, PSP/IdP externos ni pruebas de carga productiva. Cero deadlocks observados en el escenario, no garantía general. Métricas de fixtures, no SLO.
- F06 cotización, checkout y snapshots; F07 captura PSP real, conciliación y refund; F08 QR real, aviso/no-show versionado y evidencia; F09 disponibilidad, lotes, retenciones y retiros; F11/F12 proveedores/contratos; F13–F15 pruebas de escala, producción y piloto. No se autoriza dinero real, no se libera PENDING automáticamente, ni se cambia política comercial.
- Permanecen AT-015 y AT-039 parciales del acta F04. Riesgos de producción no aceptados; propietarios y gates propuestos en matriz F05.06. No se autoriza revisión de terceros por inferencia.
- Flags: `PIYRE_MODE=sandbox`, `COLLECTION_LIVE=false`, `PAYOUT_LIVE=false`, `SCHEDULED_PAYOUTS=false`. Sin acceso a Supabase externo ni altas de infraestructura.

## Salida y preparación de F06

Ver [entrada F06](F06_ENTRY.md). F06.01 carrito es el siguiente bloque; la preparación no implementa checkout ni inicia órdenes reales.
