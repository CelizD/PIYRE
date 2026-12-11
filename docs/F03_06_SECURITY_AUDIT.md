# F03.06 — Auditoría integral de seguridad y cierre candidato

PIYRE v1.1 / Volantius. Evaluación interna del código y CI sandbox, sin acceso a producción ni datos personales. Baseline verificable: `533bca9b50af3c6754da3a4db8bd3e11f4cafb25` (PR #9), [CI main 48722146146](https://github.com/CelizD/PIYRE/actions/runs/48722146146), job 149770888345, resultado success. El nuevo commit requiere su propio CI. Esta auditoría no equivale a pentest externo, certificación o autorización para procesar dinero.

## Alcance y límites de confianza

- Cliente navegador → proxy CSP/cookie → endpoint HTTP de consulta cerrado por defecto → IdP verificado por backend → gateway broker → contexto transaccional privado/RLS → PostgreSQL.
- Identidad, sesión y broker tienen logins independientes, sin privilegios OWNER de DB, DDL ni bypass RLS. El broker es un servicio confiable, no una credencial para clientes. El migrador es una autoridad administrativa fuera del runtime.
- Finanzas: intentos y términos inmutables → MFA específico de intención → reserva, aprobación separada, journal y outbox; fake PSP, sin despacho real. No hay scheduler ni mutación HTTP financiera en F03.
- Activos: credenciales, contactos pseudonimizados, sesión, memberships/grants, datos de comercio y consumidor, tokens de destino, lotes, saldos, journal y evidencia. No guardar bearer, OTP, CLABE completa o secreto PSP.

## Threat model y trazabilidad

| Amenaza / caso                                              | Control y evidencia reproducible                                                                                                          | Resultado baseline / alcance                                                         |
| ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| Identidad falsa, metadata o invitado fusionado por contacto | F03.01 adapter/identity-check: /user verificado, issuer+subject, persistencia paralela y contacto opaco                                   | PASS sintético; entrega real OTP/CAPTCHA y guest upgrade hosted pendientes           |
| Robo de sesión, replay, downgrade, refresh paralelo         | F03.02 session-check: digest, reserva durable, AAL2, refresh 1/12, fallo IdP y revocación                                                 | PASS sintético; AT-011 del proveedor real pendiente                                  |
| Recuperación maliciosa                                      | F03.02 revocación global local antes del IdP; F03.05 cooldown; sin reset automático sin factores                                          | PASS frontera; canal independiente y avisos pendientes                               |
| IDOR cross-tenant/branch                                    | AT-010 rls-check, authorization-check: logins sin bypass, owner/consumer/manager, scope, sesión revocada, spoof GUC y consultas negativas | PASS; 71/71 tablas piyre RLS                                                         |
| Escalamiento identidad, sesión, broker                      | F03.03 logins reales, negativos SQL, F03.06 ACL catálogo adicional                                                                        | PASS baseline; nuevo gate pendiente de CI                                            |
| Soporte abusivo                                             | permiso temporal, aprobador SECURITY_REVIEWER, conteos y auditoría, revocación                                                            | PASS sintético; flujo de solicitud/operación F12 pendiente                           |
| CSRF, XSS, tokens en logs                                   | F03.04 pruebas unitarias, CSP navegador, cookies __Host-, origen, HMAC, esquema cerrado y logs estáticos                                  | PASS; TLS/edge reales, login HTTP y emisión real pendientes                          |
| DoS y saturación                                            | rate limit compartido PG, cuerpo 4 KiB, smoke y abuso                                                                                     | PASS frontera; borde/DDoS y carga real pendientes                                    |
| Retiro sin MFA reciente o replay                            | AT-026, financial-auth-check: sello exacto, TTL, revocación, concurrente, recuperación                                                    | PASS sandbox, no HTTP de mutación                                                    |
| Retiro/acceso de actor ajeno                                | AT-032, RLS, roles financieros, no acceso directo a referencias sensibles                                                                 | PASS DB; rutas de producto F09 pendientes                                            |
| Solicitante autoaprueba, doble reserva, ajuste operador     | AT-035/021/022: dos actores, journal único, hold/release con segundo actor                                                                | PASS frontera; ajustes contables completos F09                                       |
| Banco/mandato inválido                                      | AT-042 gate de mandato, cambios de versión, cooldown, revocación                                                                          | PASS gate sandbox; scheduler y PSP real pendientes                                   |
| Dependencia/secretos                                        | install congelado, lint, typecheck, tests, build, scan patrones, pnpm audit high y SBOM                                                   | PASS baseline; SAST especializado, historia git, infra y revisión externa pendientes |
| Webhook falsificado, payout UNKNOWN                         | definido en BR, AT-023/024 y F07/F09/F11                                                                                                  | no implementado en F03; ningún webhook PSP operativo                                 |
| Recuperación de infraestructura                             | F02.07 restauración, fingerprint 71 tablas, 13 hashes y replay sin despacho                                                               | PASS sandbox                                                                         |

## Control adicional F03.06

`packages/db/src/security-closure-check.ts` comprueba explícitamente los cinco roles de grupo sin capacidades administrativas, segregación de servicios, ACL de tablas privadas y funciones financieras, no EXECUTE público de funciones críticas, cobertura RLS de ambos esquemas, ausencia de intentos de despacho del fixture y flags live apagados. Se ejecuta en CI después de los tests de logins restringidos. No modifica datos, migraciones ni grants. Se amplía el escaneo de patrones de credenciales a claves privadas genéricas, credenciales Supabase secret, AWS y GitHub PAT; no sustituye auditoría de historia/entropía o gestor de secretos.

## Hallazgos y riesgos residuales

| ID                                                                  | Severidad / estado                        | Mitigación actual                                         | Responsable propuesto / gate de resolución                          |
| ------------------------------------------------------------------- | ----------------------------------------- | --------------------------------------------------------- | ------------------------------------------------------------------- |
| F03-R01 IdP alojado inexistente                                     | Crítica, abierto                          | endpoints deshabilitados; no reutilizar QSS               | Seguridad/Infra, antes de activar HTTP, AT-011 real                 |
| F03-R02 revisión independiente/pentest                              | Alta, abierto; bloquea acta final         | auditoría interna y CI de regresión                       | Revisor independiente, F03.06                                       |
| F03-R03 recuperación sin factores, avisos/contacto cambiado         | Alta, abierto                             | sin bypass; revocación local y cooldown de recuperación   | Seguridad/Soporte, antes de cuentas reales                          |
| F03-R04 credenciales de servicio comprometidas                      | Crítica, abierto fuera sandbox            | segregación, no credencial owner en runtime               | SRE, rotación/TLS/gestor y prueba de incidente                      |
| F03-R05 borde de internet y DoS                                     | Alta, abierto                             | límites DB y CSP; API apagada por defecto                 | SRE, antes de exposición                                            |
| F03-R06 cambio de cuenta, policy, revisión expirada                 | Crítica, abierto para dinero real         | gate privado; no dispatch y reserva conservada            | F04.05/F09, revalidación, notificaciones, cancelación legítima      |
| F03-R07 scheduler, PSP, webhooks, conciliación                      | Crítica, abierto                          | flags false, fake PSP únicamente                          | F07/F09/F11/F14                                                     |
| F03-R08 revocación de roles concurrente con mutación administrativa | Alta, abierto para endpoints de escritura | no flujo HTTP de administración o retiro                  | F04/F09 coordinar locks y regresiones                               |
| F03-R09 scan limitado                                               | Alta, abierto                             | SCA, SBOM y patrones ampliados                            | Seguridad, análisis SAST especializado, historia y revisión externa |
| F03-R10 privacidad y soporte                                        | Alta, abierto                             | pseudonimización, grants de mínimo alcance, log redaction | F12/F13, retención, derechos, incidentes y exportaciones            |

Riesgos críticos impiden uso real. No tratar los escenarios de producto completos como aprobados por pruebas de frontera.

## Operación y rollback

Mantener PIYRE_MODE=sandbox, COLLECTION_LIVE=false, PAYOUT_LIVE=false, SCHEDULED_PAYOUTS=false y HTTP auth apagada. Ante incidente desactivar API y servicios, revocar sesiones/credenciales, conservar journal/outbox y auditoría; no modificar saldos ni reintentar payout ambiguo. No revertir migraciones financieras destructivamente. Restore F02.07 con datos sintéticos, validar hashes y no despacho. Conservar acceso a evidencias bajo mínimo privilegio.

## Preparación F04

F04.01 onboarding y estados comercio; pruebas de alta, aprobación, suspensión y publicación denegada a no aprobados. Después: F04.02 sucursales/horarios, F04.03 catálogo, F04.04 proyección pública, F04.05 onboarding financiero fake, F04.06 cierre. No implementar aún. Asegurar que ninguna nueva ruta deduzca tenant del body sin comprobación del gateway, que los roles administrativos se otorguen mediante workflow auditado, y que el cambio de destino no redirija una intención previa.
