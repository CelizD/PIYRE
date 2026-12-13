# F05 — Inventario, capacidad y apartados: preparación

Entrada condicionada al acta F04 y CI de main aprobado. F05.01–05 integradas; F05.06 cierre técnico sujeto al CI y fusión. Ver [acta](F05_ACTA_CIERRE_FORMAL.md). Reutilizar migraciones F02 y fronteras F04, no reescribir historial ni modificar estados financieros mediante ajustes de stock.

| Bloque | Alcance / aceptación prevista                                                                                                                                                            |
| ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| F05.01 | Movimientos de inventario idempotentes por SKU/sucursal, versión CAS, razón y auditoría, stock físico/asignado, no negativo, conservación de reservas; aislamiento y concurrencia        |
| F05.02 | Slots de disponibilidad derivados de horario local IANA, excepciones y DST, edición versionada sin eliminar reservas existentes, AT-002/016                                              |
| F05.03 | Reserva todo o nada de stock y cupo, TTL, cardinalidad/límite por actor, lock order e idempotencia, AT-001                                                                               |
| F05.04 | Expiración y protección de abuso, jobs durable lease/backoff, único release, AT-003                                                                                                      |
| F05.05 | Separar disponibilidad física de fondos, vínculo lote/order y evidencia recogida; no liberar dinero por expiración o no-show sin evidencia y política; pagos tardíos no reviven reservas |
| F05.06 | Integración, contención y deadlocks, runbook, métricas y cierre con CI/evidencia, 100% escenarios críticos de reserva ejecutados                                                         |

Mantener política sandbox de F04, estados y snapshots históricos, RLS y roles mínimos. Pendientes F04 no se pierden: AT-039 contractual, AT-015 UI, IdP/PSP reales, Storage y hardening externo. No adelantar el checkout F06, captura PSP F07 ni retiros reales F09. Criterios derivados del roadmap aprobado v1.1; valores comerciales requieren política versionada y aprobación. Cada bloque requiere CI y evidencia nueva.
