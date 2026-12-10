# AGENTS.md — PIYRE

## Instrucciones de desarrollo

Leer README, spec maestra, ADRs, fase vigente, BR y pruebas antes de cambiar archivos. Mantener alcance del bloque, no saltar fases. Usar rama codex/fXX-bloque y commits descriptivos; no forzar push ni eludir protecciones.

## Normas

TypeScript estricto; dinero bigint/serialización string, nunca float; validación server-side; tenant y branch derivados de autorización; no secretos/PII en repositorio/logs; dependencias fijadas; eventos y mutaciones idempotentes; migraciones compatibles y reproducibles.

## Validaciones

Ejecutar install congelado, lint, format check, typecheck, unit, integration, contracts, e2e, build, security y migraciones según cambios. Registrar comandos reales, resultados, SHA y CI. Fallo implica corregir y volver a ejecutar; no declarar éxito por inferencia. Datos sintéticos y PSP sandbox por defecto.

## Cambios prohibidos sin aprobación adecuada

Cobros reales, liquidaciones reales, acceso prod, desactivar controles, cambios irreversibles de datos, publicación o merge fuera de permisos. No introducir delivery o wallet sin ADR.

## Entrega de bloque

Resumen, archivos, pruebas, evidencia CI, riesgos/limitaciones, impacto datos y rollback, estado de aceptación. Mantener documentación y manifiesto. No marcar cerrado sin aceptación.

## Reglas adicionales v1.1

Leer BR-13–32, FINANCIAL_ENGINE y PAYOUT_PROVIDER_COMPLIANCE antes de tocar dinero. PSP sandbox y adapter fake por defecto; no usar cuenta bancaria de Volantius como intermediario. Journal inmutable, buckets y proyección transaccionales, saldo retirable validado con PSP, sin cross-tenant. No reintentar payout UNKNOWN ni acceder a datos bancarios completos. No editar ledger; compensar con evento y autorización. Ejecutar AT-021–044 aplicables, revisar ageing, outbox, reconciliación y restore. Cambiar collection_live/payout_live requiere autorización explícita separada, validación jurídica y contractual y cierre F14. No modificar condiciones comerciales sin versionado.
