# F01 — Fundación

Monorepo apps customer, merchant, admin, api, worker y packages contracts/finance/payments/config/db/domain/auth/integrations/observability/ui. Los módulos auth/domain/integrations son fronteras reservadas, no controles implementados. Fake PSP en memoria y fixtures sólo para pruebas; no endpoint de movimiento de fondos. F02 implementará migraciones y RLS; F03 identidad; F07–F09 pagos y saldos. Compose es infraestructura local, no configuración productiva.

## Gates

CI quality requerido para integrar. Configurar protección de main, sin bypass, impedir force push, requerir status quality y PR, según capacidades del repositorio. No afirmar protección ni merge hasta verificar remoto. Validar licencias del inventario y SCA, documentar pendientes.
