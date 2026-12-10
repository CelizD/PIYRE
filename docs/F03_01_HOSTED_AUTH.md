# F03.01 — Preparación integración alojada

Configuración privada server-side: PIYRE_MODE=sandbox, COLLECTION_LIVE=false, PAYOUT_LIVE=false, PIYRE_AUTH_HOSTED=true, PIYRE_AUTH_PROJECT_REF (proyecto dedicado), PIYRE_AUTH_PUBLISHABLE_KEY, PIYRE_AUTH_CONTACT_PEPPER (32 bytes aleatorios codificados hex, conservar fuera de Git). Modo apagado por defecto; no se aceptan URLs arbitrarias ni service role. Nunca reutilizar proyecto de otro producto.

El adaptador incorpora vinculación de invitado por PUT /auth/v1/user y verificación del código email_change/phone_change; requiere sesión anónima autenticada, identidad final permanente, mismo subject y contacto confirmado. No fusionar cuentas existentes. Contratos automatizados no equivalen a ejecución alojada.

Checklist de proyecto dedicado: confirmación de email y SMS, plantillas OTP de seis dígitos, manual linking, anonymous sign-ins, CAPTCHA obligatorio, rate limits, redirects limitados y SMTP/SMS configurados. Realizar prueba con destinatario propio autorizado, código real y reuso de identidad; nunca registrar códigos ni tokens. Si falta configuración no habilitar endpoints. Persistencia server-side y endpoints públicos requieren sesiones seguras y rol DB específico (F03.02–03). Sin dinero real.

Referencia: https://supabase.com/docs/guides/auth/auth-anonymous/convert
