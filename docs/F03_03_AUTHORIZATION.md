# F03.03 — RBAC y autorización (sandbox)

Candidato sobre F03.02. El proveedor de identidad sigue simulado en CI; no se habilitan rutas HTTP, no se crean recursos Supabase, no se activa dinero real.

## Matriz de permisos y alcance

| Operación del gateway  | Roles                                       | Alcance                                                                                | MFA  |
| ---------------------- | ------------------------------------------- | -------------------------------------------------------------------------------------- | ---- |
| CUSTOMER_ORDER         | Consumidor autenticado (invitado permitido) | Pedido propio, comercio y sucursal exactos                                             | No   |
| MERCHANT_ORDERS        | OWNER, MANAGER, PREPARER                    | OWNER comercio; demás grant de sucursal                                                | AAL2 |
| MERCHANT_STOCK         | OWNER, MANAGER                              | OWNER comercio; manager grant de sucursal                                              | AAL2 |
| FINANCE_READ           | OWNER, FINANCE_VIEW                         | Comercio activo, lectura de proyección                                                 | AAL2 |
| SUPPORT_SUMMARY        | SUPPORT, aprobación SECURITY_REVIEWER       | Grant único, sucursal exacta, máximo una hora; solamente conteos de pedidos por estado | AAL2 |
| Cualquier otro permiso | Ninguno                                     | Denegado                                                                               | —    |

FINANCE_PAYOUT_REQUEST/FINANCE_APPROVER no autorizan retirar directamente; F03.05 exige MFA por intención y separación de funciones. No se otorga gestión de roles, reembolso, edición de saldos, credenciales de PSP o bypass al soporte. Roles de plataforma no heredan roles de comercio. La proyección pública permanece en el rol de catálogo F02. El gateway no admite SQL, actor, rol ni columnas elegidas por el cliente.

## Separación de servicios y RLS

- Tres grupos NOLOGIN, NOBYPASSRLS: identity_service, session_service y request_broker. Los LOGIN reales independientes se aprovisionan fuera del repositorio. Identity solo escribe identidad/contactos; session solo registra sesiones/eventos; broker hereda actor para aplicar RLS, no accede a registros privados. Roles de servicio son confiables y deben segregarse, no se entregan al cliente.
- El gateway verifica el bearer exacto por IdP, valida digest y sesión activa en una función de acceso restringido, bloquea la fila de usuario durante la transacción (misma coordinación de revocación/rotación). Contexto privado vinculado a PID y transacción, sin GUC confiable. El gateway elimina contexto antes de commit; rollback elimina el contexto. Una conexión reutilizada no hereda identidad.
- Las políticas existentes siguen activas; tenant/branch activos, rol vigente, grant de sucursal, AAL2 para comercio y finanzas. Las consultas fijas además comprueban permisos y filtros exactos. No exponer callback SQL arbitrario.
- Los logins por principal de F02 se mantienen para regresión histórica, no se provisionan para usuarios finales. Los grupos de servicio no deben integrar otros grupos ni recibir credenciales privilegiadas.
- El rol de soporte necesita grant aprobado por otra identidad con rol Security Reviewer vigente, motivo opaco, máximo una hora. Auditoría durable por acceso exitoso. No se implementó UI de solicitud/aprobación: el fixture de CI provisiona grants como propietario. Provisión restringida, auditoría de intentos fallidos y revocación coordinada de grants/roles durante operaciones requieren completar flujo administrativo antes de producción.
- El broker es un componente de confianza: cualquier compromiso de su credencial requiere revocación y rotación; no exponer la base directamente. El contexto solo se activa con prueba de sesión; los hashes son datos sensibles.

## Evidencias y pendientes

CI: pruebas de identidad, sesión y broker con LOGIN no superusuario; prueba rol ajeno, sucursal ajena, AAL1, pedido ajeno, spoof GUC, revocación, acceso directo y soporte temporal. Regresión F02, 11 migraciones, manifiesto F03 y restore. Pendiente Supabase Auth real y AT-011 completo, rutas HTTP/middleware de aplicación y protección F03.04, mutaciones de dominio con guard atómico, provisión real de secretos/roles, gestión y auditoría de grants, revisión independiente F03.06. No aceptar producción. Rollback: desactivar gateway y revocar credenciales de servicio, conservar migración y eventos; no eliminar datos ni modificar migraciones previas.
