# F06 — Carrito, cotización y pedidos: preparación

Entrada acreditada por acta F05 y CI main 49149529404. F06.01 integrada y CI main 49150915974 aprobado; ver [carrito](F06_01_CART_MANAGEMENT.md). Alcance sandbox, MXN, una sucursal por carrito; no PSP real ni fondos liberados. Preservar ADR y contratos F05.

| Bloque | Alcance / aceptación prevista                                                                                                                 |
| ------ | --------------------------------------------------------------------------------------------------------------------------------------------- |
| F06.01 | CRUD de carrito propio, sucursal única, modificadores, cantidades y borrador recuperable; rechazo de mezcla de sucursal y elementos inválidos |
| F06.02 | Cotización inmutable/TTL, snapshots, descuentos, importes enteros, moneda, políticas aceptadas; AT-004                                        |
| F06.03 | Creación idempotente de pedido PENDING_PAYMENT con apartado vigente y snapshot íntegro; AT-005                                                |
| F06.04 | Máquina de estados, timeline/versionado, historial propio y acceso staff por ámbito; transiciones inválidas rechazadas y auditadas            |
| F06.05 | Snapshot de precio/neto, impuestos/comisión/subsidios y coste PSP estimado/real diferenciados; AT-034; moneda/total exactos                   |
| F06.06 | Prueba integral checkout hasta orden pendiente, contratos/error states, expiración/cierre excepcional, trazabilidad, riesgos y acta           |

F06 no cobra ni ejecuta retiros; las funciones owner-only de F05.05 son puentes sintéticos, no endpoints públicos ni autoridad de captura. F06.03 deberá vincular cart/quote/reserva/pedido con líneas y cantidades verificadas server-side, negar quotes vencidas o manipuladas y mantener el vínculo inmutable. F07 valida captura real y late/duplicate; F08 fulfillment; F09 liberación. Políticas comerciales requieren versionado y aprobación. Mantener pendientes F03/F04/F05; F06.02 candidata: [motor de cotización](F06_02_QUOTE_ENGINE.md); F06.03–06 permanecen pendientes.
