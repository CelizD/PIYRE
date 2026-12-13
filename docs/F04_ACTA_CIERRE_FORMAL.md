# Acta de cierre formal — F04 PIYRE v1.1

**Fecha:** 2026-12-13 (Tijuana). **Responsable del proyecto:** Volantius / CelizD.

**Decisión técnica:** GO para desarrollo de F05 exclusivamente en sandbox cuando el CI de F04.06 esté aprobado en rama, PR y main integrado. NO-GO producción, cobros reales, retiros reales, scheduler o piloto con comercios conectados. La solicitud de cierre no equivale a aprobación de riesgos de producción ni revisión independiente.

## Evidencia y aceptación

- Baseline: F04.05 integrada en `18cab25388c3a833bdc6ebd1ce2c9dd8ed0fcf2a`, [CI aprobado](https://github.com/CelizD/PIYRE/actions/runs/49139569782).
- Bloques F04.01 a F04.05: [onboarding](F04_01_MERCHANT_ONBOARDING.md), [sucursales](F04_02_BRANCH_MANAGEMENT.md), [catálogo](F04_03_CATALOG_MANAGEMENT.md), [descubrimiento](F04_04_PUBLIC_DISCOVERY.md), [onboarding financiero](F04_05_FINANCIAL_ONBOARDING.md).
- F04.06: [auditoría integral, trazabilidad, riesgos y rollback](F04_06_INTEGRAL_AUDIT.md). Prueba integrada en `packages/db/src/f04-closure-check.ts`; artifact `artifacts/f04/closure.json`. El PR de rama `codex/f04-06-integral-audit` conserva SHA candidato, sus ejecuciones y fusión. El CI de main debe reproducir la evidencia. Esta acta es efectiva solo si se verifican esos resultados; no acredita por sí sola ningún test.
- [Manifiesto SHA256](F04_MIGRATIONS.sha256): 18 migraciones, 77 tablas de negocio RLS esperadas y restore validado en CI. Sin nuevas migraciones en el cierre.

## Desviaciones y límites explícitos

- AT-039 parcial: se verifica conservación y bloqueo de nuevas ventas con saldo no cero, pero no se resuelven obligaciones contractuales reales. No se declara aprobado AT-039 completo.
- AT-015 parcial: portales base y pruebas de navegador; flujo visual de comercio/consumidor y auditoría de accesibilidad completa F10/F13. Flujo transversal actual servidor/DB/controlador HTTP, no E2E de UI completa.
- Supabase Auth alojado, PSP hosted, KYC, retiro elegible bajo suspensión, notificaciones, Storage, pentest y gates regulatorios continúan pendientes. No hay alta de infraestructura, ni aprobación financiera/legal independiente. Los riesgos con severidad alta/crítica quedan bloqueadores de exposición real, aceptables únicamente como trabajo fuera del alcance del sandbox aislado.
- Tags de lanzamiento, dinero y despliegue productivo no autorizados. `PIYRE_MODE=sandbox`, `COLLECTION_LIVE=false`, `PAYOUT_LIVE=false`, `SCHEDULED_PAYOUTS=false`.

## Salida y preparación F05

F05.01 inventario; F05.02 cupos; F05.03 reservas; F05.04 expiración/abuso; F05.05 independencia stock/cupo y disponibilidad financiera; F05.06 pruebas y cierre. Entrada: F04 sandbox validada y CI verde, sin cambios de producción. Véase [preparación F05](F05_ENTRY.md). No afirmar F05 implementada; el siguiente bloque es F05.01.
