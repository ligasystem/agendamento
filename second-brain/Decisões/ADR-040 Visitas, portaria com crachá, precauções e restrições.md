---
tipo: decisao
status: aceita
data: 2026-12-08
projeto: "[[LigaSystem]]"
tags: [adr, visitas, acompanhante, portaria, ccih, seguranca]
---
# ADR-040: Visitas, portaria com crachá, precauções e restrições

## Contexto
A clínica recebe acompanhantes na central de infusão, no centro cirúrgico e no pronto-atendimento, e visitantes de pacientes em leito. Sem registro, não se sabe quem está dentro, a orientação de precaução de contato não é garantida, e um pedido de "não deixar fulano entrar" depende da memória da portaria.

## Decisão
- **Entrada pelo prontuário do paciente** (`visits`):
  - exige um **atendimento do dia** (em atendimento, ou agendado/confirmado para hoje) ou **leito ocupado agora**; senão `PACIENTE_SEM_ATENDIMENTO`;
  - a visita fica ligada a esse atendimento, que dá o local (sala ou leito);
  - crachá `VIS-AAAA-NNNNNN`; saída pelo crachá ou pela lista.
- **Pessoa**: nome, documento (CPF com 11 dígitos, RG ou outro, normalizado sem pontuação), parentesco, nascimento e telefone opcionais.
  - a mesma pessoa não está dentro duas vezes (índice único parcial);
  - telas e painel mostram só os 4 últimos dígitos do documento.
- **Limites simultâneos por paciente**: 1 acompanhante e 2 visitantes, verificados sob trava por paciente (sem corrida entre dois guichês).
- **Precaução da CCIH**: com precaução ativa, a entrada exige registrar que a pessoa foi orientada (EPI e higiene das mãos); na **protetora** (imunossuprimido) só entra o acompanhante.
- **Idade**: visitante menor de 12 anos exige autorização registrada; acompanhante precisa ser maior de idade.
- **Direito a acompanhante** sinalizado para paciente com 60 anos ou mais (Estatuto da Pessoa Idosa) e menor de 18 (ECA).
- **Restrições** (`visit_restrictions`), com motivo e quem pediu (equipe, paciente, família):
  - **visitas suspensas** para o paciente;
  - **pessoa impedida** pelo documento;
  - encerrar exige motivo;
  - quem já está dentro e passa a estar impedido aparece com alerta no painel.
- **Painel**:
  - quem está dentro com tempo de permanência; visitante há mais de 2 horas em destaque;
  - saídas do dia e restrições ativas.
- **Acesso**: recepção, farmácia, faturamento e admin.

## Alternativas descartadas
- **Cadastro permanente de visitantes**: guardaria dados pessoais de terceiros além do necessário (LGPD); cada visita guarda só o que a portaria precisa, e o impedimento usa o documento.
- **Horário de visita fixo no sistema**: varia por setor e por clínica; fica como regra da portaria.
- **Foto e leitor de documento**: exigiria hardware e armazenamento de imagem; fora do escopo gratuito.

## Consequências
- A portaria passa a depender do atendimento estar na agenda (inclusive encaixe e pronto-atendimento) ou do leito ocupado.
- Para usar em produção, a recepção registra as entradas e saídas na aba Visitas; não há carga de dados.
