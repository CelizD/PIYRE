# Acta de cierre candidato — F03 PIYRE v1.1

**Fecha:** 2026-12-10 (Tijuana). **Estado:** CANDIDATO SANDBOX, NO CERRADA FORMALMENTE. Responsable del producto: Volantius / CelizD. Evaluación interna asistida, revisión independiente sin realizar ni aprobar.

## Decisión y evidencia

- Alcance: F03.01 identidad; F03.02 MFA/sesiones/recuperación; F03.03 RBAC/RLS; F03.04 hardening; F03.05 autorización financiera; F03.06 auditoría y gate.
- Dependencias: F00/F01/F02, ADR-006 y BR-18/26/27/32, ROADMAP F03.06, SECURITY_PRIVACY y TESTING_SPECIFICATION v1.1.
- Baseline main `533bca9b50af3c6754da3a4db8bd3e11f4cafb25`; [CI final F03.05](https://github.com/CelizD/PIYRE/actions/runs/48722146146) aprobado, workflow PIYRE CI, job quality 149770888345.
- Evidencias y riesgos: F03_06_SECURITY_AUDIT.md; scripts y logs del PR candidato. La aprobación final debe registrar SHA, CI del candidato y revisión independiente explícita.
- Manifiesto de migraciones: F03_MIGRATIONS.sha256, 13 migraciones. No se altera esquema, datos ni políticas en F03.06. Restore, cobertura RLS 71/71 y no dispatch acreditados en baseline.
- Finanzas: fake PSP; no KYC ni bank ownership reales, no PSP externo, no conciliación externa. AT-026/032/035/042 acreditados únicamente en frontera; AT-011 real, producto end-to-end, revisión jurídica y financiera pendientes. Flags de cobro/retiro/scheduler false.
- Rollback y mitigaciones en informe de auditoría. Ninguna excepción permite apagar RLS, omitir MFA ni saltar gates.

## Gate final

| Condición                                | Estado                                                       |
| ---------------------------------------- | ------------------------------------------------------------ |
| CI de baseline                           | Aprobado                                                     |
| Revisión interna y regresión adicional   | Candidato                                                    |
| CI del candidato                         | Por verificar en PR                                          |
| Pentest y revisión independiente de auth | Pendiente; obligatorio según ROADMAP                         |
| AT-011 alojado                           | Pendiente; integración diferida por decisión del propietario |
| Autorización formal del revisor          | Pendiente                                                    |
| Producción o dinero real                 | NO-GO                                                        |

No se declara cierre formal ni se autoriza uso real. F04 está preparada a nivel de planificación; el inicio formal depende de la aceptación del gate o de una desviación de sandbox documentada y aprobada por el propietario, sin eliminar requisitos de producción.


## Resolución posterior

El 2026-12-11 el propietario autorizó el cierre exclusivamente para sandbox. Consultar [acta formal](F03_ACTA_CIERRE_FORMAL.md) y CI del PR #10; este documento conserva la evaluación histórica.
