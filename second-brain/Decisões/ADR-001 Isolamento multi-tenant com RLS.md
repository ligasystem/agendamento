---
tipo: adr
status: aceita
data: 2026-12-07
projeto: "[[LigaSystem]]"
tags: [adr]
---
# ADR-001 Isolamento multi-tenant com RLS

## Decisão
Cada tabela tem tenant_id. A RLS do Postgres filtra por current_setting('app.tenant_id'), definido com SET LOCAL a cada transação. A API conecta como ligasystem_app, que não tem BYPASSRLS. As FKs compostas (tenant_id, id) impedem referências entre tenants.

## Consequência
Um bug na aplicação não vaza dados de pacientes entre hospitais (LGPD).
