# F02.06 — Atomicidad financiera sandbox

Migración 0009: comandos privados ejecutables solamente por dueño de migración. Lock común de proyección por perfil/MXN, CAS del retiro, hash y replays, lotes por plazo y captura, cobertura fake fresca descontando compromisos abiertos, reserva contable con outbox y audit en misma transacción. Cancelación previa a intento restaura lotes y compromiso una vez; todos los retiros aceptados quedan en revisión, sin despacho. Ajustes de fixture hold/release/refund compiten por el mismo lock; release exige actor distinto y refund solo consume disponible y lotes.

CI: AT-021 50 concurrentes, AT-022 replay y conflicto de hash, AT-031 manual vs mandato y rollback, AT-029 hold parcial y liberación/refund paralelo. Pruebas de persistencia SQL, no acreditan endpoints HTTP ni evidencia PSP.

Pendientes: creación idempotente API de solicitud (unique existente), MFA, servicio con rol mínimo, política de fee/frescura real versionada (fixture 5 minutos), mandato por ventana real, aprobación dual y dispatch, eventos verificados PSP y UNKNOWN/retorno, refund ligado al pago original y deuda; ajustes de fixture no son comandos autorizados de negocio. No habilitar dinero real. No eliminar historia: rollback de aplicación con comandos privados, corrección hacia adelante y restore sandbox F02.07.
