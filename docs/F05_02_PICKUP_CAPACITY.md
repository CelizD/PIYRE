# F05.02 — Cupos y horarios de recogida (sandbox)

Entrada: F05.01 integrada en `7462998b340b68e7057e1e22f58d3e543d7389b9`, [CI main](https://github.com/CelizD/PIYRE/actions/runs/49143161447). BR-02/03, ADR-004, AT-002/016.

## Diseño

- Migración aditiva 0020: capacidad existente intacta, nuevo indicador enabled, historial de comandos inmutable con actor/clave/cuerpo/resultado y audit_event atómico. RLS y privilegios mínimos. OWNER o MANAGER con grant exacto, AAL2, comercio aprobado y sucursal activa. No se expone directamente al navegador.
- Generación automática **por comando autenticado**: recibe fechas locales, versión de configuración, duración y capacidad. Reutiliza horario semanal, excepción por fecha (incluidos festivos), estado, anticipación y margen de reserva de F04.02. No requiere insertar intervalos manualmente. Límites técnicos sandbox: 1–7 días por ejecución, 15/30/60 minutos, capacidad 0–1000; no son políticas comerciales aprobadas. No existe todavía ejecución periódica: queda para orquestación posterior.
- La cuadrícula usa instantes UTC reales y zona IANA de la sucursal; no genera horas inexistentes, distingue repetición mediante UTC/offset y omite intervalos que atraviesan un salto interno del reloj. Intervalos semiabiertos; se verifica cada minuto. Tijuana: 46 slots de 30 min en día de 23h y 50 en día de 25h si abierto todo el día. Respuestas de gestión contienen UTC y zona, nunca solo una hora local ambigua.
- Generación serializada bajo lock exclusivo de sucursal; solapamiento con cualquier intervalo distinto provoca rollback total. Los intervalos iguales conservan capacidad, estado, contadores y versión, incluso si se vuelve a generar con otra clave. No se borran/reabren automáticamente. Las filas legacy mantienen enabled=true, sin afirmar que fueron generadas por el algoritmo; reconciliar posibles solapamientos anteriores antes de uso real.
- Edición CAS por slot, incluyendo cambios de las reservas; capacidad nunca inferior a reservado+confirmado; desactivar permite conservar compromisos y bloquear altas, liberar/consumir sigue vigente. Habilitar exige horario válido y ausencia de solapamientos. No cambia fechas ni borra registros. Cambiar horarios puede bloquear nueva disponibilidad sin cancelar obligaciones históricas.
- Orden de locks: tenant compartido, sucursal exclusiva, clave de comando y fila de slot; reserva existente usa tenant/sucursal compartidos, stock en orden UUID y slot. Se mantiene constraint reservado+confirmado<=capacidad y se añade gate enabled a reserva. Lectura con alcance, fechas acotadas y disponibilidad efectiva; no altera dinero. Replay devuelve resultado histórico y exige autorización actual.
- Rollback: deshabilitar nueva superficie de gestión, conservar tabla, historial, slots e indicador enabled; no revertir destructivamente ni desplegar versión antigua que ignore enabled. Correcciones mediante edición autorizada versionada.

## Evidencia y aceptación

| Criterio   | Prueba                                                                                                         |
| ---------- | -------------------------------------------------------------------------------------------------------------- |
| AT-002     | 12 solicitudes por último cupo, una ganadora; carrera con reducción, CAS, liberación con slot deshabilitado    |
| AT-016     | Tijuana gap/fold, instantes distintos, excepción parcial y cierre; cambio de horario conserva obligaciones     |
| Integridad | Replay concurrente, rechazo de solapamiento, generación repetida sin sobrescribir, historial y auditoría       |
| Seguridad  | Owner/manager de ámbito correcto, rechazo de roles ajenos y AAL1; ACL privada y RLS; sin mutaciones de journal |
| Migración  | 20 migraciones, replay y fixture, 79 tablas RLS, restore y manifiesto                                          |

CI ejecuta `pickup-capacity-check.ts` y adjunta `artifacts/f05/pickup-capacity.json`; resultado solo acreditado si pasa el CI observado. Pendientes: interfaz pública y consumidor F06/F10, generación periódica, políticas comerciales versionadas, datos legacy, pruebas externas de IdP/PSP. F05.03–06 pendientes; dinero real deshabilitado.
