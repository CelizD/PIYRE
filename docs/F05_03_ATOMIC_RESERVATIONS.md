# F05.03 — Reservas atómicas (sandbox)

Entrada: F05.02 integrada en `e3a55ee7e23a72a5d32d3b3cdae42d9b6db34e34`, [CI main](https://github.com/CelizD/PIYRE/actions/runs/49144442368). BR-01/02/03, ADR-004/011/012/020, AT-001 y regresiones AT-002/003/010/016.

## Diseño y seguridad

- Migración 0021 aditiva: política de reserva por sucursal, historial inmutable, versión CAS, clave idempotente y auditoría. Snapshot por reserva nueva: instante UTC, versión de política, TTL y límite vigentes. Histórico conserva datos y snapshot NULL (no inventar versiones previas).
- Default de diseño 10 minutos, cinco apartados ACTIVE por consumidor/sucursal; configuración sandbox de 1–30 minutos y 1–10 apartados, únicamente OWNER AAL2 de comercio aprobado y sucursal activa. MANAGER con grant exacto puede consultar política, no editar. Son límites técnicos propuestos, no políticas comerciales aprobadas para producción. Versionar cambios; no modificar retroactivamente expiración, reservas ni compromiso de stock/cupo; reducir el límite no cancela apartados. La expiración nunca supera inicio del cupo.
- El consumidor no envía TTL, límite, identidad, precio ni estado. El broker verifica la sesión y usa actor ligado en DB. La reserva de 1–50 SKU distintos y cantidades enteras de 1–1000 se ejecuta en una transacción PostgreSQL: todos los SKU en orden UUID, cupo habilitado, horario vigente, restricciones de catálogo, existencia y capacidad. Reserva, líneas, cupo, movimientos, evento outbox y auditoría existentes se confirman juntos. El error revierte cantidades, versiones y todos los registros, sin cobro.
- Identidad y clave reaprovechan unicidad de F02 (tenant, consumidor, clave); ordenar SKU y cantidades hace replay canónico. Repetición idéntica devuelve el mismo ID y estado actual incluso terminal; cuerpo distinto es conflicto. Claves fallidas antes de commit no se consumen. No revivir reserva ni reemplazar clave en respuesta ambigua.
- Lock order: advisory de idempotencia, tenant compartido, sucursal compartida, advisory cuota por tenant/sucursal/consumidor, stock ordenado por UUID y finalmente cupo. La configuración bloquea sucursal en exclusivo; reserva y edición de cupo no pueden intercalarse. Los comandos terminales existentes bloquean reserva, stock ordenado, cupo; solo reducen el número ACTIVE. Una cuota nunca se libera por mirar la hora; un ACTIVE vencido conserva stock y cuenta hasta transición durable. La admisión exige READ COMMITTED para observar los commits previos al conteo; otro aislamiento falla cerrado. Una mutación por transacción en el broker. Las colisiones advisory solo serializan; no son una garantía de que cualquier operación arbitraria de DB carezca de deadlocks. PostgreSQL aborta ante deadlock; broker tiene límites de espera de 5s y statement de 15s y devuelve UNAVAILABLE, sin retry con nueva clave.
- Recuperación: desconexión previa a COMMIT revierte; tras COMMIT ambiguo repetir misma clave conduce al mismo ID y estado. Lectura propia explícita; release CAS idempotente y no expone consumo interno. F05.04 cubre el worker, frecuencia, abuso y reintentos durables; F07 conserva autoridad de consumo tras pago. No se toca ledger, saldos, PSP ni retiro.
- Frontera interna ReservationManagement para servicio autenticado, sin endpoint público todavía. Errores normalizados INVALID/DENIED/CONFLICT/UNAVAILABLE sin SQL/PII. El alta de identidad real, verificación de contacto en el flujo de checkout y controles HTTP quedan para fases correspondientes.

## Trazabilidad

| Criterio     | Evidencia                                                                                                                             |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| AT-001       | 50 solicitudes de diez identidades, SKU final compartido, una ganadora, ambos SKU, sin sobreventa; regresiones F02                    |
| Todo o nada  | Segundo SKU insuficiente, cupo lleno, sucursal ajena; comparación de stock, versiones, cupos, líneas, movimientos, outbox y auditoría |
| Cuota        | 12 solicitudes con login actor, dos éxitos; incluye ACTIVE vencido, liberación, reducción del límite sin cancelar                     |
| TTL          | Snapshot histórico, cambio CAS, límite de inicio de cupo y expiración calculada en servidor                                           |
| Concurrencia | Replay de cuerpo canónico, orden inverso entre actores, CAS de configuración, aislamiento fail closed                                 |
| Recuperación | Desconexión con mutación sin commit, misma clave tras rollback, respuesta perdida/replay posterior a commit                           |
| Seguridad    | AAL1, roles ajenos, lectura ajena, ACL/RLS, snapshot/política inmutables, cero escrituras financieras                                 |
| Persistencia | 21 migraciones, 80 tablas RLS, manifiesto, upgrade histórico y restore; artefacto `artifacts/f05/atomic-reservations.json`            |

Evidencia definitiva: CI de rama, PR y main sobre SHAs reales. Rollback: retirar acceso a nueva superficie, conservar tablas, historia, snapshots y guardias; no desplegar función antigua que ignore cuota, política y enabled. Corrección mediante nueva política versionada autorizada. Pendientes: F05.04 worker/rate limit y abuso multiidentidad, F05.05 separación financiera, F05.06 auditoría, F06 checkout y F10 UI, IdP/PSP reales y pruebas externas. Dinero real deshabilitado.
