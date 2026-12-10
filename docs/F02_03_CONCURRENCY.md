# F02.03 — Reservas concurrentes (sandbox)

Migración 0006 preserva los hashes 0001–0005. Agrega par de clave y fingerprint, unique por tenant/actor/clave, índice de expiración, rol worker NOLOGIN/NOBYPASSRLS y comandos SQL restringidos. El actor proviene de login PostgreSQL mapeado y activo, no del cuerpo. El comprador puede reservar solamente productos publicados y variantes activas de comercio/sucursal activos, con cupo futuro y stock suficiente; no puede consumir ni hacer UPDATE directo.

## Invariantes

- Bloqueo advisory transaccional por tenant, actor y clave; huella canónica de sucursal/cupo/variantes/cantidades; replay retorna mismo ID, cambio rechaza 23505.
- Orden fijo de locks: variantes UUID ascendentes, luego cupo; transición primero fila de reserva bloqueada. UPDATE condicionado al recurso y versión incrementada. Si cualquier línea/cupo falla, PostgreSQL revierte todos los cambios y movimientos.
- Una reserva consume un cupo; TTL sandbox máximo diez minutos o inicio de ventana. Cantidades 1–1000, 1–50 líneas distintas. Version CAS en transición activa; terminal no se reabre y replay no duplica movimientos.
- RELEASED/EXPIRED devuelve reservado; CONSUMED decrementa existencia y pasa reservado a booked. Expirar requiere tiempo vencido; consumo vencido se rechaza. Actor solo libera propia reserva. Worker solo expira; consumo sin grants públicos/worker hasta integración de captura F07. Reservas previas sin clave no se interpretan automáticamente; requieren conciliación.

## Pruebas y límites

CI ejecuta AT-001 última unidad 50 solicitudes, AT-002 último cupo 50 solicitudes, AT-003 expiración vs liberación simultánea, 20 replays de misma clave, orden canónico, cambio de payload, rollback multilínea, autorización y consumo interno. Prueba PostgreSQL real con pools y logins sin bypass, datos sintéticos. No se conecta HTTP ni PSP; checkout, límite de apartados/rate limit, horario y precio final se integran F05/F06, captura F07. El worker de expiración recurrente se integra F02.04. No se habilita dinero real.

Rollback: migración fallida revierte en transacción. Para migración aplicada conservar historial, revocar grants y crear migración de corrección o restore sandbox verificado, no editar SQL aplicado.
