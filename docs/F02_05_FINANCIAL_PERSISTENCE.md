# F02.05 — Persistencia financiera sandbox

Basado en PIYRE v1.1 BR-13–32, DATABASE_ARCHITECTURE, FINANCIAL_ENGINE y PAYOUT_PROVIDER_COMPLIANCE, cerrados en F00. Migración 0008 agrega 17 tablas (63 de negocio con RLS). MXN en centavos bigint; débito = principal solicitado + comisión; neto = principal. El PSP puede mostrar saldos negativos: snapshot firmado por digest, no disponibilidad interna. Los cinco buckets internos son no negativos; las cuentas de control PSP y tránsito son independientes. El journal se sella al commit, incluso contra adición tardía de líneas balanceadas, y se reconstruye por cuenta y perfil (deuda deudora, resto acreedor). No hay backfill monetario: el esquema anterior no tiene perfiles ni eventos verificados que permitan atribuir importes; no se crean saldos, cuentas ni lotes automáticamente.

- Perfil y moneda en FK compuestas, cuenta PSP única por proveedor/ambiente; destino versionado y enmascarado; ninguna CLABE completa. Política sandbox versionada e inmutable.
- Lotes: captura y vencimiento inmutables, índice por vencimiento/captura/ID; reservas y restitución en F02.06. Mandatos con snapshot de destino/política y dedupe por ventana.
- Solicitud, intentos, asignaciones, eventos, compromisos, casos, holds y conciliación persistentes. Dedupe por actor y clave, cuenta PSP/evento y referencias. Sin despacho ni autorización de retiro en esta fase.
- RLS deny-by-default; lectura limitada a roles financieros del mismo comercio; sin mutaciones directas ni referencias sensibles. Reconstrucción interna sin acceso actor ni catálogo.
- AT-032 evidencia de perímetro SQL mediante logins reales; 403/404 de API, MFA y segregación de comandos quedan para fases de identidad y retiros.
- AT-036 reconstrucción independiente y detección de divergencia con fixture sintético; restore durante payout y conciliación PSP quedan F02.07/F09/F11.
- F02.06 debe implementar lock común perfil/moneda, CAS, suma exacta de asignaciones y control de remanente bajo lock, atomicidad journal/proyección/commitments/outbox, transición válida, autorización dual y pruebas AT-021/022/029/031. Persistencia no equivale a motor operativo.
- Sin flags live, PSP real, programación automática o datos bancarios reales. Rollback de aplicación: mantener tablas e historia, no borrar journal ni editar migraciones ya aplicadas; corrección hacia adelante y backup/restore sandbox.
- Validación CI: migración limpia, upgrade fixture, replay, 63/63 RLS, pruebas negativas y rebuilt, además de regresiones F01–F02.04. Estado candidato sujeto a evidencia CI; sin cierre formal de F02.
