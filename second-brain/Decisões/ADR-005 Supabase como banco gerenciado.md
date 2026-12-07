---
tipo: adr
status: aceita
data: 2026-12-07
projeto: "[[OncoAgenda]]"
tags: [adr]
---
# ADR-005 Supabase como banco gerenciado

## Decisão
Postgres gerenciado no Supabase (sa-east-1). As tabelas ficam fora do PostgREST (anon e authenticated revogados). A API Node conecta com papéis próprios pelo Session pooler.

## Consequência
Mantém RLS, EXCLUDE e locks do Postgres puro, sem expor dados clínicos via API automática.
