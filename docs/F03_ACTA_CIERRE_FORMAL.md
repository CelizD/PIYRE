# Acta de cierre formal — F03 PIYRE v1.1

**Fecha:** 2026-12-11 (Tijuana). **Decisión:** GO exclusivamente para sandbox, condicionado a CI verde y fusión del PR #10. NO-GO para producción y dinero real.

**Responsable:** Volantius / CelizD. Aprobación explícita del propietario en conversación del 11 de diciembre: «Cierra el F03 FORMAL», después de informar el pentest independiente y la integración Supabase Auth pendientes. Esta aceptación es una desviación de sandbox documentada, no una aprobación independiente ni una exención para producción.

## Alcance y evidencia

- F03.01 identidad, F03.02 MFA y sesiones, F03.03 RBAC/RLS, F03.04 hardening, F03.05 autorización financiera y F03.06 auditoría.
- Baseline main: `533bca9b50af3c6754da3a4db8bd3e11f4cafb25`, [CI F03.05](https://github.com/CelizD/PIYRE/actions/runs/48722146146).
- Candidato técnico: `dc4bfd58700049d5ac324dcd4f458354f0d3ef28`, [CI push](https://github.com/CelizD/PIYRE/actions/runs/48723295965) y [CI PR](https://github.com/CelizD/PIYRE/actions/runs/48723307725), ambos aprobados; 64 pruebas unitarias, 6 de navegador, 13 migraciones, 71/71 tablas de negocio protegidas mediante RLS y cero vulnerabilidades conocidas reportadas por pnpm audit.
- Gate F03.06 aprobado: separación de servicios, ACL financieras, no EXECUTE público crítico, cobertura RLS, flags live apagadas y cero despacho en el fixture. AT-010 en DB y AT-026/032/035/042 en frontera sandbox; AT-011 alojado pendiente.
- Matriz, amenazas, mitigaciones y diez riesgos abiertos: [F03_06_SECURITY_AUDIT.md](F03_06_SECURITY_AUDIT.md). Manifiesto de migraciones: [F03_MIGRATIONS.sha256](F03_MIGRATIONS.sha256). No cambia esquema, datos o permisos en el cierre.
- [PR #10](https://github.com/CelizD/PIYRE/pull/10) conserva el SHA definitivo, el CI de esta acta y la evidencia de fusión. El acta no entra en vigor sin estas comprobaciones.

## Desviaciones aceptadas únicamente en sandbox

- Pentest y revisión independiente de autenticación: sin realizar; requisito obligatorio antes de exposición real. No se afirma su aprobación.
- Supabase Auth alojado, AT-011 real, OTP/CAPTCHA, recuperación de factores y notificaciones: pendientes; no crear ni reutilizar proyectos de terceros sin autorización.
- PSP real, KYC, titularidad bancaria, conciliación, scheduler, SAST especializado y revisión jurídica/financiera: pendientes según sus gates.
- Mantener PIYRE_MODE=sandbox, COLLECTION_LIVE=false, PAYOUT_LIVE=false, SCHEDULED_PAYOUTS=false y HTTP auth deshabilitada hasta integración autorizada. No se permite omitir MFA/RLS ni operar con credenciales de migración.
- Ante incidente desactivar acceso, revocar credenciales y sesiones, conservar journal/outbox, restaurar según F02.07; no reintentar retiros ambiguos ni alterar saldos.

## Continuidad

F04 — Comercios, sucursales y catálogo queda habilitada para desarrollo sandbox una vez fusionada esta acta. Comenzar por F04.01 onboarding; después F04.02 sucursales, F04.03 catálogo, F04.04 descubrimiento, F04.05 onboarding financiero fake y F04.06 cierre. No implica autorización para producción.
