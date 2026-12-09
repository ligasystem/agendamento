// Mapa de módulos do Liga System: o menu radial da tela inicial (hub.js) é desenhado a partir daqui.
//
// Para manter:
//  • status 'integrado' = já existe no sistema; "ir" diz para onde o clique leva:
//      { tab }                    abre a aba (data-tab do index.html)
//      { tab: 'agenda', agType }  abre a Agenda já filtrada (consulta | exame | cirurgia | medicacao)
//      { tab: 'financeiro', finStatus }  abre o Financeiro já filtrado
//  • status 'em_breve' = módulo de gestão previsto; o clique só mostra a descrição.
//  • role: 'admin' = só aparece como disponível para quem tem esse papel (as abas também são restritas).
//  • cor: matiz HSL (0–360) do macro-módulo; icone: chave de ICONES em hub.js.

export const MODULOS = [
  {
    id: 'assistencial', nome: 'Assistencial', cor: 168, icone: 'coracao',
    descricao: 'Cuidado direto ao paciente: atendimento médico, enfermagem, internação crítica e prontuário.',
    subs: [
      { nome: 'Enfermagem', desc: 'Central de infusão: sinais vitais, checagem à beira do leito com dupla conferência, reações e extravasamento.', status: 'integrado', ir: { tab: 'enfermagem' } },
      { nome: 'Centro Cirúrgico', desc: 'Mapa cirúrgico do dia por sala: equipe, OPME, RPA e leito pós-operatório.', status: 'integrado', ir: { tab: 'cirurgico' } },
      { nome: 'Check-up', desc: 'Pacotes de exames com consulta de devolutiva, preço fechado rateado entre os itens, validade e acompanhamento por etapa.', status: 'integrado', ir: { tab: 'checkup' } },
      { nome: 'Consultório Médico', desc: 'Agenda de consultas por profissional e especialidade.', status: 'integrado', ir: { tab: 'agenda', agType: 'consulta' } },
      { nome: 'Home Care', desc: 'Atendimento domiciliar: elegibilidade, plano de visitas por categoria, agenda da semana, evolução com intercorrências e insumos que saem do estoque.', status: 'integrado', ir: { tab: 'homecare' } },
      { nome: 'Prescrição Eletrônica', desc: 'Prescrição de quimioterapia: dose por superfície corporal, peso ou AUC, dose máxima e cumulativa, dupla checagem da farmácia.', status: 'integrado', ir: { tab: 'quimio' } },
      { nome: 'Pronto-Atendimento', desc: 'Urgência oncológica: chegada, classificação de risco, neutropenia febril e sepse com antibiótico em 60 min, desfecho.', status: 'integrado', ir: { tab: 'pa' } },
      { nome: 'Prontuário Eletrônico (PEP)', desc: 'Alergias, problemas por CID-10, evoluções SOAP assinadas com adendo e linha do tempo de todos os módulos.', status: 'integrado', ir: { tab: 'prontuario' } },
      { nome: 'UTI / Terapia Intensiva', desc: 'Mapa dos leitos de UTI: livres, reservados e ocupados, com internação e alta.', status: 'integrado', ir: { tab: 'leitos', bedKind: 'uti' } },
    ],
  },
  {
    id: 'sadt', nome: 'SADT', cor: 200, icone: 'microscopio',
    descricao: 'Serviços de apoio ao diagnóstico e terapia: exames, laboratório e terapias oncológicas.',
    subs: [
      { nome: 'Anatomia Patológica', desc: 'Biópsias e peças da coleta ao laudo, comunicação ao médico e prazos de 30 e 60 dias do paciente oncológico.', status: 'integrado', ir: { tab: 'patologia' } },
      { nome: 'Banco de Sangue', desc: 'Agência transfusional: bolsas, tipagem, compatibilidade, prova cruzada, transfusão e reação (hemovigilância).', status: 'integrado', ir: { tab: 'sangue' } },
      { nome: 'Exames (Imagem e Análises Clínicas)', desc: 'Agenda de exames com preparo, sala e equipamento.', status: 'integrado', ir: { tab: 'agenda', agType: 'exame' } },
      { nome: 'Hemodiálise', desc: 'Programa de diálise crônica: escala por turno, máquinas com dedicação HBV e desinfecção, sessões com UF e intercorrências, sorologia e Kt/V mensal.', status: 'integrado', ir: { tab: 'hemodialise' } },
      { nome: 'Imunização', desc: 'Lotes e validade, esquema com intervalo mínimo, vacina viva bloqueada em quimioterapia, carteira e rede de frio.', status: 'integrado', ir: { tab: 'imunizacao' } },
      { nome: 'Laboratório', desc: 'Pedido, coleta, resultados com referência, valor crítico comunicado e liberação; alimenta a prescrição de QT.', status: 'integrado', ir: { tab: 'laboratorio' } },
      { nome: 'Quimioterapia', desc: 'Central de infusão: poltronas, protocolos e validação farmacêutica.', status: 'integrado', ir: { tab: 'agenda', agType: 'medicacao' } },
      { nome: 'Radioterapia', desc: 'Planos de tratamento (dose, frações, CID) com as sessões no acelerador em dias úteis.', status: 'integrado', ir: { tab: 'radioterapia' } },
      { nome: 'Transplantes', desc: 'Lista de espera com soro e prioridade, ofertas da central com ABO e prova cruzada, transplante e seguimento do enxerto.', status: 'integrado', ir: { tab: 'transplantes' } },
      { nome: 'Gestão de Laudos', desc: 'Fila dos exames realizados, prazo por modalidade, achado crítico e entrega ao paciente.', status: 'integrado', ir: { tab: 'laudos' } },
    ],
  },
  {
    id: 'hotelaria', nome: 'Hotelaria', cor: 32, icone: 'cama',
    descricao: 'Estrutura de acolhimento: leitos, limpeza, rouparia e alimentação.',
    subs: [
      { nome: 'Higienização', desc: 'Limpeza terminal na alta (bloqueia o leito até concluir), concorrente diária e checklist.', status: 'integrado', ir: { tab: 'higienizacao' } },
      { nome: 'Nutrição', desc: 'Avaliação com NRS 2002 e caquexia, metas de energia e proteína, prescrição dietética oral ou enteral, alerta na quimioterapia.', status: 'integrado', ir: { tab: 'nutricao' } },
      { nome: 'Rouparia', desc: 'Enxoval por local, cota por setor, distribuição, coleta, remessas à lavanderia com kg, relave, condenadas e baixas.', status: 'integrado', ir: { tab: 'rouparia' } },
      { nome: 'Gestão de Leitos / Camas', desc: 'Mapa de leitos do dia: livres, reservados e ocupados, com internação e alta.', status: 'integrado', ir: { tab: 'leitos' } },
      { nome: 'Conforto e Dietas', desc: 'Cardápio, mapa de dietas pela prescrição, jejum, refeição de acompanhante, aceitação e pedidos de conforto.', status: 'integrado', ir: { tab: 'conforto' } },
    ],
  },
  {
    id: 'apoio', nome: 'Apoio', cor: 262, icone: 'escudo',
    descricao: 'Serviços que sustentam a operação: esterilização, qualidade, segurança e integrações.',
    subs: [
      { nome: 'CME (Material e Esterilização)', desc: 'Cargas com indicador químico e biológico, validade, kit rastreado até o paciente e recolhimento.', status: 'integrado', ir: { tab: 'cme' } },
      { nome: 'Comunicação', desc: 'Integrações com outros sistemas por webhooks (ex.: LigaZap).', status: 'integrado', ir: { tab: 'webhooks' }, role: 'admin' },
      { nome: 'Controle de Infecção (CCIH)', desc: 'Liberação de antimicrobiano com revisão no 3º dia, vigilância de IRAS e germe multirresistente, precauções de isolamento.', status: 'integrado', ir: { tab: 'ccih' } },
      { nome: 'Manutenção', desc: 'Ordens de serviço e planos de preventiva; equipamento parado sai da agenda.', status: 'integrado', ir: { tab: 'manutencao' } },
      { nome: 'Qualidade / Acreditação', desc: 'Trilha de auditoria de todas as ações do sistema.', status: 'integrado', ir: { tab: 'auditoria' } },
      { nome: 'SAME', desc: 'Arquivo de prontuários físicos: volumes e local, pedidos com prazo, devolução, extravio e separação da agenda.', status: 'integrado', ir: { tab: 'same' } },
      { nome: 'SOS / Emergência Interna', desc: 'Códigos azul, amarelo e não clínicos, cronologia da parada com metas de choque e adrenalina, debriefing e carrinho de emergência.', status: 'integrado', ir: { tab: 'sos' } },
      { nome: 'Segurança do Paciente', desc: 'Notificação de incidentes e eventos adversos, análise de causa, plano de ação e prazo da ANVISA (Notivisa).', status: 'integrado', ir: { tab: 'seguranca' } },
      { nome: 'Usuários e Acessos', desc: 'Logins, papéis e redefinição de senha.', status: 'integrado', ir: { tab: 'usuarios' }, role: 'admin' },
    ],
  },
  {
    id: 'suprimentos', nome: 'Suprimentos', cor: 140, icone: 'caixa',
    descricao: 'Abastecimento do hospital: estoque, farmácia, compras e OPME.',
    subs: [
      { nome: 'Almoxarifado', desc: 'Saldo de materiais por item e lote.', status: 'integrado', ir: { tab: 'estoque' } },
      { nome: 'Compras', desc: 'Sugestão pelo estoque mínimo, pedido, aprovação, envio e recebimento com entrada no estoque.', status: 'integrado', ir: { tab: 'compras' } },
      { nome: 'Estoque', desc: 'Saldo, reservas por agendamento e alertas de mínimo e validade.', status: 'integrado', ir: { tab: 'estoque' } },
      { nome: 'Farmácia (Central e Satélite)', desc: 'Validação farmacêutica das infusões agendadas.', status: 'integrado', ir: { tab: 'agenda', agType: 'medicacao' } },
      { nome: 'Licitações', desc: 'Cotação, pregão, dispensa e inexigibilidade: propostas, homologação pelo menor preço, contratos com aditivos até 25% e execução que lança o título a pagar.', status: 'integrado', ir: { tab: 'licitacoes' } },
      { nome: 'Consignados / OPME', desc: 'Saldo, reservas por cirurgia, lote e validade de órteses, próteses e materiais especiais.', status: 'integrado', ir: { tab: 'estoque', stockCat: 'opme' } },
    ],
  },
  {
    id: 'faturamento', nome: 'Faturamento', cor: 48, icone: 'recibo',
    descricao: 'Da autorização à cobrança: convênios, particular, SUS e glosas.',
    subs: [
      { nome: 'Administração de Contratos', desc: 'Convênios, planos e tabela de cobertura: o que cada um cobre, por quanto e com que autorização.', status: 'integrado', ir: { tab: 'convenios' } },
      { nome: 'Auditoria (Médica e de Contas)', desc: 'Conferência das contas de convênio antes do envio: guia, autorização, carteirinha, laudo e valor.', status: 'integrado', ir: { tab: 'contasaud' } },
      { nome: 'Convênio e Particular', desc: 'Situação financeira de cada agendamento.', status: 'integrado', ir: { tab: 'financeiro' } },
      { nome: 'Gestão de Autorizações / Guias', desc: 'Agendamentos aguardando autorização do convênio.', status: 'integrado', ir: { tab: 'financeiro', finStatus: 'pendente_autorizacao' } },
      { nome: 'SUS AIH', desc: 'Laudo, AIH autorizada, internação e alta (motivo de saída, mudança de procedimento, longa permanência), lote por competência e retorno do SIH.', status: 'integrado', ir: { tab: 'aih' } },
      { nome: 'SUS APAC', desc: 'APAC de quimioterapia e radioterapia: solicitação, autorização, produção por competência e CSV para o SIA.', status: 'integrado', ir: { tab: 'apac' } },
      { nome: 'SUS BPA', desc: 'Produção ambulatorial do SUS por competência: BPA-C e BPA-I, pendências de cadastro, fechamento e CSV.', status: 'integrado', ir: { tab: 'bpa' } },
      { nome: 'Glosas e Recursos', desc: 'Glosas do demonstrativo, prazo de recurso, decisão da operadora e quanto foi recuperado.', status: 'integrado', ir: { tab: 'glosas' } },
    ],
  },
  {
    id: 'financeiro', nome: 'Financeiro', cor: 120, icone: 'moedas',
    descricao: 'Caixa do hospital: pagar, receber, bancos e repasses.',
    subs: [
      { nome: 'Contas a Pagar', desc: 'Títulos do pedido de compra recebido ou avulsos, parcelas, vencidos e pagamentos.', status: 'integrado', ir: { tab: 'contas' } },
      { nome: 'Contas a Receber', desc: 'Cobranças de particular pendentes.', status: 'integrado', ir: { tab: 'financeiro', finStatus: 'particular_pendente' } },
      { nome: 'Controle Bancário', desc: 'Contas, extrato OFX/CSV e conciliação com contas pagas, repasses de convênio e particulares.', status: 'integrado', ir: { tab: 'banco' } },
      { nome: 'Fluxo de Caixa', desc: 'Entradas e saídas realizadas e previstas, saldo dia a dia e o que está atrasado.', status: 'integrado', ir: { tab: 'fluxo' } },
      { nome: 'Repasses a Terceiros / Médicos', desc: 'Produção por profissional e procedimento (CSV), base para o cálculo dos honorários.', status: 'integrado', ir: { tab: 'relatorios' } },
      { nome: 'Retorno de Convênio', desc: 'Demonstrativos de pagamento, diferença como glosa e saldo a receber por convênio e idade.', status: 'integrado', ir: { tab: 'retorno' } },
      { nome: 'Tesouraria', desc: 'Caixa da recepção: turnos, recebimento particular com troco, sangria e suprimento, fechamento cego e conferência.', status: 'integrado', ir: { tab: 'tesouraria' } },
    ],
  },
  {
    id: 'controladoria', nome: 'Controladoria', cor: 220, icone: 'balanca',
    descricao: 'Controle econômico: contabilidade, custos, orçamento e patrimônio.',
    subs: [
      { nome: 'Contabilidade', desc: 'Plano de contas hospitalar, lançamentos em partidas dobradas e estorno, integração com contas a pagar, receitas, convênios e depreciação, fechamento da competência, balancete, razão, DRE e balanço.', status: 'integrado', ir: { tab: 'contabilidade' } },
      { nome: 'Custos (Absorção / Centro de Custos)', desc: 'Centros de custo, rateio das contas, materiais ao custo médio, absorção dos centros de apoio, resultado por setor e custo por procedimento.', status: 'integrado', ir: { tab: 'custos' } },
      { nome: 'Orçamento', desc: 'Planejado x realizado por centro de custo, com aprovação e reabertura justificada.', status: 'integrado', ir: { tab: 'orcamento' } },
      { nome: 'Patrimônio', desc: 'Bens tombados, depreciação no custo do centro, transferência, baixa e inventário físico.', status: 'integrado', ir: { tab: 'patrimonio' } },
      { nome: 'Projetos de Investimento', desc: 'Fluxo de caixa com VPL, TIR e payback; aprovação com justificativa do VPL negativo; desembolsos até o aprovado, revisão e pós-avaliação.', status: 'integrado', ir: { tab: 'investimentos' } },
    ],
  },
  {
    id: 'gerencial', nome: 'Gerencial', cor: 290, icone: 'grafico',
    descricao: 'Visão de gestão: estratégia, indicadores e relatórios.',
    subs: [
      { nome: 'BSC - Balanced Scorecard', desc: 'Mapa estratégico nas 4 perspectivas: objetivos, indicadores com meta e tolerância, farol, análise crítica do vermelho e vínculo com plano de ação.', status: 'integrado', ir: { tab: 'bsc' } },
      { nome: 'EIS', desc: 'Painel executivo: ocupação, absenteísmo, cancelamentos e canais de agendamento.', status: 'integrado', ir: { tab: 'indicadores' } },
      { nome: 'Planejamento Estratégico', desc: 'Planos de ação 5W2H com origem, responsável e prazos; andamento, reprogramação, conclusão com evidência e painel de atrasos.', status: 'integrado', ir: { tab: 'planejamento' } },
      { nome: 'Relatórios', desc: 'Agenda, faltas, financeiro e estoque por período, em CSV.', status: 'integrado', ir: { tab: 'relatorios' } },
      { nome: 'Indicadores Hospitalares', desc: 'Ocupação da grade e dos leitos, absenteísmo, cancelamentos e canal de origem.', status: 'integrado', ir: { tab: 'indicadores' } },
    ],
  },
  {
    id: 'atendimento', nome: 'Atendimento', cor: 186, icone: 'agenda',
    descricao: 'Porta de entrada do paciente: agenda, recepção, fila e relacionamento.',
    subs: [
      { nome: 'Agenda', desc: 'Agenda do dia com confirmação, check-in, falta e cancelamento.', status: 'integrado', ir: { tab: 'agenda' } },
      { nome: 'Recepção e Internação', desc: 'Cadastro e busca de pacientes.', status: 'integrado', ir: { tab: 'pacientes' } },
      { nome: 'SAC', desc: 'Ouvidoria: manifestações com protocolo e prazo em dias úteis, encaminhamento, resposta e reabertura; pesquisa de satisfação com NPS.', status: 'integrado', ir: { tab: 'sac' } },
      { nome: 'Visitas', desc: 'Portaria: visitantes e acompanhantes com crachá, limites, precauções da CCIH e restrições por paciente.', status: 'integrado', ir: { tab: 'visitas' } },
      { nome: 'Classificação de Risco / Triagem', desc: 'Cor por gravidade com tempo-alvo; o sistema eleva a cor em neutropenia febril, sepse, hipóxia e dor intensa.', status: 'integrado', ir: { tab: 'pa' } },
      { nome: 'Pré-Atendimento', desc: 'Novo agendamento com cobertura, estoque e preparo verificados.', status: 'integrado', ir: { tab: 'novo' } },
      { nome: 'Fila de Espera', desc: 'Pacientes aguardando vaga, avisados quando um horário abre.', status: 'integrado', ir: { tab: 'fila' } },
      { nome: 'Feriados e Bloqueios', desc: 'Feriados nacionais e bloqueios de sala, equipamento ou profissional, valendo em todos os canais.', status: 'integrado', ir: { tab: 'bloqueios' } },
    ],
  },
];
