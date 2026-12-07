---
tipo: runbook
projeto: "[[LigaSystem]]"
tags: [runbook, ligazap, whatsapp]
---
# Ligar o LigaZap ao LigaSystem

1. Chave do LigaSystem (terminal na pasta do projeto, `.env` de produção):
   `npm run key:create -- api_bot_whatsapp "LigaZap" hospital-exemplo` (aparece uma vez; não colar em arquivo nem chat).
2. LigaZap → Configurações → **Integração da agenda**:
   - URL base `https://ligasystem-api.onrender.com/api/v1/ligazap`, autenticação **Bearer**, segredo = chave do passo 1
   - tempo máximo **20 s**, sincronizar catálogo e ocupados (30 dias)
   - Operações: copiar o JSON de `docs/INTEGRACAO-LIGAZAP.md`
   - Testar `listarEspecialidades` → "Sincronizar agora"
3. LigaZap → Agenda: grade de cada profissional sincronizado (mesmo início do LigaSystem; duração = procedimento).
   `hospital-exemplo`: Dra. Exemplo Silva (Oncologia clínica) seg–sex 08:00–12:00, 40 min; Dr. Exemplo Santos (Mastologia) ter e qui 13:00–17:00, 30 min.
4. Testar pelo simulador do LigaZap e conferir no painel do LigaSystem.

Problemas: diário da integração no LigaZap mostra `CODIGO: mensagem` (ex.: `HORARIO_INDISPONIVEL`).
