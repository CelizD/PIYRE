# F03.04 — Hardening (sandbox)

## Implementación

- Proxy Next 16 en customer, merchant, admin y API: nonce criptográfico por respuesta, CSP estricta con strict-dynamic, sin unsafe-inline/unsafe-eval en producción, deny framing, nosniff, no-referrer, HSTS, Permissions-Policy, no-store. En desarrollo local se permite unsafe-eval para compatibilidad HMR; no usar servidor dev en internet. Páginas dinámicas para nonce.
- POST /api/access: único comando de consulta RBAC por lista cerrada, UUID exactos, rechaza propiedades desconocidas, SQL/roles/actor del cliente. Cuerpo JSON limitado a 4 KiB incluso sin content-length, tipo exacto. React escapa texto y no se agrega HTML no confiable. No CORS permisivo. GET/otras funciones no exponen operaciones.
- Cookies __Host-: Secure, HttpOnly para bearer, SameSite=Strict, Path=/, sin Domain, hasta 5 minutos. Cookie CSRF legible por JS, HMAC de nonce y bearer, comprobación de cookie/header y origen HTTPS configurado. Rechaza duplicadas, tokens ambiguos, origen ausente o distinto, Authorization alternativo y cross-site. Emisión y borrado son helpers server-only; no hay endpoint login/refresh real hasta IdP dedicado.
- Límites PostgreSQL compartidos: 300 admisiones/minuto global y 30/minuto por digest de bearer, ventanas fijas, máximo 3 minutos de buckets, saturación sin overflow, fallos cerrados. Solo broker puede ejecutar función; sin lectura de buckets. No se confía en X-Forwarded-For. Tráfico no autenticado o CSRF inválido se rechaza antes de DB; protección DDoS/IP/rate de login y slowloris requiere infraestructura de borde compartida. Límite fijo permite ráfagas en frontera de minuto.
- Configuración explícita PIYRE_HTTP_AUTH=true, PIYRE_AUTH_HOSTED=true, sandbox, flags live false, origen HTTPS exacto, broker URL independiente con sslmode=verify-full, rol no superusuario ni bypass, sin roles identity/session. Clave HMAC 32 bytes distinta del pepper; anterior opcional para rotación breve. No registrar secretos en código ni logs. Reiniciar para rotación de conexión. El rol broker de confianza sigue sujeto al RLS.
- Logs del endpoint: evento estático y código HTTP solamente, sin token, URL, payload, PII ni exception. Respuesta genérica y no-store. No confundir escaneo básico de secretos con auditoría completa.

## Operación y rollback

Provisionar secretos fuera del repo desde gestor de secretos del entorno; generar clave aleatoria de 32 bytes, asignar por entorno, nunca NEXT_PUBLIC. Rotar HMAC: activar nueva current y anterior temporal, esperar máximo vida de cookie (5 min), retirar anterior; ante incidente retirar inmediatamente y revocar sesiones. Nunca imprimir claves. Rotar credencial broker con login independiente y revocar anterior tras drenar; no usar owner ni credencial de otros servicios. Desactivar PIYRE_HTTP_AUTH y reiniciar ante incidente, conservar migración y evidencias. Sin Supabase real, no activar. Validar TLS/proxy/HSTS, dominio, secretos, emisión y revocación real, borde, avisos y pentest antes de producción. F03.05 step-up financiero sigue pendiente.

## Evidencia

CI: contratos negativos CSRF, cookie, configuración, input, XSS, tamaño, rate y redacción; prueba PostgreSQL con login no privilegiado, HTTP a RLS y límites; navegador CSP real y bloqueo de script inline; smoke endpoint por defecto 503. Regresión F02/F03. AT-011 del IdP real sigue pendiente. No dinero real.
