# PIYRE v1.1 — F02.07 acta de cierre técnico sandbox

Fecha: 2026-12-10 (Tijuana). Alcance: F02.01–F02.07, PostgreSQL local, datos sintéticos. Base main 463efb42bf043a0318b7d06d01b9ecb9a65572ab, PR #2 fusionado; CI main 48480850877 exitoso. Esta acta es candidata hasta CI del presente PR y aceptación.

## Evidencias y criterios

| Bloque | Evidencia                                                                                          |
| ------ | -------------------------------------------------------------------------------------------------- |
| F02.01 | Nueve migraciones, instalación limpia, upgrade F01, replay, FK y checks; manifiesto SHA256         |
| F02.02 | AT-010, nueve logins, 63 tablas RLS; IdP no acreditado                                             |
| F02.03 | AT-001/002/003, 50 concurrentes, caducidad e idempotencia                                          |
| F02.04 | Outbox/inbox, fencing, retry, DLQ, auditoría                                                       |
| F02.05 | AT-032 SQL, AT-036 reconstrucción; destinos y lotes                                                |
| F02.06 | AT-021/022/029/031 SQL, rollback, journal y proyección                                             |
| F02.07 | Dump lógico, restore a BD nueva, fingerprints, catálogo/ACL, planes y replay de retiro en revisión |

CI genera artifacts/f02: catálogo con columnas, restricciones, políticas, índices, grants y funciones; fingerprints de tablas, digest backup, comprobación manifiesto y planes JSON con ANALYZE/BUFFERS. El dump no se publica y se elimina. Los roles son globales al clúster, el restore usa el mismo clúster; migración de roles a otro clúster, PITR, RPO/RTO de producción y recuperación de credenciales no acreditados. SQL se valida con ejecución real PostgreSQL y checks de catálogo, no linter estilístico independiente. Los planes con fixtures no prueban escalabilidad ni latencia real.

## Operación y recuperación

Ejecutar el workflow completo sandbox, luego bash scripts/f02-restore.sh con las mismas variables CI. Crea una base nueva de nombre fijo y falla si existe, verifica hashes antes del dump, restaura con --single-transaction y --exit-on-error. Compara los 63 fingerprints y catálogo, verifica retiro comprometido en revisión, repite reserva sin nuevo asiento ni outbox y comprueba que no existan intentos PSP. Elimina únicamente destino creado por el script; conserva fuente. No ejecutar contra producción.

## Restricciones y pendientes

- F03: puente IdP-principal, sesión, MFA, roles del servicio y autorización efectiva de comandos.
- Finanzas: ajustes de fixture no son API de negocio; validación de pago original, deuda, revisión dual, quote y fee policy, límites, mandato real y programación, transición dispatch/UNKNOWN/retorno, conciliación PSP y outbox externo.
- F11–F15: integración PSP, revisión jurídica/fiscal/privacidad, seguridad y go/no-go antes de activar cobro o retiro real.
- Protección de ramas/CI negativo inducido no acreditada por acceso administrativo; no se declara resuelto.
- Restore durante envío real no acreditado; únicamente revisión sandbox sin intento. No se autoriza producción.

Decisión técnica: candidato a cierre sandbox condicionado al CI. No activar COLLECTION_LIVE ni PAYOUT_LIVE. Integrar por PR con autorización; preservar históricos y migraciones aplicadas.
