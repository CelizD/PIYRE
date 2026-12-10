# F02.04 — Jobs y auditoría (sandbox)

Migración 0007: outbox/inbox existente con fencing token, propietario de lease, reintentos, backoff limitado y DLQ. Trigger de reserva registra outbox y auditoría en misma transacción, correlación por request key, sin datos personales ni credenciales. El worker de eventos no tiene acceso directo a las tablas ni puede expirar o consumir reservas. Worker de expiración reclama una reserva vencida por transacción. La entrega sandbox solo registra inbox, no realiza I/O externo ni mueve dinero; una entrega real requiere idempotencia en destino y tratamiento de estado ambiguo.

El CI ejecuta roles de login distintos, rollback del origen, evento comprometido antes de publicar, vencimiento y recuperación del lease, rechazo del token/actor anterior, rollback de inbox y publicación, dedupe del recibo, separación de roles, expiración, reintentos y backoff, DLQ tras cinco intentos, auditoría append-only. Las migraciones 0001–0006 no se modifican.

Operación: claim de un evento por transacción, lease fijo 60 segundos, token y sesión autenticada; failure transitoria reprograma, quinta transición a DEAD. DLQ expone metadatos a worker, sin payload; revisión y replay autorizado se integra en fase operativa. Ninguna entrega real ni programación perpetua activada. El proceso worker HTTP sigue health/readiness, el ejecutor sandbox puede invocarse explícitamente con rol apropiado. F02.05/06 incorpora eventos financieros y reglas de conciliación; F11 integra adaptadores externos.

Rollback: migración aplicada no se modifica; revocar permisos del comando, detener consumo, restaurar sandbox o aplicar migración correctiva; conservar outbox, inbox y audit. NO-GO dinero real.
