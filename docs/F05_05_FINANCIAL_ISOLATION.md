# F05.05 — Independencia de reservas y fondos financieros

**Alcance:** PIYRE v1.1, sandbox exclusivamente. Candidato hasta CI aprobado y fusión. Migración aditiva 0023, sin modificación de datos anteriores.

## Contratos e invariantes

- El pedido se vincula a un apartado vigente del mismo consumidor, comercio y sucursal, con cotización de importe y moneda coincidentes; relación 1:1 inmutable. F06 deberá validar snapshots completos de productos, cantidades y precios antes de crear el pedido.
- Solo el propietario de migraciones puede invocar el registro de una captura sintética ya verificada (fake/sandbox); no tiene permiso actor, broker, worker ni PSP fake. La referencia de pago se fija en el lote y asiento. El importe neto debe ser positivo y no exceder la captura bruta íntegra.
- Captura oportuna: una única reserva consumida, inventario y cupo sincronizados, pedido confirmado, asiento PSP_CONTROL/PENDING y proyección en la misma transacción. Replay exacto retorna disposición; replay con términos distintos se rechaza.
- Captura tardía o duplicada: lote y asiento PENDING independiente, revisión requerida, jamás reactivar/consumir nuevamente el apartado. Pedido pendiente pasa a EXCEPTION; el pedido válido anterior conserva su estado. Excepciones de datos (p.ej. captura parcial) se rechazan para conciliación F07; no se descartan obligaciones reales.
- Bloqueos: proyección → pedido → intento → reserva → stock ordenado → cupo. Expiración solo bloquea reserva y recursos físicos, sin tocar dinero. Si vence el TTL durante la adquisición de recursos, se revierte la subtransacción de consumo y se registra captura tardía.
- Los lotes de este bloque nacen con available_at nulo y remanente íntegro. Guard explícito impide alterar disponibilidad o remanente. No afecta lotes históricos de F02. Revisión futura F09 debe implementar liberación legítima con evidencia, PSP, riesgo, política y reconciliación.
- Recogida sandbox: sesión verificada AAL2, OWNER/MANAGER/PREPARER autorizado en la sucursal, pedido READY con captura oportuna y reserva CONSUMED, versión exacta y hash de token vigente del mismo pedido. El token se consume una vez con comprobante, transición y auditoría atómicos. Sin importe, token ni secreto en los logs. No cambia el ledger ni saldos.
- No-show: declaración manual OWNER/MANAGER después del fin del cupo congelado, versión exacta y referencia de evidencia sintética. Sin comprobante previo. No libera dinero, repone stock, cancela, reembolsa ni aplica penalidad. No se define gracia comercial: F08/F09 deben aprobar la política y validar evidencia externa.
- Dos tablas privadas con RLS y sin ACL para roles runtime. Historial inmutable. Los comandos de evidencia solo están concedidos al broker y verifican identidad/RBAC. No endpoint público añadido.

## Evidencias exigidas

| Escenario                                          | Verificación automatizada                                                                            |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Captura concurrente / replay y términos diferentes | Ocho invocaciones, único movimiento y lote; cambio de importe rechazado                              |
| Doble pago                                         | Lote independiente PENDING, sin segundo consumo                                                      |
| Expiración financiera independiente                | Comparación exacta de proyección, lotes, asientos y líneas antes/después; captura tardía sin revival |
| Recogida                                           | Hash ajeno/vencido, rol/sucursal/no MFA, dos escaneos concurrentes, un recibo                        |
| No recogido                                        | Antes del fin rechazado; supervisor después del fin, no doble transición                             |
| Fondos retenidos                                   | Sin cambios en AVAILABLE, HELD, PAYOUT_RESERVED; ningún lote elegible; guard contra liberación       |
| Ledger                                             | Reconstrucción independiente, débitos y créditos equilibrados, RLS/ACL y restauración                |

CI: `packages/db/src/order-fund-isolation-check.ts`, `artifacts/f05-05-financial-isolation.json`, regresión F02–F05 y restauración, migraciones 23 / RLS 84. Estado de ejecución se acredita en GitHub Actions, no en este documento.

## Pendientes y riesgos

F06 checkout y snapshots; F07 webhooks firmados, recepción idempotente real, conciliación de discrepancias, devoluciones y resolución de capturas tardías/duplicadas; F08 emisión segura de QR, rate limiting de escaneo, operación READY, evidencia verificable y política de no-show; F09 liberación, retenciones, disputas, liquidación PSP y retiros. Vencimiento de plazo de retención debe generar revisión en fases financieras posteriores, nunca liberar sin autoridad. No se activa dinero real, pagos programados ni nuevos servicios Supabase.
