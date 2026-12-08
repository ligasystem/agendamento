---
tipo: decisao
status: aceita
data: 2026-12-08
projeto: "[[LigaSystem]]"
tags: [adr, prontuario, pep, alergia, evolucao, soap, cid10, linha-do-tempo]
---
# ADR-034: Prontuário eletrônico, alergias e evolução assinada com adendo

## Contexto
Cada módulo já guardava sua parte da história do paciente (agenda, quimioterapia, laboratório, vacinas, nutrição, CCIH, pronto atendimento, patologia, transfusão), mas não havia uma visão única do paciente. Faltavam também três registros básicos de prontuário:
- **alergias**: nem a prescrição de quimioterapia nem a central de infusão sabiam de uma anafilaxia anterior;
- **lista de problemas**;
- **evolução clínica escrita**.

A legislação brasileira de prontuário (Resolução CFM 1.638/2002 e a Lei 13.787/2018 do prontuário digital) pede registro identificado, datado e íntegro: a anotação feita não se apaga.

## Decisão
- **Alergias** (`patient_allergies`):
  - campos: substância, categoria (medicamento, alimento, látex, contraste, outro), reação e gravidade (leve, moderada, grave, anafilaxia);
  - é uma ativa por substância, sem diferenciar maiúsculas; a inativação exige motivo (ex.: teste de provocação negativo) e a alergia fica no histórico;
  - "**nega alergias**" é um registro próprio, com quem e quando (colunas em `patients`), e não se registra com alergia ativa. Sem nenhum dos dois, o resumo mostra "**alergias não verificadas**".
- **Alerta de alergia**:
  - na prescrição de quimioterapia, a alergia ativa cujo nome casa com uma droga do protocolo vira o primeiro alerta ("ALERGIA: …"). O casamento compara o nome sem acento e sem diferenciar maiúsculas: a droga contém a substância ou o contrário;
  - a central de infusão mostra as alergias ativas ao lado do nome do paciente.
- **Lista de problemas** (`patient_problems`): CID-10 (C509 vira C50.9), descrição e início (não futuro). É um ativo por código; a resolução tem data e observação.
- **Evolução clínica** (`clinical_notes`, EVO-AAAA-NNNNNN):
  - tipos: consulta, evolução, intercorrência ou orientação, em SOAP; avaliação e plano são obrigatórios;
  - tem o profissional responsável e o usuário que assinou;
  - **não se altera nem se apaga**: o papel da aplicação no banco só tem SELECT e INSERT nessa tabela, e a tentativa de UPDATE falha com permissão negada (testado);
  - a correção é um **adendo** ligado à evolução original. Não existe adendo de adendo.
- **Resumo do paciente**: idade, convênio, alergias, problemas, precauções da CCIH, se está em quimioterapia, última avaliação nutricional e dieta ativa, exames liberados em 7 dias e evoluções com adendos.
- **Linha do tempo**: uma consulta que junta, por data, agenda, quimioterapia, laboratório, vacinas, nutrição e dieta, antimicrobianos, IRAS, pronto atendimento, patologia, transfusão, reações infusionais, radioterapia, evoluções e alergias, com filtro por tipo. Nada é copiado: cada módulo continua dono do seu registro.

## Consequências
- A anafilaxia registrada uma vez passa a aparecer na prescrição e na poltrona.
- A evolução tem integridade garantida pelo banco, não só pela tela.
- O casamento de nomes não reconhece classe nem reação cruzada (alergia a "platinas" não casa com carboplatina, por exemplo). A revisão farmacêutica continua necessária.
- A assinatura é a do usuário autenticado no sistema. Assinatura digital com certificado ICP-Brasil (exigida para eliminar o papel) não está implementada.
