---
tipo: decisao
status: aceita
data: 2026-12-10
projeto: "[[LigaSystem]]"
tags: [adr, contabilidade, exportacao, zip]
---
# ADR-079: Pacote do contador (ZIP)

## Contexto
Todo mês o contador pede as mesmas planilhas: diário, balancete, DRE, balanço e retenções, e agora o banco × contabilidade (ADR-078). Hoje são seis downloads, um por visão. Também não dá para saber, só pelos arquivos, se a competência estava fechada e integrada quando saíram.

## Decisão
- **Rota** `GET /accounting/package.zip?competencia=AAAA-MM` (faturamento e admin). O ZIP tem:
  - `LEIAME.txt`: hospital, CNPJ, competência, situação (aberta, fechada ou reaberta), quem gerou e quando, a lista de arquivos com o número de linhas, a conferência e os avisos (ver abaixo);
  - `01-diario`, `02-balancete`, `03-dre`, `04-balanco`, `05-retencoes-por-convenio`, `06-retencoes-creditos` e `07-banco-contabilidade`, todos `-AAAA-MM.csv`.
- **Conferência no LEIAME:** se o balancete fecha, a diferença entre extrato e Bancos, e os fatos a integrar e estornos pendentes.
- **Avisos no LEIAME:**
  - competência não fechada;
  - fatos a integrar ou estornos pendentes;
  - balancete que não fecha;
  - diferença entre banco e contabilidade;
  - planilha que não pôde ser gerada (por exemplo, sem a conta de Bancos). Nesse caso o ZIP sai sem ela.
- **Planilhas:** as mesmas funções das telas (ADR-072, ADR-070, ADR-078), byte a byte. Balancete e banco × contabilidade são calculados uma vez e servem à planilha e ao LEIAME. Assim a rota fica no teto de 30 consultas.
- **ZIP escrito à mão** (`src/lib/zip.ts`), sem dependência nova:
  - método 0 (sem compressão), CRC-32, nomes em UTF-8 (bit 11) e data e hora DOS no fuso do hospital;
  - limite de 4 GiB, sem ZIP64. As planilhas de um mês têm alguns kB.
  - Abre no Windows, no macOS, no `unzip` e no Python.
- **Auditoria:** uma exportação `contabil_pacote`, com a competência, os arquivos, o número de avisos e o tamanho. As planilhas de dentro não geram registro próprio.
- **Cabeçalhos da resposta:** `x-total-arquivos` e `x-avisos`.
- **Tela:** botão "Pacote do contador (ZIP)" na aba Contabilidade, para a competência escolhida. O aviso diz quantos avisos há no LEIAME.

## Alternativas consideradas
- **Biblioteca de ZIP com compressão (deflate):** é uma dependência a mais para ganhar alguns kB. O `zlib` do Node comprime, mas o "store" é mais simples de conferir e de testar.
- **Uma planilha só, com várias abas (XLSX):** exigiria biblioteca ou escrever o OOXML. O contador já importa os CSV no sistema dele.
- **Bloquear o pacote de competência aberta:** o contador às vezes quer a prévia. O LEIAME avisa, em destaque.

## Consequências
- Sem migration.
- **e2e 98x:**
  - 403 para a recepção e 400;
  - ZIP lido no teste: 8 arquivos, método 0, CRC conferido, nomes em UTF-8;
  - diário e balancete idênticos aos das telas;
  - LEIAME com situação, linhas, conferência e avisos;
  - uma auditoria só;
  - competência sem movimento gera as planilhas só com o cabeçalho.
