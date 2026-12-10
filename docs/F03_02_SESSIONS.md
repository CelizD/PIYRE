# F03.02 — Sesiones, MFA y recuperación (sandbox)

Candidato de implementación, no aceptación AT-011 integral. F03.01 alojada permanece pendiente; no se creó un proyecto ni se modificaron QSS/Elastron. Dinero real deshabilitado.

## Controles

- Adaptador servidor: GET user valida el bearer exacto antes de interpretar claims; comprueba issuer, subject, audience, role, expiry y session_id. AAL2 obligatorio para privilegios, invitados sin MFA. No se confía en metadata. Se usa TOTP del proveedor, no secretos propios ni códigos de recuperación inventados.
- Alta TOTP, challenge y verify; otro factor requiere AAL2. URI de enrolamiento sensible: mostrar una sola vez, no persistir ni registrar. Proveedor decide propiedad y expiración del challenge; la aplicación exige misma identidad y sesión.
- Registro privado PostgreSQL con digest de credenciales de alta entropía, RLS sin permisos cliente; nunca almacena JWT, refresh, TOTP ni contactos. Registro solo después de login legítimo y persistencia de identidad. Sesión revocada no se reactiva.
- Refresh anticipado antes de expiry: reserva durable con fila de usuario bloqueada, una rotación por credencial; nunca reintentar una operación ambigua. Si se interrumpe, sesión queda bloqueada y debe iniciarse otra. Tras expiry requiere nuevo login en este candidato. No se mantienen locks durante llamadas externas.
- Logout local/global y recuperación revocan el registro antes del IdP. Fallo externo no deshace revocación. Eventos durables sin PII para avisos; envío real y reconciliación de revocación pendientes.
- Recuperación de cuenta con factor existente requiere AAL2 y revocación global; si pierde todos los factores, no hay bypass ni auto-reset; canal de revisión independiente pendiente. No se disminuye AAL al refrescar. AAL2 no equivale a step-up financiero por intención.
- Todas las operaciones dependen de adaptador confiable del servidor. No exponer HTTP ni usar rol propietario en producción. F03.03 debe integrar guard con autorización y transacciones de dominio, para impedir carreras entre autorización y mutación. Alta de sesión y revocación global durante login concurrente, revocación iniciada fuera de PIYRE, expiración e invalidación externa requieren prueba y diseño final antes de exposición.

## Pruebas y aceptación

Contratos con transporte simulado: claims incorrectos, rechazo IdP, AAL, rutas y OTP inválidos, alta adicional y logout. PostgreSQL CI: MFA, 12 refresh simultáneos, replay, recuperación global, fallo remoto, reserva persistente. RLS y migraciones de regresión; manifiesto histórico F02 intacto, F03 incluye 0010. El proveedor simulado no acredita firmas ni revocación real.
AT-011 parcial: falta Supabase independiente, OTP real, TOTP completo, revocación multidispositivo real y validación auth.sessions, parámetros de expiración, rate limit, cookie/CSRF, entrega de avisos y recuperación con pérdida total de factores. Responsable Ingeniería/Seguridad. Bloquea producción; F03.03 roles restringidos y F03.04 hardening antes de rutas públicas. F03.05 step-up y cooldown, F03.06 aceptación independiente. No habilitar dinero real.

Rollback: desactivar integración, revocar sesiones y exigir login; conservar migración y registros, no borrar evidencia. No revertir migraciones aplicadas ni restaurar JWT desde backup.
