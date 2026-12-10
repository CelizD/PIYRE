# F02.01 — Migraciones por dominio (sandbox)

Base: F01 main 1917e86181c76835a5c5bf0ae6b0c28a6e0b514b. ADR-004/009/010/011. No datos reales, no conexiones externas. Migraciones 0001–0004 en transacción con bloqueo advisory y SHA256. El catálogo piyre_meta registra nombres y hashes; replay no altera datos y cualquier divergencia bloquea. F01 fixture se conserva.

| Migración | Dominio                                                           |
| --------- | ----------------------------------------------------------------- |
| 0001      | Identidad, comercios, sucursales y membresías                     |
| 0002      | Catálogo, stock, reservas y cupos                                 |
| 0003      | Carrito, cotización, pedido, pagos, reembolsos y recogida         |
| 0004      | Ledger base, conciliación, outbox/inbox, idempotencia y auditoría |

Ejecutar con Docker Compose local, DATABASE_URL de .env.example y pnpm db:migrate. CI comprueba una BD vacía y upgrade del fixture F01, repetición, constraints, FK cruzadas y journal base. El runner solo permite bases locales piyre_sandbox/piyre_sandbox_empty, flags live apagados. No ejecutar contra producción. Rollback de migración fallida es transaccional; para migración aplicada, nueva migración compatible o restore sandbox verificado, nunca editar archivo aplicado.

RLS activada sin políticas ni grants públicos, no concede acceso a aplicaciones/roles reales; el dueño de tabla puede omitir RLS. F02.02 implementa roles y políticas y AT-010; no se acredita aislamiento de sesión todavía. F02.03 implementa concurrencia stock/cupo, F02.04 leasing/replay y auditoría completa, F02.05 perfiles PSP/buckets/lotes/retiros/mandatos/commitments y journal definitivo (incluido cierre contra líneas tardías), F02.06 locks y atomicidad financiera, F02.07 restore/planes/catálogo. Sesiones IdP, operación restante y reglas de negocio no se consideran implementadas. No se habilita ninguna operación financiera.
