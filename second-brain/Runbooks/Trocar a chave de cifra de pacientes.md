---
tipo: runbook
projeto: "[[LigaSystem]]"
tags: [runbook, seguranca, lgpd]
---
# Trocar a chave de cifra de CPF e telefone

Quando: suspeita de vazamento da chave ou de acesso indevido ao banco, saída de alguém com acesso de dono ao Supabase, ou rotina anual. Ver [[ADR-058 CPF e telefone cifrados]].

1. Supabase → projeto → **SQL Editor** (roda como `postgres`).
2. `SELECT private.pii_rotacionar();` devolve `{"pacientes": N, "trocada_em": ...}`.
   - Numa transação só, cifra de novo CPF e telefone de todos os pacientes, recalcula os hashes de busca e grava a chave nova no Vault. Se der erro, nada muda.
   - Enquanto roda, as gravações em pacientes esperam. Leva segundos para milhares de pacientes. Prefira um horário calmo.
3. Conferir: no painel, buscar um paciente por CPF e outro por telefone.
4. A troca fica na auditoria (`pii_key / chave_trocada`) de cada hospital.

Não apague o segredo `ligasystem_pii_key` do Vault nem o recrie à mão: perder a chave é perder CPF e telefone.
Os backups anteriores à troca trazem junto o Vault da mesma época, então continuam legíveis se restaurados.
A API e o agente não podem chamar a função; só o dono do banco.
