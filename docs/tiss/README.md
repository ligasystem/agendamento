# Schemas do Padrão TISS (ANS)

Cópia sem alterações dos arquivos `.xsd` do **Componente de Comunicação do Padrão TISS 4.03.00**, publicados pela ANS em
`PadroTISSComunicao_202511.zip` (página "Padrão TISS", gov.br/ans). Ficam aqui para o e2e validar cada guia gerada
(`xmllint --schema docs/tiss/schemas-4.03.00/tissV4_03_00.xsd`).

O app não lê esses arquivos em produção. Os domínios usados nas guias (CBO-S, códigos de glosa) foram extraídos deles para
`src/lib/tissDominios.ts`.

Para trocar de versão do TISS:
1. Baixe o componente de comunicação novo e substitua a pasta (`schemas-<versão>`).
2. Gere `src/lib/tissDominios.ts` de novo a partir do XSD novo e ajuste `TISS_VERSAO`.
3. Rode o e2e (seções 98h, solicitação; 98i, lote de faturamento; 98j, demonstrativo; 98k, recurso de glosa).

A Tabela 50 (tipo de atendimento) não está no XSD como lista de termos: os códigos usados no lote vêm da "TUSS - Demais terminologias" (Componente de Representação de Conceitos em Saúde, nov/2026). Os que o lote usa são 02, 03, 08, 09 e 23 (exame).
