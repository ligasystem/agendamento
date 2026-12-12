import { Router, type Request, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import { withTenantTx } from '../db.js';
import { AppError } from '../lib/errors.js';
import { fmtLocal } from '../lib/format.js';
import { allow, authenticate, BOT_AND_STAFF, STAFF } from '../middleware/auth.js';
import { limitarPorCredencial } from '../middleware/rateLimit.js';
import { idempotency } from '../middleware/idempotency.js';
import { availabilityQuerySchema, getAvailability } from '../services/availability.js';
import {
  authorizationSchema, cancelSchema, changeStatus, confirmAppointment, createAppointment, createAppointmentSchema,
  getAppointment, listByPatient, ownershipSchema, pharmaSchema, pharmaValidate, publicView, rescheduleAppointment,
  rescheduleSchema, statusSchema, updateAuthorization, cancelAppointment,
} from '../services/appointments.js';
import { audit } from '../services/audit.js';
import { definirCota, descartarLote, entrada, lotesDoItem, lotesVencendo } from '../services/inventory.js';
import { ligazap } from './ligazap.js';
import {
  abrirOs, ativarPlano, cancelarOs, cancelarSchema, concluirOs, concluirSchema, criarPlano, iniciarOs, iniciarSchema,
  listaOsSchema, obterOs, osSchema, painelManutencao, planoAtivoSchema, planoSchema, prorrogarOs, prorrogarSchema,
} from '../services/manutencao.js';
import {
  entregarLaudo, entregarLaudoSchema, iniciarLaudo, iniciarLaudoSchema, liberarLaudo, liberarLaudoSchema, listaLaudosSchema,
  listarLaudos, obterLaudo,
} from '../services/laudos.js';
import {
  aceitarGlosa, aceiteSchema, decidirRecurso, decisaoSchema, glosaSchema, listaGlosasSchema, listarGlosas, obterGlosa, recorrerGlosa,
  recursoSchema, registrarGlosa,
} from '../services/glosas.js';
import {
  aprovarPedido, aprovarSchema, ativarFornecedor, cancelarPedido, cancelarPedidoSchema, criarFornecedor, criarPedido, enviarPedido,
  enviarSchema, fornecedorAtivoSchema, fornecedorSchema, listaPedidosSchema, listarFornecedores, listarPedidos, obterPedido, pedidoSchema,
  receberPedido, receberSchema, sugestaoCompra,
} from '../services/compras.js';
import {
  cancelarTitulo, cancelarTituloSchema, doPedidoSchema, lancarDoPedido, lancarTitulo, listaTitulosSchema, listarTitulos, pagarSchema,
  pagarTitulo, tituloSchema,
} from '../services/contasPagar.js';
import {
  atualizarProcedimentoSus, atualizarProfissionalSus, cadastroSus, competenciaSchema, exportarBpa, exportarBpaSchema, fecharBpa, producaoBpa,
  procedimentoSusSchema, profissionalSusSchema, reabrirBpa, reabrirSchema, atualizarPacienteSus, pacienteSusSchema,
} from '../services/bpa.js';
import {
  estornarRetorno, estornoSchema, listaRetornosSchema, listarRecebiveis, listarRetornos, obterRetorno, recebiveisSchema, registrarRetorno, retornoSchema,
} from '../services/retornoConvenio.js';
import {
  atualizarConvenio, coberturaConvenio, coberturaQuerySchema, coberturaSchema, convenioSchema, convenioUpdateSchema, criarConvenio,
  criarPlano as criarPlanoConvenio, listarConvenios, planoSchema as planoConvenioSchema, renomearPlano, salvarCobertura,
} from '../services/convenios.js';
import { fluxoDeCaixa, fluxoSchema } from '../services/fluxoCaixa.js';
import { margemPorConvenio, margemSchema, simularReajuste, simulacaoSchema } from '../services/margemConvenio.js';
import { cancelarComplemento, cancelarComplementoSchema, complementoSchema, listaComplementosSchema, listarComplementos, registrarComplementos } from '../services/complementos.js';
import { bancoContabil, bancoContabilSchema } from '../services/bancoContabil.js';
import * as hon from '../services/honorarios.js';
import * as com from '../services/comissoes.js';
import * as orp from '../services/orcamentoParticular.js';
import * as atd from '../services/atestados.js';
import * as rec from '../services/receituario.js';
import * as rtn from '../services/retornos.js';
import * as ch from '../services/chamada.js';
import * as pre from '../services/preConsulta.js';
import * as encm from '../services/encaminhamentos.js';
import * as pex from '../services/pedidoExames.js';
import * as rlm from '../services/relatorioMedico.js';
import * as ds from '../services/diarioSintomas.js';
import * as ba from '../services/buscaAtiva.js';
import * as ret from '../services/retencoes.js';
import * as car from '../services/cartoes.js';
import * as vad from '../services/vendasAdquirente.js';
import * as dmed from '../services/dmed.js';
import * as nfse from '../services/nfse.js';
import * as esc from '../services/escala.js';
import * as tele from '../services/teleconsulta.js';
import * as portalSvc from '../services/portal.js';
import * as assSvc from '../services/assinatura.js';
import * as cob from '../services/cobranca.js';
import * as lgpd from '../services/lgpd.js';
import { acaoFimSchema, acaoSchema, analiseSchema, analisarEvento, concluirEvento, criarAcao, descartarEvento, descartarSchema, encerrarAcao,
  listaEventosSchema, listarEventos, notificarEvento, notificarSchema, notivisaSchema, obterEvento, registrarNotivisa } from '../services/segurancaPaciente.js';
import { cancelarLimpeza, cancelarLimpezaSchema, concluirLimpeza, concluirLimpezaSchema, gerarRotina, iniciarLimpeza, listaLimpezaSchema,
  listarLimpezas, pedirLimpeza, pedirLimpezaSchema } from '../services/higienizacao.js';
import { abrirCarga, atualizarKit, biologicoSchema, cargaSchema, criarKit, devolverKit, kitSchema, kitUpdateSchema, obterCarga, obterKit,
  painelCme, registrarBiologico, registrarResultado, resultadoCargaSchema, usarKit, usoKitSchema } from '../services/cme.js';
import { cancelamentoSchema as cancelamentoApSchema, cancelarExameAp, coletaSchema, comunicacaoSchema, comunicarResultado,
  enviarAoLaboratorio, envioSchema, informarInicioTratamento, listaApSchema, obterExameAp, painelAp, registrarColeta,
  registrarResultadoAp, resultadoSchema as resultadoApSchema, tratamentoSchema } from '../services/anatomiaPatologica.js';
import { bolsaSchema, cancelamentoStSchema, cancelarSolicitacao, descartarBolsa, descarteSchema, devolucaoSchema, devolverBolsa,
  fimSchema, finalizarTransfusao, iniciarTransfusao, inicioSchema, obterSolicitacao, painelAgencia, receberBolsa, reservaSchema,
  reservarBolsas, solicitacaoSchema, solicitarTransfusao } from '../services/agenciaTransfusional.js';
import { chamadaSchema, chamarPaciente, chegadaSchema, colocarEmObservacao, desfechoSchema, evasaoSchema, listaPaSchema, obterPassagem,
  painelPa, registrarAntibiotico, registrarChegada, registrarDesfecho, registrarEvasao, triagemSchema, triar } from '../services/prontoAtendimento.js';
import { atualizarDroga, calcular, calculoSchema, devolucaoPqSchema, devolverPrescricao, drogaSchema, drogaUpdateSchema, incluirDroga, listarProtocolos,
  obterPrescricao, painelQtSchema, painelQuimio, prescricaoPendente, prescricaoSchema, prescrever, suspenderPrescricao, suspensaoSchema, validarPrescricao } from '../services/prescricaoQuimio.js';
import { administracaoSchema, concluirAdministracao, fimAdmSchema, iniciarAdministracao, interromperAdministracao, interrupcaoSchema,
  painelEnfSchema, painelEnfermagem, reacaoSchema, registrarReacao, registrarSinais, sinaisSchema } from '../services/enfermagem.js';
import * as lab from '../services/laboratorio.js';
import * as jornadas from '../services/jornadas.js';
import * as sso from '../services/sso.js';
import * as tiss from '../services/tiss.js';
import * as tissLotes from '../services/tissLotes.js';
import { demonstrativoSchema, importarDemonstrativo } from '../services/tissDemonstrativo.js';
import * as tissRecursos from '../services/tissRecursos.js';
import { painel as painelFaturamento, painelSchema as painelFaturamentoSchema } from '../services/painelFaturamento.js';
import { analiseGlosas, analiseSchema as analiseGlosasSchema } from '../services/analiseGlosas.js';
import * as exp from '../services/exportacoes.js';
import * as adt from '../services/aditivos.js';
import * as ccih from '../services/ccih.js';
import * as imu from '../services/imunizacao.js';
import * as nut from '../services/nutricao.js';
import * as pep from '../services/prontuario.js';
import * as sos from '../services/sos.js';
import * as cst from '../services/custos.js';
import * as orc from '../services/orcamento.js';
import * as pat from '../services/patrimonio.js';
import * as bco from '../services/banco.js';
import * as vis from '../services/visitas.js';
import * as ouv from '../services/ouvidoria.js';
import * as tes from '../services/tesouraria.js';
import * as same from '../services/same.js';
import * as rou from '../services/rouparia.js';
import * as pln from '../services/planejamento.js';
import * as bsc from '../services/bsc.js';
import * as lic from '../services/licitacoes.js';
import * as inv from '../services/investimentos.js';
import * as chk from '../services/checkup.js';
import * as hc from '../services/homeCare.js';
import * as hd from '../services/hemodialise.js';
import * as tpl from '../services/transplantes.js';
import * as cd from '../services/confortoDietas.js';
import * as aih from '../services/aih.js';
import * as ctb from '../services/contabilidade.js';
import { auditarConta, auditarSchema, corrigirGuia, guiaSchema, listaAuditoriaSchema, listarContas, obterConta } from '../services/auditoriaContas.js';
import { addToWaitlist, waitlistSchema } from '../services/waitlist.js';
import {
  diaSchema, enviarRpa, indicadores, mapaCirurgico, mapaLeitos, mudarReservaLeito, periodoSchema, relatorioCsv,
  relatorioSchema, reservaLeitoSchema,
} from '../services/gestao.js';
import {
  criarCurso, cursoSchema, listaCursosSchema, listarCursos, obterCurso, reporFracoes, suspenderCurso, suspenderSchema,
} from '../services/radioterapia.js';
import {
  aplicarFeriados, aplicarFeriadosSchema, bloqueioSchema, criarBloqueio, feriadosSchema, listaBloqueiosSchema, listarBloqueios,
  listarFeriados, removerBloqueios, removerSchema,
} from '../services/bloqueios.js';
import {
  autorizarApac, autorizarSchema, encerrarApac, encerrarSchema, exportarCompetencia, exportarSchema, listaApacSchema, listarApacs,
  negarApac, negarSchema, obterApac, solicitarApac, solicitarSchema,
} from '../services/apac.js';
import {
  createPatient, getPatient, patientCreateSchema, patientUpdateSchema, searchPatients, updatePatient,
} from '../services/patientAdmin.js';
import {
  changePassword, changePasswordSchema, createUser, listUsers, logout, resetPassword, updateUser,
  userCreateSchema, userUpdateSchema,
} from '../services/users.js';
import { chaveCriarSchema, chaveTrocarSchema, criarChave, listarChaves, revogarChave, trocarChave } from '../services/apiKeys.js';

const h = (fn: (req: Request, res: Response) => Promise<unknown>) =>
  (req: Request, res: Response, next: NextFunction) => fn(req, res).catch(next);

/** Executa no contexto do tenant autenticado (RLS) e responde JSON. */
const tx = <T>(req: Request, fn: (db: any) => Promise<T>) => withTenantTx(req.ctx.tenantId, fn, `${req.method} ${req.baseUrl}${req.route?.path ?? req.path}`);
const uuidParam = (req: Request) => z.string().uuid({ message: 'id inválido' }).parse(req.params.id);

export const api = Router();
api.use(authenticate);
api.use(limitarPorCredencial);

// Conector de API do LigaZap (atendimento de WhatsApp): rotas no formato que ele já sabe chamar
api.use('/ligazap', allow('api_bot_whatsapp'), ligazap);

// =====================================================================================
// Endpoints do AGENTE DE IA (WhatsApp) — também acessíveis à recepção
// =====================================================================================
api.get('/me', h(async (req, res) => {
  const { tenantId, tenantName, role, actorName, actorType, email, mustChangePassword, timezone, settings, licenses } = req.ctx;
  res.json({
    tenant_id: tenantId, tenant: tenantName, papel: role, tipo_acesso: actorType === 'user' ? 'usuario' : 'chave',
    nome: actorName, chave: actorType === 'api_key' ? actorName : undefined, email,
    troca_senha_obrigatoria: !!mustChangePassword, fuso_horario: timezone, licencas: licenses, politicas: settings,
  });
}));

// ------------------------------------------------------------------ sessão do usuário
api.post('/auth/logout', h(async (req, res) => {
  await tx(req, (db) => logout(db, req.ctx));
  res.json({ ok: true });
}));

api.post('/auth/password', h(async (req, res) => {
  const b = changePasswordSchema.parse(req.body);
  res.json(await tx(req, (db) => changePassword(db, req.ctx, b)));
}));

// ------------------------------------------------------------------ usuários do hospital (somente admin)
api.get('/users', allow('admin'), h(async (req, res) => {
  res.json({ usuarios: await tx(req, (db) => listUsers(db)) });
}));

api.post('/users', allow('admin'), h(async (req, res) => {
  const b = userCreateSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => createUser(db, req.ctx, b)));
}));

api.patch('/users/:id', allow('admin'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = userUpdateSchema.parse(req.body);
  if (id === req.ctx.actorId && (b.ativo === false || (b.papel && b.papel !== 'admin')))
    throw new AppError(422, 'AUTO_REBAIXAMENTO', 'Você não pode desativar nem tirar o papel de admin do seu próprio usuário');
  res.json(await tx(req, (db) => updateUser(db, req.ctx, id, b)));
}));

api.post('/users/:id/reset-password', allow('admin'), h(async (req, res) => {
  const id = uuidParam(req);
  if (id === req.ctx.actorId) throw new AppError(422, 'USE_TROCA_DE_SENHA', 'Para a sua própria senha, use "Trocar senha"');
  res.json(await tx(req, (db) => resetPassword(db, req.ctx, id)));
}));

// ------------------------------------------------------------------ login pelo provedor do hospital (OIDC, somente admin)
const ssoRedirect = (req: Request) => `${process.env.PUBLIC_BASE_URL ?? `${req.protocol}://${req.get('host')}`}/api/v1/auth/sso/callback`;
api.get('/sso', allow('admin'), h(async (req, res) => {
  res.json(await tx(req, (db) => sso.lerConfig(db, ssoRedirect(req))));
}));
api.put('/sso', allow('admin'), h(async (req, res) => {
  const b = sso.ssoConfigSchema.parse(req.body);
  res.json(await tx(req, (db) => sso.salvarConfig(db, req.ctx, b, ssoRedirect(req))));
}));
api.delete('/users/:id/sso', allow('admin'), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => sso.desvincular(db, req.ctx, id)));
}));

// ------------------------------------------------------------------ chaves de API (somente admin)
api.get('/api-keys', allow('admin'), h(async (req, res) => {
  res.json(await tx(req, (db) => listarChaves(db, req.ctx)));
}));
api.post('/api-keys', allow('admin'), h(async (req, res) => {
  const b = chaveCriarSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => criarChave(db, req.ctx, b)));
}));
api.post('/api-keys/:id/rotate', allow('admin'), h(async (req, res) => {
  const id = uuidParam(req), b = chaveTrocarSchema.parse(req.body ?? {});
  res.status(201).json(await tx(req, (db) => trocarChave(db, req.ctx, id, b)));
}));
api.post('/api-keys/:id/revoke', allow('admin'), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => revogarChave(db, req.ctx, id)));
}));

/** Catálogo para o agente: códigos de procedimentos, especialidades, convênios e protocolos. */
api.get('/catalog', allow(...BOT_AND_STAFF, 'farmacia', 'faturamento'), h(async (req, res) => {
  const bot = req.ctx.isBot;
  res.json(await tx(req, async (db) => ({
    especialidades: (await db.query(`SELECT id, code AS codigo, name AS nome FROM specialties ORDER BY name`)).rows,
    procedimentos: (await db.query(
      `SELECT p.id, p.code AS codigo, p.name AS nome, p.appointment_type AS tipo, p.default_subtype AS subtipo,
              s.code AS especialidade, p.duration_minutes AS duracao_minutos, p.room_kind AS tipo_sala, p.exam_modality AS modalidade, p.bot_bookable AS agendavel_pelo_whatsapp,
              p.requires_pharma_validation AS exige_validacao_farmaceutica, pr.title AS preparo
         FROM procedures p LEFT JOIN specialties s ON s.id = p.specialty_id LEFT JOIN preparos pr ON pr.id = p.preparo_id
        WHERE p.active ORDER BY p.appointment_type, p.name`)).rows,
    protocolos_terapeuticos: (await db.query(
      `SELECT t.id, t.code AS codigo, t.name AS nome, p.code AS procedimento,
              t.premedication_minutes + t.infusion_minutes + t.observation_minutes AS duracao_minutos, t.requires_bed AS exige_leito
         FROM therapy_protocols t JOIN procedures p ON p.id = t.procedure_id ORDER BY t.code`)).rows,
    profissionais: (await db.query(
      `SELECT pf.id, pf.name AS nome, pf.kind AS categoria, s.code AS especialidade FROM professionals pf
         LEFT JOIN specialties s ON s.id = pf.specialty_id WHERE pf.active ${bot ? "AND pf.kind = 'medico'" : ''} ORDER BY pf.name`)).rows,
    convenios: (await db.query(
      `SELECT i.id, i.name AS nome, i.kind AS tipo,
              coalesce(json_agg(json_build_object('id', pl.id, 'nome', pl.name)) FILTER (WHERE pl.id IS NOT NULL), '[]') AS planos
         FROM insurers i LEFT JOIN insurance_plans pl ON pl.insurer_id = i.id WHERE i.active GROUP BY i.id ORDER BY i.name`)).rows,
    salas: bot ? undefined : (await db.query(`SELECT id, name AS nome, kind AS tipo FROM rooms WHERE active ORDER BY name`)).rows,
  })));
}));

api.get('/availability', allow(...BOT_AND_STAFF), h(async (req, res) => {
  const q = availabilityQuerySchema.parse(req.query);
  res.json(await tx(req, (db) => getAvailability(db, req.ctx, q)));
}));

api.post('/appointments', allow(...BOT_AND_STAFF), idempotency({ requiredForBot: true }), h(async (req, res) => {
  const body = createAppointmentSchema.parse(req.body);
  const dto = await tx(req, (db) => createAppointment(db, req.ctx, body));
  res.status(201).json(publicView(dto));
}));

// ---- agenda multidisciplinar (jornadas)
api.get('/pathways', allow(...STAFF), h(async (req, res) => { res.json(await tx(req, (db) => jornadas.listarJornadas(db))); }));
api.post('/pathways', allow('admin'), h(async (req, res) => {
  const b = jornadas.jornadaSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => jornadas.criarJornada(db, req.ctx, b)));
}));
api.patch('/pathways/:id', allow('admin'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = z.object({ ativo: z.boolean() }).strict().parse(req.body);
  res.json(await tx(req, (db) => jornadas.ativarJornada(db, req.ctx, id, b.ativo)));
}));
api.get('/pathways/:codigo/availability', allow('recepcao'), h(async (req, res) => {
  const q = jornadas.jornadaDispSchema.parse(req.query);
  res.json(await tx(req, (db) => jornadas.disponibilidadeJornada(db, req.ctx, String(req.params.codigo), q)));
}));
api.post('/pathways/:codigo/appointments', allow('recepcao'), idempotency(), h(async (req, res) => {
  const b = jornadas.agendarJornadaSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => jornadas.agendarJornada(db, req.ctx, String(req.params.codigo), b)));
}));
api.get('/appointment-groups/:id', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => jornadas.obterGrupo(db, req.ctx, id)));
}));
api.post('/appointment-groups/:id/reschedule', allow('recepcao'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = jornadas.reagendarGrupoSchema.parse(req.body);
  res.json(await tx(req, (db) => jornadas.reagendarGrupo(db, req.ctx, id, b)));
}));
api.post('/appointment-groups/:id/cancel', allow('recepcao'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = z.object({ motivo: z.string().trim().min(3).max(300) }).parse(req.body);
  res.json(await tx(req, (db) => jornadas.cancelarGrupo(db, req.ctx, id, b.motivo)));
}));

api.get('/appointments/patient', allow(...BOT_AND_STAFF), h(async (req, res) => {
  const q = z.object({ telefone: z.string().optional(), cpf: z.string().optional(), prontuario: z.string().optional(),
                       incluir_passados: z.enum(['true', 'false']).optional() }).parse(req.query);
  if (req.ctx.isBot && !q.telefone && !q.cpf)
    throw new AppError(400, 'IDENTIFICACAO_OBRIGATORIA', 'O agente deve informar o telefone da conversa ou o CPF');
  res.json(await tx(req, (db) => listByPatient(db, req.ctx, { ...q, incluir_passados: q.incluir_passados === 'true' })));
}));

api.get('/appointments/:id/preparo', allow(...BOT_AND_STAFF), h(async (req, res) => {
  const id = uuidParam(req);
  const o = ownershipSchema.parse(req.query);
  res.json(await tx(req, async (db) => {
    const dto = await getAppointment(db, req.ctx, id);
    if (req.ctx.isBot) {
      const { _internal } = dto;
      const phoneOk = o.telefone && _internal.phone?.endsWith(o.telefone.replace(/\D/g, '').slice(-11));
      const cpfOk = o.cpf && _internal.cpf === o.cpf.replace(/\D/g, '');
      if (!phoneOk && !cpfOk) throw new AppError(403, 'ACESSO_NEGADO', 'Agendamento não pertence ao paciente desta conversa');
    }
    return {
      agendamento_id: dto.id, protocolo: dto.protocolo, procedimento: dto.procedimento.nome,
      inicio_local: dto.inicio_local, local: dto.local, preparo: dto.preparo,
      mensagem_whatsapp: dto.preparo?.texto_whatsapp ?? 'Este atendimento não exige preparo especial. Chegue com 15 minutos de antecedência.',
    };
  }));
}));

api.patch('/appointments/:id/confirm', allow(...BOT_AND_STAFF), idempotency(), h(async (req, res) => {
  const id = uuidParam(req);
  const b = ownershipSchema.parse(req.body ?? {});
  res.json(await tx(req, (db) => confirmAppointment(db, req.ctx, id, b)));
}));

api.patch('/appointments/:id/cancel', allow(...BOT_AND_STAFF), idempotency(), h(async (req, res) => {
  const id = uuidParam(req);
  const b = cancelSchema.parse(req.body);
  res.json(await tx(req, (db) => cancelAppointment(db, req.ctx, id, b)));
}));

api.patch('/appointments/:id/reschedule', allow(...BOT_AND_STAFF), idempotency({ requiredForBot: true }), h(async (req, res) => {
  const id = uuidParam(req);
  const b = rescheduleSchema.parse(req.body);
  res.json(await tx(req, (db) => rescheduleAppointment(db, req.ctx, id, b)));
}));

api.post('/waitlist', allow(...BOT_AND_STAFF), idempotency(), h(async (req, res) => {
  const b = waitlistSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => addToWaitlist(db, req.ctx, b)));
}));

// =====================================================================================
// Backoffice (Recepção, Farmácia, Faturamento, Admin) — usado pela Web UI
// =====================================================================================
api.get('/appointments', allow(...STAFF), h(async (req, res) => {
  const q = z.object({ data: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), tipo: z.string().optional(), status: z.string().optional() }).parse(req.query);
  const rows = await tx(req, async (db) => (await db.query(
    `SELECT a.id, a.protocol AS protocolo, a.status, a.type AS tipo, a.subtype AS subtipo, a.start_at, a.end_at, a.source AS origem,
            a.pharma_validation_status AS validacao_farmaceutica, a.encaixe_reason AS encaixe_motivo, a.inventory_alerts AS alertas_estoque,
            p.name AS paciente, p.medical_record AS prontuario, pr.name AS procedimento, tp.code AS protocolo_terapeutico,
            pf.name AS profissional, r.name AS sala, ch.code AS poltrona, e.name AS equipamento,
            f.status AS status_financeiro, coalesce(i.name, 'Particular') AS convenio,
            a.fraction_number AS fracao, rc.fractions AS fracoes
       FROM appointments a JOIN patients p ON p.id = a.patient_id JOIN procedures pr ON pr.id = a.procedure_id
       JOIN rooms r ON r.id = a.room_id LEFT JOIN professionals pf ON pf.id = a.professional_id
       LEFT JOIN chairs ch ON ch.id = a.chair_id LEFT JOIN equipments e ON e.id = a.equipment_id
       LEFT JOIN therapy_protocols tp ON tp.id = a.therapy_protocol_id
       LEFT JOIN financial_records f ON f.appointment_id = a.id LEFT JOIN insurers i ON i.id = f.insurer_id
       LEFT JOIN radiotherapy_courses rc ON rc.id = a.radiotherapy_course_id
      WHERE (a.start_at AT TIME ZONE $2)::date = $1::date AND ($3::text IS NULL OR a.type::text = $3)
        AND ($4::text IS NULL OR a.status::text = $4)
      ORDER BY a.start_at, r.name`, [q.data, req.ctx.timezone, q.tipo || null, q.status || null])).rows);
  res.json({ data: q.data, agendamentos: rows.map((r: any) => ({ ...r, inicio_local: fmtLocal(r.start_at, req.ctx.timezone) })) });
}));

// Pacientes (recepção): busca, cadastro e edição
api.get('/patients', allow(...STAFF), h(async (req, res) => {
  const q = z.object({ busca: z.string().trim().min(2, 'digite ao menos 2 caracteres') }).parse(req.query);
  res.json({ pacientes: await tx(req, (db) => searchPatients(db, q.busca)) });
}));

api.get('/patients/:id', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => getPatient(db, id)));
}));

api.post('/patients', allow('recepcao'), h(async (req, res) => {
  const b = patientCreateSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => createPatient(db, req.ctx, b)));
}));

api.patch('/patients/:id', allow('recepcao'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = patientUpdateSchema.parse(req.body);
  res.json(await tx(req, (db) => updatePatient(db, req.ctx, id, b)));
}));

api.get('/appointments/:id', allow(...STAFF, 'api_bot_whatsapp'), h(async (req, res) => {
  const id = uuidParam(req);
  if (req.ctx.isBot) throw new AppError(403, 'ACESSO_NEGADO', 'Use GET /appointments/patient com o telefone do paciente');
  res.json(await tx(req, async (db) => publicView(await getAppointment(db, req.ctx, id))));
}));

api.patch('/appointments/:id/status', allow('recepcao'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = statusSchema.parse(req.body);
  res.json(await tx(req, (db) => changeStatus(db, req.ctx, id, b)));
}));

api.patch('/appointments/:id/pharma-validation', allow('farmacia'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = pharmaSchema.parse(req.body);
  res.json(await tx(req, async (db) => {
    const pend = b.status === 'validado' ? await prescricaoPendente(db, id) : undefined;
    if (pend) throw new AppError(422, 'PRESCRICAO_PENDENTE', `Há a prescrição de quimioterapia ${pend} pendente: valide-a na aba Prescrição de QT (dupla checagem das doses)`);
    return pharmaValidate(db, req.ctx, id, b);
  }));
}));

api.patch('/appointments/:id/authorization', allow('faturamento', 'recepcao'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = authorizationSchema.parse(req.body);
  res.json(await tx(req, (db) => updateAuthorization(db, req.ctx, id, b)));
}));

api.get('/inventory', allow(...STAFF), h(async (req, res) => {
  res.json(await tx(req, async (db) => ({ itens: (await db.query(
    `SELECT id, code AS codigo, name AS nome, category AS categoria, unit AS unidade, quantity_on_hand AS saldo,
            quantity_reserved AS reservado, quantity_on_hand - quantity_reserved AS disponivel, min_stock AS minimo,
            lot AS lote, expires_at AS validade, daily_quota AS cota_diaria,
            CASE WHEN quantity_on_hand - quantity_reserved <= 0 THEN 'sem_saldo'
                 WHEN quantity_on_hand - quantity_reserved < min_stock THEN 'abaixo_minimo' ELSE 'ok' END AS situacao
       FROM inventory_items WHERE active ORDER BY category, name`)).rows })));
}));

api.post('/inventory/:id/entries', allow('farmacia'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = z.object({ quantidade: z.number().positive(), lote: z.string().optional(), validade: z.string().optional(),
                       nota: z.string().optional() }).parse(req.body);
  res.status(201).json(await tx(req, async (db) => {
    const { rowCount } = await db.query(`SELECT 1 FROM inventory_items WHERE id = $1 FOR UPDATE`, [id]);
    if (!rowCount) throw new AppError(404, 'NAO_ENCONTRADO', 'Item não encontrado');
    const loteId = await entrada(db, req.ctx, id, b.quantidade, { lote: b.lote, validade: b.validade, nota: b.nota });
    await audit(db, req.ctx, { entity: 'inventory_item', entityId: id, action: 'entrada', reason: b.nota, diff: b });
    const { rows: [it] } = await db.query(`SELECT id, code, quantity_on_hand, quantity_reserved FROM inventory_items WHERE id = $1`, [id]);
    return { ...it, lote_id: loteId };
  }));
}));

api.get('/inventory/expiring', allow(...STAFF), h(async (req, res) => {
  const q = z.object({ dias: z.coerce.number().int().min(0).max(365).default(30) }).parse(req.query);
  res.json(await tx(req, async (db) => ({ dias: q.dias, lotes: await lotesVencendo(db, q.dias, req.ctx.timezone) })));
}));

api.get('/inventory/:id/lots', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => lotesDoItem(db, id)));
}));

api.post('/inventory/lots/:id/discard', allow('farmacia'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = z.object({ motivo: z.string().trim().min(3) }).parse(req.body);
  res.json(await tx(req, (db) => descartarLote(db, req.ctx, id, b.motivo)));
}));

api.patch('/inventory/:id', allow('farmacia'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = z.object({ cota_diaria: z.number().positive().nullable() }).strict().parse(req.body);
  res.json(await tx(req, (db) => definirCota(db, req.ctx, id, b.cota_diaria)));
}));

api.get('/financial', allow(...STAFF), h(async (req, res) => {
  const q = z.object({ status: z.string().optional() }).parse(req.query);
  res.json(await tx(req, async (db) => ({ registros: (await db.query(
    `SELECT f.id, f.status, f.guide_number AS guia, f.authorization_number AS senha, f.amount_expected AS valor_previsto,
            f.copay_amount AS coparticipacao, f.warnings AS avisos, coalesce(i.name,'Particular') AS convenio, pl.name AS plano,
            a.id AS agendamento_id, a.protocol AS protocolo, a.start_at, a.status AS status_agendamento, p.name AS paciente, pr.name AS procedimento
       FROM financial_records f JOIN appointments a ON a.id = f.appointment_id JOIN patients p ON p.id = f.patient_id
       JOIN procedures pr ON pr.id = a.procedure_id LEFT JOIN insurers i ON i.id = f.insurer_id LEFT JOIN insurance_plans pl ON pl.id = f.plan_id
      WHERE ($1::text IS NULL OR f.status::text = $1) ORDER BY a.start_at DESC LIMIT 200`, [q.status || null])).rows })));
}));

api.patch('/financial/:id/payment', allow('faturamento', 'recepcao'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = z.object({ forma: z.enum(['pix', 'cartao', 'dinheiro', 'boleto']), motivo: z.string().optional(), cartao: car.cartaoVendaSchema.optional() }).parse(req.body);
  res.json(await tx(req, (db) => tes.pagamentoFinanceiro(db, req.ctx, id, b)));
}));

api.get('/waitlist', allow(...STAFF), h(async (req, res) => {
  res.json(await tx(req, async (db) => ({ fila: (await db.query(
    `SELECT w.id, w.status, w.priority AS prioridade, w.type AS tipo, w.preferred_period AS periodo, w.source AS origem,
            w.created_at, w.notified_at, p.name AS paciente, p.phone_whatsapp AS telefone, pr.name AS procedimento, s.name AS especialidade
       FROM waitlist w JOIN patients p ON p.id = w.patient_id LEFT JOIN procedures pr ON pr.id = w.procedure_id
       LEFT JOIN specialties s ON s.id = w.specialty_id
      WHERE w.status IN ('aguardando','notificado')
      ORDER BY CASE w.priority WHEN 'urgente' THEN 0 WHEN 'alta' THEN 1 ELSE 2 END, w.created_at`)).rows })));
}));

api.get('/audit', allow('recepcao', 'faturamento', 'farmacia'), h(async (req, res) => {
  const q = z.object({ entidade_id: z.string().optional(), limite: z.coerce.number().int().max(500).default(100) }).parse(req.query);
  res.json(await tx(req, async (db) => ({ eventos: (await db.query(
    `SELECT id, created_at, entity AS entidade, entity_id AS entidade_id, action AS acao, old_status AS status_anterior,
            new_status AS status_novo, reason AS motivo, origin AS origem,
            -- segurança do paciente: notificação não punitiva, o autor só aparece para o admin
            CASE WHEN entity = 'safety_event' AND $3 <> 'admin' THEN NULL ELSE actor_name END AS ator, request_id, diff
       FROM audit_logs WHERE ($1::text IS NULL OR entity_id = $1) ORDER BY id DESC LIMIT $2`, [q.entidade_id ?? null, q.limite, req.ctx.role])).rows })));
}));

// Gestão (menu Liga System): indicadores, leitos, centro cirúrgico e relatórios
api.get('/indicators', allow(...STAFF), h(async (req, res) => {
  const q = periodoSchema.parse(req.query);
  res.json(await tx(req, (db) => indicadores(db, req.ctx, q)));
}));

api.get('/beds/map', allow(...STAFF), h(async (req, res) => {
  const q = diaSchema.parse(req.query);
  res.json(await tx(req, (db) => mapaLeitos(db, req.ctx, q)));
}));

api.patch('/bed-reservations/:id', allow('recepcao'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = reservaLeitoSchema.parse(req.body);
  res.json(await tx(req, (db) => mudarReservaLeito(db, req.ctx, id, b)));
}));

api.get('/surgeries/map', allow(...STAFF), h(async (req, res) => {
  const q = diaSchema.parse(req.query);
  res.json(await tx(req, (db) => mapaCirurgico(db, req.ctx, q)));
}));

api.patch('/surgeries/:id/rpa', allow('recepcao'), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => enviarRpa(db, req.ctx, id)));
}));

api.get('/reports/:tipo', allow(...STAFF), h(async (req, res) => {
  const q = relatorioSchema.parse(req.query);
  const out = await tx(req, (db) => relatorioCsv(db, req.ctx, String(req.params.tipo), q));
  res.set('content-type', 'text/csv; charset=utf-8')
     .set('content-disposition', `attachment; filename="${out.nome}"`)
     .set('cache-control', 'no-store')
     .set('x-total-linhas', String(out.linhas))
     .send(out.csv);
}));

// Radioterapia: plano de tratamento com as frações em dias úteis (só a equipe agenda; o bot não)
api.get('/radiotherapy/courses', allow(...STAFF), h(async (req, res) => {
  const q = listaCursosSchema.parse(req.query);
  res.json(await tx(req, (db) => listarCursos(db, req.ctx, q)));
}));

api.get('/radiotherapy/courses/:id', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => obterCurso(db, req.ctx, id)));
}));

api.post('/radiotherapy/courses', allow('recepcao'), idempotency(), h(async (req, res) => {
  const b = cursoSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => criarCurso(db, req.ctx, b)));
}));

api.post('/radiotherapy/courses/:id/replace-missing', allow('recepcao'), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => reporFracoes(db, req.ctx, id)));
}));

api.patch('/radiotherapy/courses/:id/suspend', allow('recepcao'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = suspenderSchema.parse(req.body);
  res.json(await tx(req, (db) => suspenderCurso(db, req.ctx, id, b)));
}));

// Feriados e bloqueios de agenda (valem para a busca de horários, o bot, o LigaZap, o encaixe e a radioterapia)
api.get('/blocks', allow(...STAFF), h(async (req, res) => {
  const q = listaBloqueiosSchema.parse(req.query);
  res.json(await tx(req, (db) => listarBloqueios(db, req.ctx, q)));
}));

api.post('/blocks', allow('recepcao'), h(async (req, res) => {
  const b = bloqueioSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => criarBloqueio(db, req.ctx, b)));
}));

api.post('/blocks/remove', allow('recepcao'), h(async (req, res) => {
  const b = removerSchema.parse(req.body);
  res.json(await tx(req, (db) => removerBloqueios(db, req.ctx, b)));
}));

api.get('/holidays', allow(...STAFF), h(async (req, res) => {
  const q = feriadosSchema.parse(req.query);
  res.json(await tx(req, (db) => listarFeriados(db, req.ctx, q)));
}));

api.post('/holidays/apply', allow('recepcao'), h(async (req, res) => {
  const b = aplicarFeriadosSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => aplicarFeriados(db, req.ctx, b)));
}));

// SUS APAC (oncologia): a recepção solicita; o faturamento registra a decisão do gestor, encerra e exporta a competência
api.get('/apac', allow(...STAFF), h(async (req, res) => {
  const q = listaApacSchema.parse(req.query);
  res.json(await tx(req, (db) => listarApacs(db, req.ctx, q)));
}));

api.get('/apac/export', allow('faturamento'), h(async (req, res) => {
  const q = exportarSchema.parse(req.query);
  const out = await tx(req, (db) => exportarCompetencia(db, req.ctx, q));
  res.set('content-type', 'text/csv; charset=utf-8').set('content-disposition', `attachment; filename="${out.nome}"`)
     .set('cache-control', 'no-store').set('x-total-linhas', String(out.linhas)).send(out.csv);
}));

// SUS BPA: produção ambulatorial do mês (faturamento); fechar a competência é do faturamento, reabrir só do admin
api.get('/bpa', allow('faturamento'), h(async (req, res) => {
  const q = competenciaSchema.parse(req.query);
  res.json(await tx(req, (db) => producaoBpa(db, req.ctx, q.competencia)));
}));
api.get('/bpa/export', allow('faturamento'), h(async (req, res) => {
  const q = exportarBpaSchema.parse(req.query);
  const out = await tx(req, (db) => exportarBpa(db, req.ctx, q));
  res.set('content-type', 'text/csv; charset=utf-8').set('content-disposition', `attachment; filename="${out.nome}"`)
     .set('cache-control', 'no-store').set('x-total-linhas', String(out.linhas)).send(out.csv);
}));
api.post('/bpa/close', allow('faturamento'), h(async (req, res) => {
  const b = competenciaSchema.parse(req.body);
  res.json(await tx(req, (db) => fecharBpa(db, req.ctx, b.competencia)));
}));
api.post('/bpa/reopen', allow('admin'), h(async (req, res) => {
  const b = competenciaSchema.merge(reabrirSchema).parse(req.body);
  res.json(await tx(req, (db) => reabrirBpa(db, req.ctx, b.competencia, b)));
}));
api.get('/bpa/setup', allow('faturamento'), h(async (req, res) => {
  res.json(await tx(req, (db) => cadastroSus(db)));
}));
api.patch('/bpa/setup/procedures/:id', allow('faturamento'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = procedimentoSusSchema.parse(req.body);
  res.json(await tx(req, (db) => atualizarProcedimentoSus(db, req.ctx, id, b)));
}));
api.patch('/bpa/setup/professionals/:id', allow('faturamento'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = profissionalSusSchema.parse(req.body);
  res.json(await tx(req, (db) => atualizarProfissionalSus(db, req.ctx, id, b)));
}));

api.patch('/bpa/setup/patients/:id', allow('faturamento'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = pacienteSusSchema.parse(req.body);
  res.json(await tx(req, (db) => atualizarPacienteSus(db, req.ctx, id, b)));
}));

api.get('/apac/:id', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => obterApac(db, req.ctx, id)));
}));

api.post('/apac', allow('recepcao', 'faturamento'), h(async (req, res) => {
  const b = solicitarSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => solicitarApac(db, req.ctx, b)));
}));

api.patch('/apac/:id/authorize', allow('faturamento'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = autorizarSchema.parse(req.body);
  res.json(await tx(req, (db) => autorizarApac(db, req.ctx, id, b)));
}));

api.patch('/apac/:id/deny', allow('faturamento'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = negarSchema.parse(req.body);
  res.json(await tx(req, (db) => negarApac(db, req.ctx, id, b)));
}));

api.patch('/apac/:id/close', allow('faturamento'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = encerrarSchema.parse(req.body);
  res.json(await tx(req, (db) => encerrarApac(db, req.ctx, id, b)));
}));

// Manutenção de equipamentos: OS com parada tira o equipamento da agenda (bloqueio); planos de preventiva são do admin
api.get('/maintenance', allow(...STAFF), h(async (req, res) => {
  const q = listaOsSchema.parse(req.query);
  res.json(await tx(req, (db) => painelManutencao(db, req.ctx, q)));
}));

api.get('/maintenance/orders/:id', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => obterOs(db, req.ctx, id)));
}));

api.post('/maintenance/orders', allow('recepcao'), h(async (req, res) => {
  const b = osSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => abrirOs(db, req.ctx, b)));
}));

const acaoOs = <S extends z.ZodTypeAny>(rota: string, schema: S, fn: (db: any, ctx: any, id: string, b: z.infer<S>) => Promise<unknown>) =>
  api.patch(`/maintenance/orders/:id/${rota}`, allow('recepcao'), h(async (req, res) => {
    const id = uuidParam(req);
    const b = schema.parse(req.body ?? {});
    res.json(await tx(req, (db) => fn(db, req.ctx, id, b)));
  }));
acaoOs('start', iniciarSchema, iniciarOs);
acaoOs('extend', prorrogarSchema, prorrogarOs);
acaoOs('finish', concluirSchema, concluirOs);
acaoOs('cancel', cancelarSchema, cancelarOs);

api.post('/maintenance/plans', allow('admin'), h(async (req, res) => {
  const b = planoSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => criarPlano(db, req.ctx, b)));
}));

api.patch('/maintenance/plans/:id', allow('admin'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = planoAtivoSchema.parse(req.body);
  res.json(await tx(req, (db) => ativarPlano(db, req.ctx, id, b)));
}));

// Gestão de laudos: fila dos exames realizados (id = agendamento do exame); liberar sem achado crítico avisa o paciente
api.get('/reports', allow(...STAFF), h(async (req, res) => {
  const q = listaLaudosSchema.parse(req.query);
  res.json(await tx(req, (db) => listarLaudos(db, req.ctx, q)));
}));

api.get('/reports/:id', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => obterLaudo(db, req.ctx, id)));
}));

const acaoLaudo = <S extends z.ZodTypeAny>(rota: string, schema: S, fn: (db: any, ctx: any, id: string, b: z.infer<S>) => Promise<unknown>) =>
  api.post(`/reports/:id/${rota}`, allow('recepcao'), h(async (req, res) => {
    const id = uuidParam(req);
    const b = schema.parse(req.body ?? {});
    res.json(await tx(req, (db) => fn(db, req.ctx, id, b)));
  }));
acaoLaudo('start', iniciarLaudoSchema, iniciarLaudo);
acaoLaudo('release', liberarLaudoSchema, liberarLaudo);
acaoLaudo('deliver', entregarLaudoSchema, entregarLaudo);

// Glosas e recursos (faturamento): glosa do demonstrativo → recurso no prazo → decisão da operadora, ou aceite
api.get('/denials', allow('faturamento'), h(async (req, res) => {
  const q = listaGlosasSchema.parse(req.query);
  res.json(await tx(req, (db) => listarGlosas(db, req.ctx, q)));
}));

api.get('/denials/:id', allow('faturamento'), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => obterGlosa(db, req.ctx, id)));
}));

api.post('/denials', allow('faturamento'), h(async (req, res) => {
  const b = glosaSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => registrarGlosa(db, req.ctx, b)));
}));

const acaoGlosa = <S extends z.ZodTypeAny>(rota: string, schema: S, fn: (db: any, ctx: any, id: string, b: z.infer<S>) => Promise<unknown>) =>
  api.post(`/denials/:id/${rota}`, allow('faturamento'), h(async (req, res) => {
    const id = uuidParam(req);
    const b = schema.parse(req.body ?? {});
    res.json(await tx(req, (db) => fn(db, req.ctx, id, b)));
  }));
acaoGlosa('appeal', recursoSchema, recorrerGlosa);
acaoGlosa('accept', aceiteSchema, aceitarGlosa);
acaoGlosa('decision', decisaoSchema, decidirRecurso);

// Compras (farmácia/almoxarifado): solicitação → aprovação do admin → envio → recebimento com entrada no estoque
api.get('/suppliers', allow('farmacia'), h(async (req, res) => { res.json(await tx(req, (db) => listarFornecedores(db))); }));
api.post('/suppliers', allow('farmacia'), h(async (req, res) => {
  const b = fornecedorSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => criarFornecedor(db, req.ctx, b)));
}));
api.patch('/suppliers/:id', allow('admin'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = fornecedorAtivoSchema.parse(req.body);
  res.json(await tx(req, (db) => ativarFornecedor(db, req.ctx, id, b)));
}));
api.get('/purchase-orders', allow('farmacia'), h(async (req, res) => {
  const q = listaPedidosSchema.parse(req.query);
  res.json(await tx(req, (db) => listarPedidos(db, req.ctx, q)));
}));
api.get('/purchase-orders/suggestion', allow('farmacia'), h(async (req, res) => { res.json(await tx(req, (db) => sugestaoCompra(db))); }));
api.get('/purchase-orders/:id', allow('farmacia'), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => obterPedido(db, req.ctx, id)));
}));
api.post('/purchase-orders', allow('farmacia'), h(async (req, res) => {
  const b = pedidoSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => criarPedido(db, req.ctx, b)));
}));
const acaoPedido = <S extends z.ZodTypeAny>(rota: string, papeis: Parameters<typeof allow>, schema: S,
                                            fn: (db: any, ctx: any, id: string, b: z.infer<S>) => Promise<unknown>) =>
  api.post(`/purchase-orders/:id/${rota}`, allow(...papeis), h(async (req, res) => {
    const id = uuidParam(req);
    const b = schema.parse(req.body ?? {});
    res.json(await tx(req, (db) => fn(db, req.ctx, id, b)));
  }));
acaoPedido('approve', ['admin'], aprovarSchema, aprovarPedido);
acaoPedido('send', ['farmacia'], enviarSchema, enviarPedido);
acaoPedido('receive', ['farmacia'], receberSchema, receberPedido);
acaoPedido('cancel', ['farmacia'], cancelarPedidoSchema, cancelarPedido);

// Contas a pagar (financeiro = papel faturamento): títulos do pedido de compra ou avulsos, pagamento; cancelar é do admin
api.get('/payables', allow('faturamento'), h(async (req, res) => {
  const q = listaTitulosSchema.parse(req.query);
  res.json(await tx(req, (db) => listarTitulos(db, req.ctx, q)));
}));
api.post('/payables', allow('faturamento'), h(async (req, res) => {
  const b = tituloSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => lancarTitulo(db, req.ctx, b)));
}));
api.post('/payables/from-order/:id', allow('faturamento'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = doPedidoSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => lancarDoPedido(db, req.ctx, id, b)));
}));
// LGPD (ADR-086): pedidos do titular (recepção registra, admin responde), consentimentos e relatório do titular
api.get('/privacy/requests', allow('recepcao', 'faturamento'), h(async (req, res) => {
  const q = lgpd.listaPedidosSchema.parse(req.query);
  res.json(await tx(req, (db) => lgpd.listarPedidos(db, req.ctx, q)));
}));
api.post('/privacy/requests', allow('recepcao', 'faturamento'), h(async (req, res) => {
  const b = lgpd.pedidoSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => lgpd.registrarPedido(db, req.ctx, b)));
}));
api.get('/privacy/requests/:id', allow('recepcao', 'faturamento'), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => lgpd.verPedido(db, req.ctx, id)));
}));
api.post('/privacy/requests/:id/answer', allow('admin'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = lgpd.respostaSchema.parse(req.body);
  res.json(await tx(req, (db) => lgpd.responderPedido(db, req.ctx, id, b)));
}));
api.get('/privacy/patients/:prontuario/consents', allow('recepcao', 'faturamento'), h(async (req, res) => {
  res.json(await tx(req, (db) => lgpd.consentimentos(db, String(req.params.prontuario))));
}));
api.post('/privacy/patients/:prontuario/consents', allow('recepcao', 'faturamento'), h(async (req, res) => {
  const b = lgpd.consentimentoSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => lgpd.registrarConsentimento(db, req.ctx, String(req.params.prontuario), b)));
}));
api.get('/privacy/patients/:prontuario/report', allow('admin'), h(async (req, res) => {
  const r = await tx(req, (db) => lgpd.relatorioTitular(db, req.ctx, String(req.params.prontuario)));
  if (req.query.download) res.set('content-disposition', `attachment; filename="dados-titular-${String(req.params.prontuario).replace(/[^\w-]/g, '')}.json"`);
  res.json(r);
}));
// cobrança de particulares (ADR-085): carteira, contatos e promessas, lembrete pelo LigaZap, régua e desconto
api.get('/collections', allow('faturamento'), h(async (req, res) => {
  const q = cob.carteiraSchema.parse(req.query);
  res.json(await tx(req, (db) => cob.carteira(db, req.ctx, q)));
}));
api.post('/collections/reminders', allow('faturamento'), h(async (req, res) => {
  const b = cob.reguaSchema.parse(req.body ?? {});
  res.json(await tx(req, (db) => cob.regua(db, req.ctx, b)));
}));
api.get('/collections/patients/:prontuario', allow('faturamento', 'recepcao'), h(async (req, res) => {
  res.json(await tx(req, (db) => cob.detalhe(db, req.ctx, String(req.params.prontuario))));
}));
api.post('/collections/patients/:prontuario/contacts', allow('faturamento', 'recepcao'), h(async (req, res) => {
  const b = cob.contatoSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => cob.registrarContato(db, req.ctx, String(req.params.prontuario), b)));
}));
api.post('/collections/patients/:prontuario/reminder', allow('faturamento', 'recepcao'), h(async (req, res) => {
  res.json(await tx(req, (db) => cob.enviarLembrete(db, req.ctx, String(req.params.prontuario))));
}));
api.post('/financial/:id/discount', allow('faturamento'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = cob.descontoSchema.parse(req.body);
  res.json(await tx(req, (db) => cob.darDesconto(db, req.ctx, id, b)));
}));
// DMED (ADR-084): responsável financeiro do paciente, prévia do ano e arquivo do PGD
api.get('/patients/by-record/:prontuario/payer', allow('recepcao', 'faturamento'), h(async (req, res) => {
  res.json(await tx(req, (db) => dmed.verResponsavel(db, String(req.params.prontuario))));
}));
api.put('/patients/by-record/:prontuario/payer', allow('recepcao', 'faturamento'), h(async (req, res) => {
  const b = dmed.responsavelSchema.parse(req.body);
  res.json(await tx(req, (db) => dmed.definirResponsavel(db, req.ctx, String(req.params.prontuario), b)));
}));
api.delete('/patients/by-record/:prontuario/payer', allow('recepcao', 'faturamento'), h(async (req, res) => {
  res.json(await tx(req, (db) => dmed.removerResponsavel(db, req.ctx, String(req.params.prontuario))));
}));
api.get('/dmed', allow('faturamento'), h(async (req, res) => {
  const { ano } = dmed.anoSchema.parse(req.query);
  res.json(await tx(req, (db) => dmed.previa(db, req.ctx, ano)));
}));
api.post('/dmed/file', allow('faturamento'), h(async (req, res) => {
  const b = dmed.arquivoSchema.parse(req.body);
  const out = await tx(req, (db) => dmed.arquivo(db, req.ctx, b));
  res.set('content-type', 'text/plain; charset=iso-8859-1').set('content-disposition', `attachment; filename="${out.nome}"`)
     .set('x-total-responsaveis', String(out.responsaveis)).set('x-sha256', out.sha256).send(out.conteudo);
}));
// NFS-e (ADR-087): DPS montada aqui, emitida no Emissor Nacional; número e chave voltam para cá
api.get('/nfse/config', allow('faturamento'), h(async (req, res) => { res.json(await tx(req, (db) => nfse.verConfig(db, req.ctx))); }));
api.put('/nfse/config', allow('admin'), h(async (req, res) => {
  const b = nfse.configSchema.parse(req.body);
  res.json(await tx(req, (db) => nfse.salvarConfig(db, req.ctx, b)));
}));
api.get('/nfse', allow('faturamento'), h(async (req, res) => {
  const q = nfse.listaSchema.parse(req.query);
  res.json(await tx(req, (db) => nfse.listar(db, req.ctx, q)));
}));
api.post('/nfse', allow('faturamento'), h(async (req, res) => {
  const b = nfse.gerarSchema.parse(req.body);
  const out = await tx(req, (db) => nfse.gerar(db, req.ctx, b));
  res.status(out.simulacao ? 200 : 201).json(out);
}));
api.get('/nfse/book', allow('faturamento'), h(async (req, res) => {
  const { mes } = nfse.mesSchema.parse(req.query);
  const out = await tx(req, (db) => nfse.livro(db, req.ctx, mes));
  res.set('content-type', 'text/csv; charset=utf-8').set('content-disposition', `attachment; filename="${out.nome}"`)
     .set('x-total-notas', String(out.notas)).send(out.conteudo);
}));
api.get('/nfse/:id', allow('faturamento'), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => nfse.ver(db, req.ctx, id)));
}));
api.post('/nfse/:id/issued', allow('faturamento'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = nfse.emitidaSchema.parse(req.body);
  res.json(await tx(req, (db) => nfse.registrarEmissao(db, req.ctx, id, b)));
}));
api.post('/nfse/:id/cancel', allow('faturamento'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = nfse.cancelarSchema.parse(req.body);
  res.json(await tx(req, (db) => nfse.cancelar(db, req.ctx, id, b)));
}));
// escala de plantão (ADR-088): o admin monta a escala; a equipe consulta; o faturamento fecha o mês
const VE_ESCALA = ['recepcao', 'farmacia', 'faturamento'] as const;
api.get('/duty/setup', allow(...VE_ESCALA), h(async (req, res) => { res.json(await tx(req, (db) => esc.cadastro(db))); }));
api.post('/duty/sectors', allow('admin'), h(async (req, res) => {
  const b = esc.setorSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => esc.criarSetor(db, req.ctx, b)));
}));
api.patch('/duty/sectors/:id', allow('admin'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = esc.editarSetorSchema.parse(req.body);
  res.json(await tx(req, (db) => esc.editarSetor(db, req.ctx, id, b)));
}));
api.post('/duty/shift-types', allow('admin'), h(async (req, res) => {
  const b = esc.turnoSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => esc.criarTurno(db, req.ctx, b)));
}));
api.patch('/duty/shift-types/:id', allow('admin'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = esc.editarTurnoSchema.parse(req.body);
  res.json(await tx(req, (db) => esc.editarTurno(db, req.ctx, id, b)));
}));
api.put('/duty/requirements', allow('admin'), h(async (req, res) => {
  const b = esc.coberturaSchema.parse(req.body);
  res.json(await tx(req, (db) => esc.definirCobertura(db, req.ctx, b)));
}));
api.get('/duty', allow(...VE_ESCALA), h(async (req, res) => {
  const q = esc.escalaQuerySchema.parse(req.query);
  res.json(await tx(req, (db) => esc.escala(db, req.ctx, q)));
}));
api.get('/duty/now', allow(...VE_ESCALA), h(async (req, res) => { res.json(await tx(req, (db) => esc.agora(db, req.ctx))); }));
api.post('/duty/shifts', allow('admin'), h(async (req, res) => {
  const b = esc.escalarSchema.parse(req.body);
  const out = await tx(req, (db) => esc.escalar(db, req.ctx, b));
  res.status(out.simulacao ? 200 : 201).json(out);
}));
api.post('/duty/shifts/confirm', allow('admin'), h(async (req, res) => {
  const b = esc.confirmarSchema.parse(req.body);
  res.json(await tx(req, (db) => esc.confirmar(db, req.ctx, b)));
}));
api.post('/duty/shifts/:id/cancel', allow('admin'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = esc.motivoSchema.parse(req.body);
  res.json(await tx(req, (db) => esc.cancelar(db, req.ctx, id, b)));
}));
api.post('/duty/shifts/:id/swap', allow('admin'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = esc.trocaSchema.parse(req.body);
  res.json(await tx(req, (db) => esc.trocar(db, req.ctx, id, b)));
}));
api.post('/duty/shifts/:id/exchange', allow('admin'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = esc.permutaSchema.parse(req.body);
  res.json(await tx(req, (db) => esc.permutar(db, req.ctx, id, b)));
}));
api.get('/duty/closings', allow('faturamento'), h(async (req, res) => {
  const q = esc.fechamentosQuerySchema.parse(req.query);
  res.json(await tx(req, (db) => esc.listarFechamentos(db, q)));
}));
api.post('/duty/closings', allow('faturamento'), h(async (req, res) => {
  const b = esc.fechamentoSchema.parse(req.body);
  const out = await tx(req, (db) => esc.fechar(db, req.ctx, b));
  res.status(out.simulacao ? 200 : 201).json(out);
}));
api.post('/duty/closings/:id/cancel', allow('admin'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = esc.motivoSchema.parse(req.body);
  res.json(await tx(req, (db) => esc.cancelarFechamento(db, req.ctx, id, b)));
}));
// teleconsulta (ADR-089): a recepção transforma a consulta e envia o link; o médico entra e encerra
const baseLink = (req: Request) => process.env.PUBLIC_BASE_URL ?? `${req.protocol}://${req.get('host')}`;
api.get('/telehealth/config', allow(...STAFF), h(async (req, res) => { res.json(await tx(req, (db) => tele.verConfig(db, req.ctx))); }));
api.put('/telehealth/config', allow('admin'), h(async (req, res) => {
  const b = tele.configSchema.parse(req.body);
  res.json(await tx(req, (db) => tele.salvarConfig(db, req.ctx, b)));
}));
api.get('/telehealth', allow(...STAFF), h(async (req, res) => {
  const q = tele.listaSchema.parse(req.query);
  res.json(await tx(req, (db) => tele.listar(db, req.ctx, q)));
}));
api.post('/telehealth', allow('recepcao'), h(async (req, res) => {
  const b = tele.criarSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => tele.criar(db, req.ctx, b, baseLink(req))));
}));
api.get('/telehealth/:id', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => tele.ver(db, id)));
}));
api.post('/telehealth/:id/link', allow('recepcao'), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => tele.reenviar(db, req.ctx, id, baseLink(req))));
}));
api.post('/telehealth/:id/start', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => tele.iniciar(db, req.ctx, id)));
}));
api.post('/telehealth/:id/end', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req);
  const b = tele.encerrarSchema.parse(req.body);
  res.json(await tx(req, (db) => tele.encerrar(db, req.ctx, id, b)));
}));
api.post('/telehealth/:id/cancel', allow('recepcao'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = tele.cancelarSchema.parse(req.body);
  res.json(await tx(req, (db) => tele.cancelar(db, req.ctx, id, b)));
}));

// Portal do paciente (ADR-090): link pessoal sem senha; a recepção gera pelo prontuário e o agente pelo telefone da conversa
api.post('/portal/links', allow(...BOT_AND_STAFF), h(async (req, res) => {
  const b = portalSvc.linkSchema.parse(req.body ?? {});
  res.status(201).json(await tx(req, (db) => portalSvc.gerarLink(db, req.ctx, b, baseLink(req))));
}));
api.get('/portal/links', allow(...STAFF), h(async (req, res) => {
  const q = portalSvc.listaLinksSchema.parse(req.query);
  res.json(await tx(req, (db) => portalSvc.listarLinks(db, q)));
}));
api.post('/portal/links/:id/revoke', allow('recepcao'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = portalSvc.revogarSchema.parse(req.body);
  res.json(await tx(req, (db) => portalSvc.revogarLink(db, req.ctx, id, b)));
}));

// Assinatura eletrônica de documentos pelo paciente (ADR-091)
api.get('/signature/templates', allow(...STAFF), h(async (req, res) => {
  const q = assSvc.listaModelosSchema.parse(req.query);
  res.json(await tx(req, (db) => assSvc.listarModelos(db, q)));
}));
api.post('/signature/templates', allow('admin'), h(async (req, res) => {
  const b = assSvc.modeloSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => assSvc.criarModelo(db, req.ctx, b)));
}));
api.patch('/signature/templates/:id', allow('admin'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = assSvc.editarModeloSchema.parse(req.body);
  res.json(await tx(req, (db) => assSvc.editarModelo(db, req.ctx, id, b)));
}));
api.get('/signatures', allow(...STAFF), h(async (req, res) => {
  const q = assSvc.listaSchema.parse(req.query);
  res.json(await tx(req, (db) => assSvc.listar(db, q)));
}));
api.post('/signatures', allow('recepcao'), h(async (req, res) => {
  const b = assSvc.solicitarSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => assSvc.solicitar(db, req.ctx, b, baseLink(req))));
}));
api.get('/signatures/:id', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => assSvc.ver(db, id)));
}));
api.get('/signatures/:id/receipt', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req);
  const c = await tx(req, (db) => assSvc.comprovante(db, req.ctx, id));
  res.type('html').setHeader('Content-Disposition', `attachment; filename="${c.nome}"`);
  res.send(c.html);
}));
api.post('/signatures/:id/link', allow('recepcao'), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => assSvc.reenviar(db, req.ctx, id, baseLink(req))));
}));
api.post('/signatures/:id/cancel', allow('recepcao'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = assSvc.cancelarSchema.parse(req.body);
  res.json(await tx(req, (db) => assSvc.cancelar(db, req.ctx, id, b)));
}));
// recebíveis de cartão: maquininhas (admin cadastra) e agenda de recebíveis (ADR-082)
api.get('/card/acquirers', allow('faturamento', 'recepcao'), h(async (req, res) => { res.json(await tx(req, (db) => car.listarMaquininhas(db))); }));
api.post('/card/acquirers', allow('admin'), h(async (req, res) => {
  const b = car.maquininhaSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => car.criarMaquininha(db, req.ctx, b)));
}));
api.patch('/card/acquirers/:id', allow('admin'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = car.editarMaquininhaSchema.parse(req.body);
  res.json(await tx(req, (db) => car.editarMaquininha(db, req.ctx, id, b)));
}));
api.get('/card/receivables', allow('faturamento'), h(async (req, res) => {
  const q = car.listaRecebiveisSchema.parse(req.query);
  res.json(await tx(req, (db) => car.listarRecebiveis(db, req.ctx, q)));
}));
// antecipação de recebíveis (ADR-083): simular/criar, listar, cancelar a que ainda não foi creditada
api.get('/card/advances', allow('faturamento'), h(async (req, res) => {
  const q = car.listaAntecipacoesSchema.parse(req.query);
  res.json(await tx(req, (db) => car.listarAntecipacoes(db, req.ctx, q)));
}));
api.post('/card/advances', allow('faturamento'), h(async (req, res) => {
  const b = car.antecipacaoSchema.parse(req.body);
  const r = await tx(req, (db) => car.antecipar(db, req.ctx, b));
  res.status(r.simulacao ? 200 : 201).json(r);
}));
api.post('/card/advances/:id/cancel', allow('faturamento'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = car.cancelarAntecipacaoSchema.parse(req.body);
  res.json(await tx(req, (db) => car.cancelarAntecipacao(db, req.ctx, id, b)));
}));
// conferência das vendas da adquirente (ADR-092): importa o relatório da maquininha e confere com as vendas do sistema
api.post('/card/sales/imports', allow('faturamento'), h(async (req, res) => {
  const b = vad.importarSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => vad.importar(db, req.ctx, b)));
}));
api.get('/card/sales/imports', allow('faturamento'), h(async (req, res) => {
  const q = vad.listaImportsSchema.parse(req.query);
  res.json(await tx(req, (db) => vad.listarImportacoes(db, q)));
}));
api.post('/card/sales/imports/:id/undo', allow('faturamento'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = vad.desfazerSchema.parse(req.body);
  res.json(await tx(req, (db) => vad.desfazerImportacao(db, req.ctx, id, b)));
}));
api.get('/card/sales/reconciliation', allow('faturamento'), h(async (req, res) => {
  const q = vad.periodoSchema.parse(req.query);
  res.json(await tx(req, (db) => vad.relatorio(db, req.ctx, q)));
}));
api.post('/card/sales/reconciliation', allow('faturamento'), h(async (req, res) => {
  const b = vad.periodoSchema.parse(req.body);
  res.json(await tx(req, (db) => vad.reconferir(db, req.ctx, b)));
}));
api.post('/card/sales/lines/:id/resolve', allow('faturamento'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = vad.resolverSchema.parse(req.body);
  res.json(await tx(req, (db) => vad.resolver(db, req.ctx, id, b)));
}));
// retenções na fonte das notas de serviço e guias de recolhimento (ADR-081); antes de /payables/:id
api.get('/payables/withholdings', allow('faturamento'), h(async (req, res) => {
  const q = ret.listaRetencoesSchema.parse(req.query);
  res.json(await tx(req, (db) => ret.listarRetencoes(db, req.ctx, q)));
}));
api.get('/payables/withholdings.csv', allow('faturamento'), h(async (req, res) => {
  const q = ret.listaRetencoesSchema.parse(req.query);
  enviarCsv(res, await tx(req, (db) => exp.retencoesPagarCsv(db, req.ctx, q.competencia)));
}));
api.post('/payables/withholdings/guides', allow('faturamento'), h(async (req, res) => {
  const b = ret.gerarGuiasSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => ret.gerarGuias(db, req.ctx, b)));
}));
api.post('/payables/:id/pay', allow('faturamento'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = pagarSchema.parse(req.body);
  res.json(await tx(req, (db) => pagarTitulo(db, req.ctx, id, b)));
}));
api.post('/payables/:id/cancel', allow('admin'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = cancelarTituloSchema.parse(req.body);
  res.json(await tx(req, (db) => cancelarTitulo(db, req.ctx, id, b)));
}));

// Retorno de convênio: a receber por convênio e idade, demonstrativos de pagamento (faturamento); estorno é do admin
api.get('/receivables', allow('faturamento'), h(async (req, res) => {
  const q = recebiveisSchema.parse(req.query);
  res.json(await tx(req, (db) => listarRecebiveis(db, req.ctx, q)));
}));
api.get('/insurer-payments', allow('faturamento'), h(async (req, res) => {
  const q = listaRetornosSchema.parse(req.query);
  res.json(await tx(req, (db) => listarRetornos(db, req.ctx, q)));
}));
api.get('/insurer-payments/:id', allow('faturamento'), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => obterRetorno(db, req.ctx, id)));
}));
api.post('/insurer-payments', allow('faturamento'), h(async (req, res) => {
  const b = retornoSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => registrarRetorno(db, req.ctx, b)));
}));
api.post('/insurer-payments/:id/reverse', allow('admin'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = estornoSchema.parse(req.body);
  res.json(await tx(req, (db) => estornarRetorno(db, req.ctx, id, b)));
}));

// Cadastro de convênios (faturamento/admin): convênios e SUS, planos e tabela de cobertura por procedimento
// ------------------------------------------------------------------ TISS: guia SP/SADT e resposta da operadora (ADR-063)
api.get('/tiss/config', allow('faturamento', 'recepcao'), h(async (req, res) => { res.json(await tx(req, (db) => tiss.lerConfig(db))); }));
api.put('/tiss/config', allow('admin'), h(async (req, res) => {
  const b = tiss.configSchema.parse(req.body);
  res.json(await tx(req, (db) => tiss.salvarConfig(db, req.ctx, b)));
}));
api.get('/tiss/pendentes', allow('faturamento', 'recepcao'), h(async (req, res) => {
  const q = z.object({ convenio_id: z.string().uuid().optional() }).parse(req.query);
  res.json(await tx(req, (db) => tiss.pendentes(db, q.convenio_id)));
}));
api.post('/tiss/guias', allow('faturamento', 'recepcao'), h(async (req, res) => {
  const b = tiss.gerarSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => tiss.gerarGuia(db, req.ctx, b)));
}));
api.get('/tiss/guias', allow('faturamento', 'recepcao'), h(async (req, res) => {
  const q = tiss.listaSchema.parse(req.query);
  res.json(await tx(req, (db) => tiss.listarGuias(db, q)));
}));
api.get('/tiss/guias/:id', allow('faturamento', 'recepcao'), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => tiss.obterGuia(db, id)));
}));
api.get('/tiss/guias/:id/xml', allow('faturamento', 'recepcao'), h(async (req, res) => {
  const id = uuidParam(req);
  const f = await tx(req, (db) => tiss.xmlDaGuia(db, id));
  res.attachment(f.nome).set('Content-Type', 'application/xml; charset=ISO-8859-1').send(f.corpo);   // attachment() troca o tipo: vem antes
}));
api.post('/tiss/respostas', allow('faturamento', 'recepcao'), h(async (req, res) => {
  const b = tiss.respostaSchema.parse(req.body);
  res.json(await tx(req, (db) => tiss.importarResposta(db, req.ctx, b)));
}));

// lote de faturamento TISS (ADR-064): só faturamento (e admin)
api.get('/tiss/faturamento', allow('faturamento'), h(async (req, res) => {
  const q = tissLotes.prontasSchema.parse(req.query);
  res.json(await tx(req, (db) => tissLotes.contasProntas(db, q)));
}));
api.post('/tiss/lotes', allow('faturamento'), h(async (req, res) => {
  const b = tissLotes.loteSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => tissLotes.gerarLote(db, req.ctx, b)));
}));
api.get('/tiss/lotes', allow('faturamento'), h(async (req, res) => {
  const q = tissLotes.lotesSchema.parse(req.query);
  res.json(await tx(req, (db) => tissLotes.listarLotes(db, q)));
}));
api.get('/tiss/lotes/:id', allow('faturamento'), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => tissLotes.obterLote(db, id)));
}));
api.get('/tiss/lotes/:id/xml', allow('faturamento'), h(async (req, res) => {
  const id = uuidParam(req);
  const f = await tx(req, (db) => tissLotes.xmlDoLote(db, id));
  res.attachment(f.nome).set('Content-Type', 'application/xml; charset=ISO-8859-1').send(f.corpo);
}));
api.post('/tiss/lotes/:id/protocolo', allow('faturamento'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = tissLotes.protocoloSchema.parse(req.body);
  res.json(await tx(req, (db) => tissLotes.registrarProtocolo(db, req.ctx, id, b)));
}));
api.post('/tiss/lotes/:id/recusa', allow('faturamento'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = tissLotes.recusaSchema.parse(req.body);
  res.json(await tx(req, (db) => tissLotes.registrarRecusa(db, req.ctx, id, b)));
}));
api.post('/tiss/lotes/:id/cancelar', allow('faturamento'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = tissLotes.cancelarSchema.parse(req.body);
  res.json(await tx(req, (db) => tissLotes.cancelarLote(db, req.ctx, id, b)));
}));
// painel do faturamento de convênios (ADR-067)
api.get('/faturamento/painel', allow('faturamento'), h(async (req, res) => {
  const q = painelFaturamentoSchema.parse(req.query);
  res.json(await tx(req, (db) => painelFaturamento(db, req.ctx, q)));
}));
// exportação em planilha (CSV) das telas financeiras (ADR-071)
const enviarCsv = (res: any, a: { nome: string; csv: string; linhas: number }) =>
  res.set('content-type', 'text/csv; charset=utf-8').set('content-disposition', `attachment; filename="${a.nome}"`)
     .set('cache-control', 'no-store').set('x-total-linhas', String(a.linhas)).send(a.csv);
api.get('/faturamento/painel.csv', allow('faturamento'), h(async (req, res) => {
  const q = exp.painelCsvSchema.parse(req.query);
  enviarCsv(res, await tx(req, (db) => exp.painelCsv(db, req.ctx, q)));
}));
api.get('/faturamento/glosas/analise.csv', allow('faturamento'), h(async (req, res) => {
  const q = exp.analiseCsvSchema.parse(req.query);
  enviarCsv(res, await tx(req, (db) => exp.analiseCsv(db, req.ctx, q)));
}));
api.get('/bank/accounts/:id/statement.csv', allow('faturamento'), h(async (req, res) => {
  const id = uuidParam(req);
  const q = exp.extratoCsvSchema.parse(req.query);
  enviarCsv(res, await tx(req, (db) => exp.extratoCsv(db, req.ctx, id, q)));
}));
api.get('/accounting/reports/withholdings.csv', allow('faturamento'), h(async (req, res) => {
  const q = exp.retencoesCsvSchema.parse(req.query);
  enviarCsv(res, await tx(req, (db) => exp.retencoesCsv(db, req.ctx, q)));
}));
api.get('/accounting/entries.csv', allow('faturamento'), h(async (req, res) => {
  const q = exp.diarioCsvSchema.parse(req.query);
  enviarCsv(res, await tx(req, (db) => exp.diarioCsv(db, req.ctx, q)));
}));
api.get('/accounting/reports/trial-balance.csv', allow('faturamento'), h(async (req, res) => {
  const q = exp.balanceteCsvSchema.parse(req.query);
  enviarCsv(res, await tx(req, (db) => exp.balanceteCsv(db, req.ctx, q)));
}));
api.get('/accounting/reports/ledger.csv', allow('faturamento'), h(async (req, res) => {
  const q = exp.razaoCsvSchema.parse(req.query);
  enviarCsv(res, await tx(req, (db) => exp.razaoCsv(db, req.ctx, q)));
}));
api.get('/accounting/reports/income.csv', allow('faturamento'), h(async (req, res) => {
  const q = exp.dreCsvSchema.parse(req.query);
  enviarCsv(res, await tx(req, (db) => exp.dreCsv(db, req.ctx, q)));
}));
api.get('/accounting/reports/balance-sheet.csv', allow('faturamento'), h(async (req, res) => {
  const q = exp.balancoCsvSchema.parse(req.query);
  enviarCsv(res, await tx(req, (db) => exp.balancoCsv(db, req.ctx, q)));
}));
// pacote do contador: diário, balancete, DRE, balanço, retenções e banco × contabilidade num ZIP (ADR-079)
api.get('/accounting/package.zip', allow('faturamento'), h(async (req, res) => {
  const q = exp.pacoteSchema.parse(req.query);
  const p = await tx(req, (db) => exp.pacoteContador(db, req.ctx, q));
  res.set('content-type', 'application/zip').set('content-disposition', `attachment; filename="${p.nome}"`).set('cache-control', 'no-store')
     .set('x-total-arquivos', String(p.arquivos)).set('x-avisos', String(p.avisos.length)).send(p.corpo);
}));
// honorários médicos: regras, prévia, apuração com título em contas a pagar e extrato do profissional (ADR-080)
api.get('/honorarios/regras', allow('faturamento'), h(async (req, res) => {
  const q = hon.listaRegrasSchema.parse(req.query);
  res.json(await tx(req, (db) => hon.listarRegras(db, q)));
}));
api.post('/honorarios/regras', allow('faturamento'), h(async (req, res) => {
  const b = hon.regraSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => hon.criarRegra(db, req.ctx, b)));
}));
api.post('/honorarios/regras/:id/encerrar', allow('faturamento'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = hon.encerrarRegraSchema.parse(req.body);
  res.json(await tx(req, (db) => hon.encerrarRegra(db, req.ctx, id, b)));
}));
api.get('/honorarios/previa', allow('faturamento'), h(async (req, res) => {
  const q = hon.previaSchema.parse(req.query);
  res.json(await tx(req, (db) => hon.previa(db, req.ctx, q)));
}));
api.get('/honorarios/apuracoes', allow('faturamento'), h(async (req, res) => {
  const q = hon.listaApuracoesSchema.parse(req.query);
  res.json(await tx(req, (db) => hon.listarApuracoes(db, q)));
}));
api.post('/honorarios/apuracoes', allow('faturamento'), h(async (req, res) => {
  const b = hon.apurarSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => hon.apurar(db, req.ctx, b)));
}));
api.get('/honorarios/apuracoes/:id', allow('faturamento'), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => hon.obterApuracao(db, req.ctx, id)));
}));
api.get('/honorarios/apuracoes/:id/extrato.csv', allow('faturamento'), h(async (req, res) => {
  const id = uuidParam(req);
  enviarCsv(res, await tx(req, (db) => exp.honorariosCsv(db, req.ctx, id)));
}));
api.post('/honorarios/apuracoes/:id/cancel', allow('admin'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = hon.cancelarApuracaoSchema.parse(req.body);
  res.json(await tx(req, (db) => hon.cancelarApuracao(db, req.ctx, id, b)));
}));
// orçamento particular (ADR-094): recepção ou faturamento propõe; o paciente aceita pelo link; aceito, vira agendamento
api.get('/quotes', allow('recepcao', 'faturamento'), h(async (req, res) => {
  const q = orp.listaSchema.parse(req.query);
  res.json(await tx(req, (db) => orp.listar(db, req.ctx, q)));
}));
api.post('/quotes', allow('recepcao', 'faturamento'), h(async (req, res) => {
  const b = orp.criarSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => orp.criar(db, req.ctx, b, baseLink(req))));
}));
api.get('/quotes/:id', allow('recepcao', 'faturamento'), h(async (req, res) => {
  const id = uuidParam(req);
  res.setHeader('Cache-Control', 'no-store');
  res.json(await tx(req, (db) => orp.ver(db, req.ctx, id)));
}));
api.post('/quotes/:id/link', allow('recepcao', 'faturamento'), h(async (req, res) => {
  const id = uuidParam(req);
  res.setHeader('Cache-Control', 'no-store');
  res.json(await tx(req, (db) => orp.novoLink(db, req.ctx, id, baseLink(req))));
}));
api.post('/quotes/:id/cancel', allow('recepcao', 'faturamento'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = orp.motivoSchema.parse(req.body);
  res.json(await tx(req, (db) => orp.cancelar(db, req.ctx, id, b)));
}));
api.post('/quotes/items/:id/link', allow('recepcao', 'faturamento'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = orp.vincularSchema.parse(req.body);
  res.json(await tx(req, (db) => orp.vincular(db, req.ctx, id, b)));
}));
api.post('/quotes/links/:id/unlink', allow('recepcao', 'faturamento'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = orp.motivoSchema.parse(req.body);
  res.json(await tx(req, (db) => orp.desvincular(db, req.ctx, id, b)));
}));

// ---- atestado médico e declaração de comparecimento (ADR-096)
api.get('/medical-documents', allow(...STAFF), h(async (req, res) => {
  const q = atd.listaSchema.parse(req.query);
  res.json(await tx(req, (db) => atd.listar(db, q)));
}));
api.post('/medical-documents', allow('recepcao'), h(async (req, res) => {
  const b = atd.emitirSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => atd.emitir(db, req.ctx, b)));
}));
api.get('/medical-documents/:id', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => atd.ver(db, req.ctx, id)));
}));
api.get('/medical-documents/:id/print', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req);
  const d = await tx(req, (db) => atd.ver(db, req.ctx, id));
  const url = `${baseLink(req)}/verificar/${d.verificacao}`;
  res.type('html').setHeader('Content-Disposition', `attachment; filename="${d.codigo}.html"`);
  res.send(atd.paginaImpressa(d, req.ctx.tenantName, req.ctx.timezone, url));
}));
api.post('/medical-documents/:id/cancel', allow('recepcao'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = atd.cancelarSchema.parse(req.body);
  res.json(await tx(req, (db) => atd.cancelar(db, req.ctx, id, b)));
}));

// ---- receituário ambulatorial (ADR-097)
api.get('/prescriptions/config', allow(...STAFF), h(async (req, res) => { res.json({ emitente: await tx(req, (db) => rec.verConfig(db)) }); }));
api.put('/prescriptions/config', allow('admin'), h(async (req, res) => {
  const b = rec.configSchema.parse(req.body);
  res.json({ emitente: await tx(req, (db) => rec.salvarConfig(db, req.ctx, b)) });
}));
api.get('/prescriptions', allow(...STAFF), h(async (req, res) => {
  const q = rec.listaSchema.parse(req.query);
  res.json(await tx(req, (db) => rec.listar(db, q)));
}));
api.post('/prescriptions', allow('recepcao'), h(async (req, res) => {
  const b = rec.emitirSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => rec.emitir(db, req.ctx, b)));
}));
api.get('/prescriptions/:id', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => rec.ver(db, id)));
}));
api.get('/prescriptions/:id/print', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req);
  const r = await tx(req, (db) => rec.ver(db, id));
  res.type('html').setHeader('Content-Disposition', `attachment; filename="${r.codigo}.html"`);
  res.send(rec.paginaImpressa(r, req.ctx.tenantName, req.ctx.timezone, `${baseLink(req)}/verificar/${r.verificacao}`));
}));
api.post('/prescriptions/:id/cancel', allow('recepcao'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = rec.cancelarSchema.parse(req.body);
  res.json(await tx(req, (db) => rec.cancelar(db, req.ctx, id, b)));
}));
// ---------------------------------------------------------------- encaminhamento (ADR-101)
api.get('/referrals', allow(...STAFF), h(async (req, res) => {
  const q = encm.listaSchema.parse(req.query);
  res.json(await tx(req, (db) => encm.listar(db, req.ctx, q)));
}));
api.post('/referrals', allow('recepcao'), h(async (req, res) => {
  const b = encm.emitirSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => encm.emitir(db, req.ctx, b)));
}));
api.get('/referrals/:id', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => encm.ver(db, req.ctx, id)));
}));
api.get('/referrals/:id/print', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req);
  const r = await tx(req, (db) => encm.ver(db, req.ctx, id));
  res.type('html').setHeader('Content-Disposition', `attachment; filename="${r.codigo}.html"`);
  res.send(encm.paginaImpressa(r, req.ctx.tenantName, req.ctx.timezone, `${baseLink(req)}/verificar/${r.verificacao}`));
}));
api.post('/referrals/:id/counter-referral', allow('recepcao'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = encm.contrarreferenciaSchema.parse(req.body);
  res.json(await tx(req, (db) => encm.contrarreferir(db, req.ctx, id, b)));
}));
api.post('/referrals/:id/cancel', allow('recepcao'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = encm.cancelarSchema.parse(req.body);
  res.json(await tx(req, (db) => encm.cancelar(db, req.ctx, id, b)));
}));
// ---------------------------------------------------------------- pedido de exames (ADR-102)
api.get('/exam-requests', allow(...STAFF), h(async (req, res) => {
  const q = pex.listaSchema.parse(req.query);
  res.json(await tx(req, (db) => pex.listar(db, req.ctx, q)));
}));
api.post('/exam-requests', allow('recepcao'), h(async (req, res) => {
  const b = pex.emitirSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => pex.emitir(db, req.ctx, b)));
}));
api.get('/exam-requests/:id', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => pex.ver(db, req.ctx, id)));
}));
api.get('/exam-requests/:id/print', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req);
  const r = await tx(req, (db) => pex.ver(db, req.ctx, id));
  res.type('html').setHeader('Content-Disposition', `attachment; filename="${r.codigo}.html"`);
  res.send(pex.paginaImpressa(r, req.ctx.tenantName, req.ctx.timezone, `${baseLink(req)}/verificar/${r.verificacao}`));
}));
api.post('/exam-requests/:id/cancel', allow('recepcao'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = pex.cancelarSchema.parse(req.body);
  res.json(await tx(req, (db) => pex.cancelar(db, req.ctx, id, b)));
}));
// ---------------------------------------------------------------- relatório médico (ADR-103)
api.get('/medical-reports', allow(...STAFF), h(async (req, res) => {
  const q = rlm.listaSchema.parse(req.query);
  res.json(await tx(req, (db) => rlm.listar(db, req.ctx, q)));
}));
api.post('/medical-reports', allow('recepcao'), h(async (req, res) => {
  const b = rlm.emitirSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => rlm.emitir(db, req.ctx, b)));
}));
api.get('/medical-reports/:id', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => rlm.ver(db, req.ctx, id)));
}));
api.get('/medical-reports/:id/print', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req);
  const r = await tx(req, (db) => rlm.ver(db, req.ctx, id));
  res.type('html').setHeader('Content-Disposition', `attachment; filename="${r.codigo}.html"`);
  res.send(rlm.paginaImpressa(r, req.ctx.tenantName, req.ctx.timezone, `${baseLink(req)}/verificar/${r.verificacao}`));
}));
api.post('/medical-reports/:id/cancel', allow('recepcao'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = rlm.cancelarSchema.parse(req.body);
  res.json(await tx(req, (db) => rlm.cancelar(db, req.ctx, id, b)));
}));
// ---------------------------------------------------------------- questionário pré-consulta (ADR-100)
api.get('/pre-visits', allow(...STAFF), h(async (req, res) => {
  const q = pre.listaSchema.parse(req.query);
  res.json(await tx(req, (db) => pre.listar(db, req.ctx, q)));
}));
api.get('/pre-visits/:id', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => pre.ver(db, id)));
}));
api.put('/pre-visits/:id', allow('recepcao'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = pre.respostasSchema.parse(req.body);
  res.json(await tx(req, (db) => pre.responderPelaRecepcao(db, req.ctx, id, b)));
}));
api.post('/pre-visits/:id/review', allow('recepcao', 'farmacia'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = pre.revisarSchema.parse(req.body);
  res.json(await tx(req, (db) => pre.revisar(db, req.ctx, id, b)));
}));

// ---------------------------------------------------------------- painel de chamada (ADR-099)
const FRENTE = ['recepcao', 'farmacia'] as const;
api.get('/queue', allow(...STAFF), h(async (req, res) => {
  const q = ch.filaSchema.parse(req.query);
  res.json(await tx(req, (db) => ch.fila(db, req.ctx, q)));
}));
api.post('/queue/tickets', allow('recepcao'), h(async (req, res) => {
  const b = ch.chegadaSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => ch.chegada(db, req.ctx, b)));
}));
api.post('/queue/next', allow(...FRENTE), h(async (req, res) => {
  const b = ch.proximoSchema.parse(req.body);
  res.json(await tx(req, (db) => ch.proximo(db, req.ctx, b)));
}));
api.post('/queue/tickets/:id/call', allow(...FRENTE), h(async (req, res) => {
  const id = uuidParam(req);
  const b = ch.chamarSchema.parse(req.body ?? {});
  res.json(await tx(req, (db) => ch.chamar(db, req.ctx, id, b)));
}));
api.post('/queue/tickets/:id/start', allow(...FRENTE), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => ch.iniciar(db, req.ctx, id)));
}));
api.post('/queue/tickets/:id/absent', allow(...FRENTE), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => ch.ausente(db, req.ctx, id)));
}));
api.post('/queue/tickets/:id/requeue', allow(...FRENTE), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => ch.voltar(db, req.ctx, id)));
}));
api.post('/queue/tickets/:id/cancel', allow('recepcao'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = ch.cancelarSchema.parse(req.body);
  res.json(await tx(req, (db) => ch.cancelar(db, req.ctx, id, b)));
}));
api.get('/queue/panels', allow('admin'), h(async (req, res) => { res.json(await tx(req, (db) => ch.paineis(db))); }));
api.post('/queue/panels', allow('admin'), h(async (req, res) => {
  const b = ch.painelSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => ch.criarPainel(db, req.ctx, b, baseLink(req))));
}));
api.post('/queue/panels/:id/self-checkin', allow('admin'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = ch.painelChegadaSchema.parse(req.body);
  res.json(await tx(req, (db) => ch.alterarChegada(db, req.ctx, id, b)));
}));
api.post('/queue/tickets/:id/priority', allow('recepcao'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = ch.prioridadeSchema.parse(req.body);
  res.json(await tx(req, (db) => ch.definirPrioridade(db, req.ctx, id, b)));
}));
api.post('/queue/panels/:id/revoke', allow('admin'), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => ch.revogarPainel(db, req.ctx, id)));
}));

// ---------------------------------------------------------------- diário de sintomas (ADR-105)
api.get('/symptom-reports', allow(...STAFF), h(async (req, res) => {
  const q = ds.listaSchema.parse(req.query);
  res.json(await tx(req, (db) => ds.listar(db, q)));
}));
api.post('/symptom-reports', allow(...FRENTE), h(async (req, res) => {
  const b = ds.relatoEquipeSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => ds.relatarPelaEquipe(db, req.ctx, b)));
}));
api.get('/symptom-reports/:id', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => ds.ver(db, id)));
}));
api.post('/symptom-reports/:id/contact', allow(...FRENTE), h(async (req, res) => {
  const id = uuidParam(req);
  const b = ds.contatoSchema.parse(req.body);
  res.json(await tx(req, (db) => ds.registrarContato(db, req.ctx, id, b)));
}));

// ---------------------------------------------------------------- busca ativa de faltosos (ADR-106)
api.get('/no-shows', allow(...STAFF), h(async (req, res) => {
  const q = ba.listaSchema.parse(req.query);
  res.json(await tx(req, (db) => ba.listar(db, q)));
}));
api.get('/no-shows/:id', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => ba.ver(db, id)));
}));
api.post('/no-shows/:id/attempts', allow(...FRENTE), h(async (req, res) => {
  const id = uuidParam(req);
  const b = ba.tentativaSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => ba.registrarTentativa(db, req.ctx, id, b)));
}));
api.post('/no-shows/:id/outcome', allow(...FRENTE), h(async (req, res) => {
  const id = uuidParam(req);
  const b = ba.desfechoSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => ba.registrarDesfecho(db, req.ctx, id, b)));
}));

// ---------------------------------------------------------------- retorno programado (ADR-098)
api.get('/follow-ups', allow(...STAFF), h(async (req, res) => {
  const q = rtn.listaSchema.parse(req.query);
  res.json(await tx(req, (db) => rtn.listar(db, req.ctx, q)));
}));
api.post('/follow-ups', allow('recepcao'), h(async (req, res) => {
  const b = rtn.criarSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => rtn.criar(db, req.ctx, b)));
}));
api.get('/follow-ups/:id', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => rtn.ver(db, req.ctx, id)));
}));
api.patch('/follow-ups/:id', allow('recepcao'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = rtn.alterarSchema.parse(req.body);
  res.json(await tx(req, (db) => rtn.alterar(db, req.ctx, id, b)));
}));
api.post('/follow-ups/:id/cancel', allow('recepcao'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = rtn.cancelarSchema.parse(req.body);
  res.json(await tx(req, (db) => rtn.cancelar(db, req.ctx, id, b)));
}));

// comissões de equipe e parceiros (ADR-093): admin cadastra comissionados e regras; recepção (ou o bot, pelo código) atribui; faturamento apura
api.get('/comissoes/comissionados', allow('recepcao', 'faturamento'), h(async (req, res) => { res.json(await tx(req, (db) => com.listarComissionados(db))); }));
api.post('/comissoes/comissionados', allow('admin'), h(async (req, res) => {
  const b = com.comissionadoSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => com.criarComissionado(db, req.ctx, b)));
}));
api.patch('/comissoes/comissionados/:id', allow('admin'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = com.editarComissionadoSchema.parse(req.body);
  res.json(await tx(req, (db) => com.editarComissionado(db, req.ctx, id, b)));
}));
api.post('/comissoes/regras', allow('admin'), h(async (req, res) => {
  const b = com.regraSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => com.criarRegra(db, req.ctx, b)));
}));
api.post('/comissoes/regras/:id/encerrar', allow('admin'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = com.encerrarSchema.parse(req.body);
  res.json(await tx(req, (db) => com.encerrarRegra(db, req.ctx, id, b)));
}));
api.get('/comissoes/atribuicoes', allow('recepcao', 'faturamento'), h(async (req, res) => {
  const q = com.listaAtribuicoesSchema.parse(req.query);
  res.json(await tx(req, (db) => com.listarAtribuicoes(db, req.ctx, q)));
}));
api.post('/comissoes/atribuicoes', allow('recepcao', 'faturamento', 'api_bot_whatsapp'), h(async (req, res) => {
  const b = com.atribuirSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => com.atribuir(db, req.ctx, b)));
}));
api.post('/comissoes/atribuicoes/:id/remover', allow('recepcao', 'faturamento'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = com.encerrarSchema.parse(req.body);
  res.json(await tx(req, (db) => com.removerAtribuicao(db, req.ctx, id, b)));
}));
api.get('/comissoes/previa', allow('faturamento'), h(async (req, res) => {
  const q = com.previaSchema.parse(req.query);
  res.json(await tx(req, (db) => com.previa(db, req.ctx, q)));
}));
api.get('/comissoes/apuracoes', allow('faturamento'), h(async (req, res) => {
  const q = com.listaApuracoesSchema.parse(req.query);
  res.json(await tx(req, (db) => com.listarApuracoes(db, q)));
}));
api.post('/comissoes/apuracoes', allow('faturamento'), h(async (req, res) => {
  const b = com.apurarSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => com.apurar(db, req.ctx, b)));
}));
api.get('/comissoes/apuracoes/:id', allow('faturamento'), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => com.obterApuracao(db, req.ctx, id)));
}));
api.post('/comissoes/apuracoes/:id/folha', allow('faturamento'), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => com.lancarNaFolha(db, req.ctx, id)));
}));
api.post('/comissoes/apuracoes/:id/cancel', allow('admin'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = com.encerrarSchema.parse(req.body);
  res.json(await tx(req, (db) => com.cancelarApuracao(db, req.ctx, id, b)));
}));
// banco × contabilidade: extrato contra a conta contábil de Bancos, com o que explica a diferença (ADR-078)
api.get('/accounting/reports/bank-reconciliation', allow('faturamento'), h(async (req, res) => {
  const q = bancoContabilSchema.parse(req.query);
  res.json(await tx(req, (db) => bancoContabil(db, req.ctx, q)));
}));
api.get('/accounting/reports/bank-reconciliation.csv', allow('faturamento'), h(async (req, res) => {
  const q = exp.bancoContabilCsvSchema.parse(req.query);
  enviarCsv(res, await tx(req, (db) => exp.bancoContabilCsv(db, req.ctx, q)));
}));
// margem por convênio e procedimento: receita líquida da glosa menos o custo por absorção (ADR-074)
api.get('/faturamento/margem', allow('faturamento'), h(async (req, res) => {
  const q = margemSchema.parse(req.query);
  res.json(await tx(req, (db) => margemPorConvenio(db, req.ctx, q)));
}));
api.post('/faturamento/margem/simulacao', allow('faturamento'), h(async (req, res) => {
  const b = simulacaoSchema.parse(req.body);
  res.json(await tx(req, (db) => simularReajuste(db, req.ctx, b)));
}));
// cobrança complementar de reajuste (ADR-077)
api.get('/faturamento/complementos', allow('faturamento'), h(async (req, res) => {
  const q = listaComplementosSchema.parse(req.query);
  res.json(await tx(req, (db) => listarComplementos(db, req.ctx, q)));
}));
api.post('/faturamento/complementos', allow('faturamento'), h(async (req, res) => {
  const b = complementoSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => registrarComplementos(db, req.ctx, b)));
}));
api.post('/faturamento/complementos/:id/cancel', allow('faturamento'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = cancelarComplementoSchema.parse(req.body);
  res.json(await tx(req, (db) => cancelarComplemento(db, req.ctx, id, b)));
}));
api.get('/faturamento/margem.csv', allow('faturamento'), h(async (req, res) => {
  const q = exp.margemCsvSchema.parse(req.query);
  enviarCsv(res, await tx(req, (db) => exp.margemCsv(db, req.ctx, q)));
}));
// análise de glosas por motivo, convênio, procedimento e profissional (ADR-068)
api.get('/faturamento/glosas/analise', allow('faturamento'), h(async (req, res) => {
  const q = analiseGlosasSchema.parse(req.query);
  res.json(await tx(req, (db) => analiseGlosas(db, req.ctx, q)));
}));
// recurso de glosa TISS (ADR-066)
api.get('/tiss/recursos/glosas', allow('faturamento'), h(async (req, res) => {
  const q = tissRecursos.glosasSchema.parse(req.query);
  res.json(await tx(req, (db) => tissRecursos.glosasRecorriveis(db, req.ctx, q)));
}));
api.post('/tiss/recursos', allow('faturamento'), h(async (req, res) => {
  const b = tissRecursos.recursoSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => tissRecursos.gerarRecurso(db, req.ctx, b)));
}));
api.get('/tiss/recursos', allow('faturamento'), h(async (req, res) => {
  const q = tissRecursos.listaSchema.parse(req.query);
  res.json(await tx(req, (db) => tissRecursos.listarRecursos(db, q)));
}));
api.get('/tiss/recursos/:id', allow('faturamento'), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => tissRecursos.obterRecurso(db, id)));
}));
api.get('/tiss/recursos/:id/xml', allow('faturamento'), h(async (req, res) => {
  const id = uuidParam(req);
  const f = await tx(req, (db) => tissRecursos.xmlDoRecurso(db, id));
  res.attachment(f.nome).set('Content-Type', 'application/xml; charset=ISO-8859-1').send(f.corpo);
}));
api.post('/tiss/recursos/:id/protocolo', allow('faturamento'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = tissRecursos.protocoloSchema.parse(req.body);
  res.json(await tx(req, (db) => tissRecursos.registrarProtocolo(db, req.ctx, id, b)));
}));
api.post('/tiss/recursos/:id/cancelar', allow('faturamento'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = tissRecursos.cancelarSchema.parse(req.body);
  res.json(await tx(req, (db) => tissRecursos.cancelarRecurso(db, req.ctx, id, b)));
}));
api.post('/tiss/recursos-recibos', allow('faturamento'), h(async (req, res) => {
  const b = tissRecursos.reciboSchema.parse(req.body);
  res.json(await tx(req, (db) => tissRecursos.importarRecibo(db, req.ctx, b)));
}));
api.post('/tiss/demonstrativos', allow('faturamento'), h(async (req, res) => {
  const b = demonstrativoSchema.parse(req.body);
  res.json(await tx(req, (db) => importarDemonstrativo(db, req.ctx, b)));
}));
api.post('/tiss/recibos', allow('faturamento'), h(async (req, res) => {
  const b = tissLotes.reciboSchema.parse(req.body);
  res.json(await tx(req, (db) => tissLotes.importarRecibo(db, req.ctx, b)));
}));

api.get('/insurers', allow('faturamento'), h(async (req, res) => {
  res.json(await tx(req, (db) => listarConvenios(db)));
}));
api.post('/insurers', allow('faturamento'), h(async (req, res) => {
  const b = convenioSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => criarConvenio(db, req.ctx, b)));
}));
api.patch('/insurers/:id', allow('faturamento'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = convenioUpdateSchema.parse(req.body);
  res.json(await tx(req, (db) => atualizarConvenio(db, req.ctx, id, b)));
}));
api.post('/insurers/:id/plans', allow('faturamento'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = planoConvenioSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => criarPlanoConvenio(db, req.ctx, id, b)));
}));
api.patch('/insurers/:id/plans/:planId', allow('faturamento'), h(async (req, res) => {
  const id = uuidParam(req);
  const planId = z.string().uuid().parse(req.params.planId);
  const b = planoConvenioSchema.parse(req.body);
  res.json(await tx(req, (db) => renomearPlano(db, req.ctx, id, planId, b)));
}));
api.get('/insurers/:id/coverage', allow('faturamento'), h(async (req, res) => {
  const id = uuidParam(req);
  const q = coberturaQuerySchema.parse(req.query);
  res.json(await tx(req, (db) => coberturaConvenio(db, id, q)));
}));
// reajuste de tabela com vigência (ADR-076)
api.get('/insurers/:id/amendments', allow('faturamento'), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => adt.listarAditivos(db, req.ctx, id)));
}));
api.post('/insurers/:id/amendments', allow('faturamento'), h(async (req, res) => {
  const id = uuidParam(req); const b = adt.aditivoSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => adt.registrarAditivo(db, req.ctx, id, b)));
}));
api.post('/insurers/:id/amendments/:aid/cancel', allow('faturamento'), h(async (req, res) => {
  const id = uuidParam(req); const aid = z.string().uuid({ message: 'id inválido' }).parse(req.params.aid); const b = adt.cancelarAditivoSchema.parse(req.body);
  res.json(await tx(req, (db) => adt.cancelarAditivo(db, req.ctx, id, aid, b)));
}));
api.get('/insurers/:id/price-history', allow('faturamento'), h(async (req, res) => {
  const id = uuidParam(req); const q = adt.historicoSchema.parse(req.query);
  res.json(await tx(req, (db) => adt.historicoPrecos(db, req.ctx, id, q)));
}));
api.put('/insurers/:id/coverage', allow('faturamento'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = coberturaSchema.parse(req.body);
  res.json(await tx(req, (db) => salvarCobertura(db, req.ctx, id, b)));
}));

// CME: kits, cargas de esterilização (indicadores químico e biológico), uso no paciente e recolhimento
api.get('/cme', allow(...STAFF), h(async (req, res) => { res.json(await tx(req, (db) => painelCme(db, req.ctx))); }));
api.post('/cme/kits', allow(...STAFF), h(async (req, res) => {
  const b = kitSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => criarKit(db, req.ctx, b)));
}));
api.get('/cme/kits/:id', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => obterKit(db, req.ctx, id)));
}));
api.patch('/cme/kits/:id', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req); const b = kitUpdateSchema.parse(req.body);
  res.json(await tx(req, (db) => atualizarKit(db, req.ctx, id, b)));
}));
api.post('/cme/kits/:id/use', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req); const b = usoKitSchema.parse(req.body);
  res.json(await tx(req, (db) => usarKit(db, req.ctx, id, b)));
}));
api.post('/cme/kits/:id/return', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => devolverKit(db, req.ctx, id)));
}));
api.post('/cme/loads', allow(...STAFF), h(async (req, res) => {
  const b = cargaSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => abrirCarga(db, req.ctx, b)));
}));
api.get('/cme/loads/:id', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => obterCarga(db, req.ctx, id)));
}));
api.post('/cme/loads/:id/result', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req); const b = resultadoCargaSchema.parse(req.body);
  res.json(await tx(req, (db) => registrarResultado(db, req.ctx, id, b)));
}));
api.post('/cme/loads/:id/biological', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req); const b = biologicoSchema.parse(req.body);
  res.json(await tx(req, (db) => registrarBiologico(db, req.ctx, id, b)));
}));

// Prescrição de quimioterapia: dose por SC/peso/AUC, teto e cumulativa; validação da farmácia = validação farmacêutica do agendamento
api.get('/chemo', allow(...STAFF), h(async (req, res) => {
  const q = painelQtSchema.parse(req.query);
  res.json(await tx(req, (db) => painelQuimio(db, req.ctx, q)));
}));
api.get('/chemo/protocols', allow(...STAFF), h(async (req, res) => { res.json({ protocolos: await tx(req, (db) => listarProtocolos(db)) }); }));
api.post('/chemo/protocols/:id/drugs', allow('farmacia'), h(async (req, res) => {
  const id = uuidParam(req); const b = drogaSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => incluirDroga(db, req.ctx, id, b)));
}));
api.patch('/chemo/protocol-drugs/:id', allow('farmacia'), h(async (req, res) => {
  const id = uuidParam(req); const b = drogaUpdateSchema.parse(req.body);
  res.json(await tx(req, (db) => atualizarDroga(db, req.ctx, id, b)));
}));
api.post('/chemo/calculate', allow(...STAFF), h(async (req, res) => {
  const b = calculoSchema.parse(req.body);
  res.json(await tx(req, (db) => calcular(db, req.ctx, b)));
}));
api.post('/chemo/prescriptions', allow(...STAFF), h(async (req, res) => {
  const b = prescricaoSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => prescrever(db, req.ctx, b)));
}));
api.get('/chemo/prescriptions/:id', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => obterPrescricao(db, req.ctx, id)));
}));
api.post('/chemo/prescriptions/:id/validate', allow('farmacia'), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => validarPrescricao(db, req.ctx, id)));
}));
api.post('/chemo/prescriptions/:id/return', allow('farmacia'), h(async (req, res) => {
  const id = uuidParam(req); const b = devolucaoPqSchema.parse(req.body);
  res.json(await tx(req, (db) => devolverPrescricao(db, req.ctx, id, b)));
}));
api.post('/chemo/prescriptions/:id/suspend', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req); const b = suspensaoSchema.parse(req.body);
  res.json(await tx(req, (db) => suspenderPrescricao(db, req.ctx, id, b)));
}));

// Contabilidade: plano de contas, lançamentos em partidas dobradas, integração com o operacional, fechamento e relatórios
api.get('/accounting/dashboard', allow('faturamento'), h(async (req, res) => { res.json(await tx(req, (db) => ctb.painel(db, req.ctx))); }));
api.get('/accounting/accounts', allow('faturamento'), h(async (req, res) => { res.json(await tx(req, (db) => ctb.listarContas(db))); }));
api.post('/accounting/accounts/default', allow('admin'), h(async (req, res) => { res.status(201).json(await tx(req, (db) => ctb.carregarPlanoPadrao(db, req.ctx))); }));
api.post('/accounting/accounts/default/complete', allow('admin'), h(async (req, res) => { res.json(await tx(req, (db) => ctb.completarPlanoPadrao(db, req.ctx))); }));
api.post('/accounting/accounts', allow('admin'), h(async (req, res) => {
  const b = ctb.contaSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => ctb.criarConta(db, req.ctx, b)));
}));
api.patch('/accounting/accounts/:id', allow('admin'), h(async (req, res) => {
  const id = uuidParam(req); const b = ctb.editarContaSchema.parse(req.body);
  res.json(await tx(req, (db) => ctb.editarConta(db, req.ctx, id, b)));
}));
api.put('/accounting/integration', allow('admin'), h(async (req, res) => {
  const b = ctb.integracaoSchema.parse(req.body);
  res.json(await tx(req, (db) => ctb.definirIntegracao(db, req.ctx, b)));
}));
api.get('/accounting/entries', allow('faturamento'), h(async (req, res) => {
  const q = ctb.listaSchema.parse(req.query);
  res.json(await tx(req, (db) => ctb.listarLancamentos(db, req.ctx, q)));
}));
api.post('/accounting/entries', allow('faturamento'), h(async (req, res) => {
  const b = ctb.lancamentoSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => ctb.lancar(db, req.ctx, b)));
}));
api.get('/accounting/entries/:id', allow('faturamento'), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => ctb.obterLancamento(db, id)));
}));
api.post('/accounting/entries/:id/reverse', allow('faturamento'), h(async (req, res) => {
  const id = uuidParam(req); const b = ctb.estornoSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => ctb.estornar(db, req.ctx, id, b)));
}));
api.get('/accounting/integration/preview', allow('faturamento'), h(async (req, res) => {
  const q = ctb.competenciaSchema.parse(req.query);
  res.json(await tx(req, (db) => ctb.previaIntegracao(db, req.ctx, q.competencia)));
}));
api.post('/accounting/integration/run', allow('faturamento'), h(async (req, res) => {
  const b = ctb.competenciaSchema.parse(req.body);
  res.json(await tx(req, (db) => ctb.integrar(db, req.ctx, b)));
}));
api.get('/accounting/periods', allow('faturamento'), h(async (req, res) => { res.json(await tx(req, (db) => ctb.listarPeriodos(db))); }));
api.post('/accounting/periods/close', allow('faturamento'), h(async (req, res) => {
  const b = ctb.competenciaSchema.parse(req.body);
  res.json(await tx(req, (db) => ctb.fecharPeriodo(db, req.ctx, b)));
}));
api.post('/accounting/periods/reopen', allow('admin'), h(async (req, res) => {
  const b = ctb.competenciaSchema.extend({ motivo: z.string().trim().min(5).max(500) }).parse(req.body);
  res.json(await tx(req, (db) => ctb.reabrirPeriodo(db, req.ctx, b)));
}));
// retenções na fonte dos repasses de convênio (ADR-070)
api.get('/accounting/reports/withholdings', allow('faturamento'), h(async (req, res) => {
  const q = ctb.periodoSchema.parse(req.query);
  res.json(await tx(req, (db) => ctb.retencoes(db, req.ctx, q)));
}));
api.get('/accounting/reports/trial-balance', allow('faturamento'), h(async (req, res) => {
  const q = ctb.periodoSchema.parse(req.query);
  res.json(await tx(req, (db) => ctb.balancete(db, req.ctx, q)));
}));
api.get('/accounting/reports/ledger', allow('faturamento'), h(async (req, res) => {
  const q = ctb.razaoSchema.parse(req.query);
  res.json(await tx(req, (db) => ctb.razao(db, req.ctx, q)));
}));
api.get('/accounting/reports/income', allow('faturamento'), h(async (req, res) => {
  const q = ctb.periodoSchema.parse(req.query);
  res.json(await tx(req, (db) => ctb.dre(db, req.ctx, q)));
}));
api.get('/accounting/reports/balance-sheet', allow('faturamento'), h(async (req, res) => {
  const q = ctb.balancoSchema.parse(req.query);
  res.json(await tx(req, (db) => ctb.balanco(db, req.ctx, q)));
}));

// SUS AIH: laudo, autorização do gestor, internação, alta, lote por competência e retorno do SIH
api.get('/aih/dashboard', allow(...STAFF), h(async (req, res) => { res.json(await tx(req, (db) => aih.painel(db, req.ctx))); }));
api.get('/aih', allow(...STAFF), h(async (req, res) => {
  const q = aih.listaSchema.parse(req.query);
  res.json(await tx(req, (db) => aih.listar(db, req.ctx, q)));
}));
api.post('/aih', allow('recepcao'), h(async (req, res) => {
  const b = aih.solicitarSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => aih.solicitar(db, req.ctx, b)));
}));
api.get('/aih/batches', allow(...STAFF), h(async (req, res) => { res.json(await tx(req, (db) => aih.listarLotes(db))); }));
api.post('/aih/batches', allow('faturamento'), h(async (req, res) => {
  const b = aih.loteSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => aih.fecharLote(db, req.ctx, b)));
}));
api.get('/aih/batches/:id/export', allow('faturamento'), h(async (req, res) => {
  const id = uuidParam(req);
  const out = await tx(req, (db) => aih.exportarLote(db, req.ctx, id));
  res.set('content-type', 'text/csv; charset=utf-8').set('content-disposition', `attachment; filename="${out.nome}"`)
     .set('cache-control', 'no-store').set('x-total-linhas', String(out.linhas)).send(out.csv);
}));
api.get('/aih/:id', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => aih.obter(db, req.ctx, id)));
}));
api.post('/aih/:id/authorize', allow('faturamento'), h(async (req, res) => {
  const id = uuidParam(req); const b = aih.autorizarSchema.parse(req.body);
  res.json(await tx(req, (db) => aih.autorizar(db, req.ctx, id, b)));
}));
api.post('/aih/:id/deny', allow('faturamento'), h(async (req, res) => {
  const id = uuidParam(req); const b = aih.motivoSchema.parse(req.body);
  res.json(await tx(req, (db) => aih.negar(db, req.ctx, id, b)));
}));
api.post('/aih/:id/cancel', allow('recepcao'), h(async (req, res) => {
  const id = uuidParam(req); const b = aih.motivoSchema.parse(req.body);
  res.json(await tx(req, (db) => aih.cancelar(db, req.ctx, id, b)));
}));
api.post('/aih/:id/admit', allow('recepcao'), h(async (req, res) => {
  const id = uuidParam(req); const b = aih.internarSchema.parse(req.body);
  res.json(await tx(req, (db) => aih.internar(db, req.ctx, id, b)));
}));
api.post('/aih/:id/discharge', allow('recepcao'), h(async (req, res) => {
  const id = uuidParam(req); const b = aih.altaSchema.parse(req.body);
  res.json(await tx(req, (db) => aih.darAlta(db, req.ctx, id, b)));
}));
api.post('/aih/:id/return', allow('faturamento'), h(async (req, res) => {
  const id = uuidParam(req); const b = aih.retornoSchema.parse(req.body);
  res.json(await tx(req, (db) => aih.registrarRetorno(db, req.ctx, id, b)));
}));
api.post('/aih/:id/resubmit', allow('faturamento'), h(async (req, res) => {
  const id = uuidParam(req); const b = aih.reapresentarSchema.parse(req.body);
  res.json(await tx(req, (db) => aih.reapresentar(db, req.ctx, id, b)));
}));

// Conforto e Dietas: cardápio, mapa de dietas por refeição, jejum, refeição de acompanhante e pedidos de conforto
api.get('/comfort/dashboard', allow(...STAFF), h(async (req, res) => { res.json(await tx(req, (db) => cd.painel(db, req.ctx))); }));
api.get('/comfort/menus', allow(...STAFF), h(async (req, res) => {
  const de = req.query.de ? z.string().regex(/^\d{4}-\d{2}-\d{2}$/).parse(req.query.de) : undefined;
  res.json(await tx(req, (db) => cd.listarCardapio(db, req.ctx, de)));
}));
api.put('/comfort/menus', allow(...STAFF), h(async (req, res) => {
  const b = cd.cardapioSchema.parse(req.body);
  res.json(await tx(req, (db) => cd.salvarCardapio(db, req.ctx, b)));
}));
api.get('/comfort/map', allow(...STAFF), h(async (req, res) => {
  const q = cd.mapaSchema.parse(req.query);
  res.json(await tx(req, (db) => cd.obterMapa(db, req.ctx, q)));
}));
api.post('/comfort/map', allow(...STAFF), h(async (req, res) => {
  const b = cd.mapaSchema.parse(req.body);
  res.json(await tx(req, (db) => cd.gerarMapa(db, req.ctx, b)));
}));
api.post('/comfort/trays/:id/deliver', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => cd.entregar(db, req.ctx, id)));
}));
api.post('/comfort/trays/:id/acceptance', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req); const b = cd.aceitacaoSchema.parse(req.body);
  res.json(await tx(req, (db) => cd.registrarAceitacao(db, req.ctx, id, b)));
}));
api.post('/comfort/fasts', allow(...STAFF), h(async (req, res) => {
  const b = cd.jejumSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => cd.registrarJejum(db, req.ctx, b)));
}));
api.post('/comfort/fasts/:id/lift', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => cd.liberarJejum(db, req.ctx, id)));
}));
api.post('/comfort/companion-auth', allow('admin'), h(async (req, res) => {
  const b = cd.autorizacaoSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => cd.autorizarAcompanhante(db, req.ctx, b)));
}));
api.post('/comfort/companion-auth/:id/revoke', allow('admin'), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => cd.revogarAutorizacao(db, req.ctx, id)));
}));
api.get('/comfort/requests', allow(...STAFF), h(async (req, res) => {
  const situacao = z.enum(['aberto', 'atendido', 'cancelado', 'todos']).default('aberto').parse(req.query.situacao);
  res.json(await tx(req, (db) => cd.listarPedidos(db, req.ctx, situacao)));
}));
api.post('/comfort/requests', allow(...STAFF), h(async (req, res) => {
  const b = cd.pedidoSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => cd.abrirPedido(db, req.ctx, b)));
}));
api.post('/comfort/requests/:id/close', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req); const b = cd.fecharPedidoSchema.parse(req.body);
  res.json(await tx(req, (db) => cd.fecharPedido(db, req.ctx, id, b)));
}));
api.get('/comfort/patients/:id', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => cd.obterPaciente(db, req.ctx, id)));
}));

// Transplantes: lista de espera, ofertas da central (ABO e prova cruzada), transplante e seguimento
api.get('/transplants/dashboard', allow(...STAFF), h(async (req, res) => { res.json(await tx(req, (db) => tpl.painel(db, req.ctx))); }));
api.get('/transplants/candidates', allow(...STAFF), h(async (req, res) => {
  const q = tpl.listaSchema.parse(req.query);
  res.json(await tx(req, (db) => tpl.listarCandidatos(db, req.ctx, q)));
}));
api.post('/transplants/candidates', allow('recepcao'), h(async (req, res) => {
  const b = tpl.inscricaoSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => tpl.inscrever(db, req.ctx, b)));
}));
api.get('/transplants/candidates/:id', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => tpl.obterCandidato(db, req.ctx, id)));
}));
api.post('/transplants/candidates/:id/data', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req); const b = tpl.dadosSchema.parse(req.body);
  res.json(await tx(req, (db) => tpl.atualizarDados(db, req.ctx, id, b)));
}));
api.post('/transplants/candidates/:id/status', allow('recepcao'), h(async (req, res) => {
  const id = uuidParam(req); const b = tpl.situacaoSchema.parse(req.body);
  res.json(await tx(req, (db) => tpl.mudarSituacao(db, req.ctx, id, b)));
}));
api.get('/transplants/offers', allow(...STAFF), h(async (req, res) => {
  const q = tpl.ofertasSchema.parse(req.query);
  res.json(await tx(req, (db) => tpl.listarOfertas(db, req.ctx, q)));
}));
api.post('/transplants/offers', allow('recepcao'), h(async (req, res) => {
  const b = tpl.ofertaSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => tpl.criarOferta(db, req.ctx, b)));
}));
api.get('/transplants/offers/:id', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => tpl.obterOferta(db, req.ctx, id)));
}));
api.post('/transplants/offers/:id/evaluations', allow('recepcao'), h(async (req, res) => {
  const id = uuidParam(req); const b = tpl.avaliarSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => tpl.avaliar(db, req.ctx, id, b)));
}));
api.post('/transplants/offers/:id/close', allow('recepcao'), h(async (req, res) => {
  const id = uuidParam(req); const b = tpl.encerrarOfertaSchema.parse(req.body);
  res.json(await tx(req, (db) => tpl.encerrarOferta(db, req.ctx, id, b)));
}));
api.post('/transplants/evaluations/:id/crossmatch', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req); const b = tpl.provaSchema.parse(req.body);
  res.json(await tx(req, (db) => tpl.provaCruzada(db, req.ctx, id, b)));
}));
api.post('/transplants/evaluations/:id/decision', allow('admin'), h(async (req, res) => {
  const id = uuidParam(req); const b = tpl.decisaoSchema.parse(req.body);
  res.json(await tx(req, (db) => tpl.decidir(db, req.ctx, id, b)));
}));
api.get('/transplants/procedures', allow(...STAFF), h(async (req, res) => { res.json(await tx(req, (db) => tpl.listarTransplantes(db, req.ctx))); }));
api.post('/transplants/procedures', allow('recepcao'), h(async (req, res) => {
  const b = tpl.transplanteSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => tpl.transplantar(db, req.ctx, b)));
}));
api.get('/transplants/procedures/:id', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => tpl.obterTransplante(db, req.ctx, id)));
}));
api.post('/transplants/procedures/:id/followups', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req); const b = tpl.seguimentoSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => tpl.seguimento(db, req.ctx, id, b)));
}));

// Hemodiálise: máquinas (dedicação HBV e desinfecção), programa com sorologia e prescrição, sessões, faltas e exames mensais (Kt/V)
api.get('/dialysis/dashboard', allow(...STAFF), h(async (req, res) => { res.json(await tx(req, (db) => hd.painel(db, req.ctx))); }));
api.get('/dialysis/day', allow(...STAFF), h(async (req, res) => {
  const q = hd.diaSchema.parse(req.query);
  res.json(await tx(req, (db) => hd.dia(db, req.ctx, q)));
}));
api.get('/dialysis/machines', allow(...STAFF), h(async (req, res) => { res.json(await tx(req, (db) => hd.listarMaquinas(db))); }));
api.post('/dialysis/machines', allow('admin'), h(async (req, res) => {
  const b = hd.maquinaSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => hd.criarMaquina(db, req.ctx, b)));
}));
api.post('/dialysis/machines/:id/status', allow('admin'), h(async (req, res) => {
  const id = uuidParam(req); const b = hd.maquinaSituacaoSchema.parse(req.body);
  res.json(await tx(req, (db) => hd.situacaoMaquina(db, req.ctx, id, b)));
}));
api.get('/dialysis/patients', allow(...STAFF), h(async (req, res) => {
  const q = hd.listaSchema.parse(req.query);
  res.json(await tx(req, (db) => hd.listar(db, req.ctx, q)));
}));
api.post('/dialysis/patients', allow('recepcao'), h(async (req, res) => {
  const b = hd.programaSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => hd.inscrever(db, req.ctx, b)));
}));
api.get('/dialysis/patients/:id', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => hd.obter(db, req.ctx, id)));
}));
api.post('/dialysis/patients/:id/prescription', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req); const b = hd.prescricaoSchema.parse(req.body);
  res.json(await tx(req, (db) => hd.ajustarPrescricao(db, req.ctx, id, b)));
}));
api.post('/dialysis/patients/:id/serology', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req); const b = hd.sorologiaSchema.parse(req.body);
  res.json(await tx(req, (db) => hd.registrarSorologia(db, req.ctx, id, b)));
}));
api.post('/dialysis/patients/:id/close', allow('recepcao'), h(async (req, res) => {
  const id = uuidParam(req); const b = hd.encerrarSchema.parse(req.body);
  res.json(await tx(req, (db) => hd.encerrar(db, req.ctx, id, b)));
}));
api.post('/dialysis/sessions', allow(...STAFF), h(async (req, res) => {
  const b = hd.inicioSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => hd.iniciar(db, req.ctx, b)));
}));
api.post('/dialysis/sessions/:id/finish', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req); const b = hd.fimSchema.parse(req.body);
  res.json(await tx(req, (db) => hd.finalizar(db, req.ctx, id, b)));
}));
api.post('/dialysis/sessions/:id/disinfection', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req); const b = hd.desinfeccaoSchema.parse(req.body);
  res.json(await tx(req, (db) => hd.desinfetar(db, req.ctx, id, b)));
}));
api.post('/dialysis/absences', allow(...STAFF), h(async (req, res) => {
  const b = hd.faltaSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => hd.falta(db, req.ctx, b)));
}));
api.post('/dialysis/labs', allow(...STAFF), h(async (req, res) => {
  const b = hd.exameSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => hd.registrarExames(db, req.ctx, b)));
}));

// Home Care: admissão com elegibilidade, plano de visitas, agenda da semana, registro das visitas, insumos e alta
api.get('/homecare/dashboard', allow(...STAFF), h(async (req, res) => { res.json(await tx(req, (db) => hc.painel(db, req.ctx))); }));
api.get('/homecare/admissions', allow(...STAFF), h(async (req, res) => {
  const q = hc.listaSchema.parse(req.query);
  res.json(await tx(req, (db) => hc.listar(db, req.ctx, q)));
}));
api.post('/homecare/admissions', allow('recepcao'), h(async (req, res) => {
  const b = hc.admissaoSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => hc.admitir(db, req.ctx, b)));
}));
api.get('/homecare/admissions/:id', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => hc.obter(db, req.ctx, id)));
}));
api.post('/homecare/admissions/:id/plan', allow('recepcao'), h(async (req, res) => {
  const id = uuidParam(req); const b = hc.planoSchema.parse(req.body);
  res.json(await tx(req, (db) => hc.ajustarPlano(db, req.ctx, id, b)));
}));
api.post('/homecare/admissions/:id/visits', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req); const b = hc.avulsaSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => hc.avulsa(db, req.ctx, id, b)));
}));
api.post('/homecare/admissions/:id/suspend', allow('recepcao'), h(async (req, res) => {
  const id = uuidParam(req); const b = hc.motivoSchema.parse(req.body);
  res.json(await tx(req, (db) => hc.suspender(db, req.ctx, id, b)));
}));
api.post('/homecare/admissions/:id/resume', allow('recepcao'), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => hc.reativar(db, req.ctx, id)));
}));
api.post('/homecare/admissions/:id/discharge', allow('recepcao'), h(async (req, res) => {
  const id = uuidParam(req); const b = hc.altaSchema.parse(req.body);
  res.json(await tx(req, (db) => hc.darAlta(db, req.ctx, id, b)));
}));
api.post('/homecare/admissions/:id/supplies', allow('farmacia'), h(async (req, res) => {
  const id = uuidParam(req); const b = hc.insumoSchema.parse(req.body);
  res.json(await tx(req, (db) => hc.enviarInsumo(db, req.ctx, id, b)));
}));
api.post('/homecare/admissions/:id/supplies/return', allow('farmacia'), h(async (req, res) => {
  const id = uuidParam(req); const b = hc.insumoSchema.parse(req.body);
  res.json(await tx(req, (db) => hc.devolverInsumo(db, req.ctx, id, b)));
}));
api.post('/homecare/schedule', allow('recepcao'), h(async (req, res) => {
  const b = hc.semanaSchema.parse(req.body);
  res.json(await tx(req, (db) => hc.gerarSemana(db, req.ctx, b)));
}));
api.get('/homecare/visits', allow(...STAFF), h(async (req, res) => {
  const q = hc.diaSchema.parse(req.query);
  res.json(await tx(req, (db) => hc.agendaDoDia(db, req.ctx, q)));
}));
api.post('/homecare/visits/:id/record', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req); const b = hc.registroSchema.parse(req.body);
  res.json(await tx(req, (db) => hc.registrar(db, req.ctx, id, b)));
}));
api.post('/homecare/visits/:id/cancel', allow('recepcao'), h(async (req, res) => {
  const id = uuidParam(req); const b = hc.motivoSchema.parse(req.body);
  res.json(await tx(req, (db) => hc.cancelarVisita(db, req.ctx, id, b)));
}));

// Check-up: pacotes, pedidos, vínculo com a agenda, devolutiva e rateio do preço
api.get('/checkup/packages', allow(...STAFF), h(async (req, res) => { res.json(await tx(req, (db) => chk.listarPacotes(db))); }));
api.post('/checkup/packages', allow('admin'), h(async (req, res) => {
  const b = chk.pacoteSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => chk.criarPacote(db, req.ctx, b)));
}));
api.post('/checkup/packages/:id', allow('admin'), h(async (req, res) => {
  const id = uuidParam(req); const b = chk.pacoteAjusteSchema.parse(req.body);
  res.json(await tx(req, (db) => chk.ajustarPacote(db, req.ctx, id, b)));
}));
api.get('/checkup/dashboard', allow(...STAFF), h(async (req, res) => { res.json(await tx(req, (db) => chk.painel(db, req.ctx))); }));
api.get('/checkup/orders', allow(...STAFF), h(async (req, res) => {
  const q = chk.listaSchema.parse(req.query);
  res.json(await tx(req, (db) => chk.listar(db, req.ctx, q)));
}));
api.post('/checkup/orders', allow('recepcao'), h(async (req, res) => {
  const b = chk.pedidoSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => chk.abrirPedido(db, req.ctx, b)));
}));
api.get('/checkup/orders/:id', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => chk.obterPedido(db, req.ctx, id)));
}));
api.post('/checkup/items/:id/link', allow('recepcao'), h(async (req, res) => {
  const id = uuidParam(req); const b = chk.vinculoSchema.parse(req.body);
  res.json(await tx(req, (db) => chk.vincular(db, req.ctx, id, b)));
}));
api.post('/checkup/items/:id/waive', allow('admin'), h(async (req, res) => {
  const id = uuidParam(req); const b = chk.motivoSchema.parse(req.body);
  res.json(await tx(req, (db) => chk.dispensar(db, req.ctx, id, b)));
}));
api.post('/checkup/orders/:id/complete', allow('recepcao'), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => chk.concluir(db, req.ctx, id)));
}));
api.post('/checkup/orders/:id/cancel', allow('admin'), h(async (req, res) => {
  const id = uuidParam(req); const b = chk.motivoSchema.parse(req.body);
  res.json(await tx(req, (db) => chk.cancelar(db, req.ctx, id, b)));
}));

// Projetos de investimento: fluxo de caixa, VPL/TIR/payback, aprovação, desembolsos e pós-avaliação
api.get('/investments/dashboard', allow(...STAFF), h(async (req, res) => { res.json(await tx(req, (db) => inv.painel(db, req.ctx))); }));
api.get('/investments', allow(...STAFF), h(async (req, res) => {
  const q = inv.listaSchema.parse(req.query);
  res.json(await tx(req, (db) => inv.listar(db, req.ctx, q)));
}));
api.post('/investments', allow('faturamento'), h(async (req, res) => {
  const b = inv.projetoSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => inv.criar(db, req.ctx, b)));
}));
api.get('/investments/:id', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => inv.obter(db, req.ctx, id)));
}));
api.post('/investments/:id/cashflows', allow('faturamento'), h(async (req, res) => {
  const id = uuidParam(req); const b = inv.fluxosBodySchema.parse(req.body);
  res.json(await tx(req, (db) => inv.atualizarFluxos(db, req.ctx, id, b)));
}));
api.post('/investments/:id/approve', allow('admin'), h(async (req, res) => {
  const id = uuidParam(req); const b = inv.aprovacaoSchema.parse(req.body);
  res.json(await tx(req, (db) => inv.aprovar(db, req.ctx, id, b)));
}));
api.post('/investments/:id/reject', allow('admin'), h(async (req, res) => {
  const id = uuidParam(req); const b = inv.notaSchema.parse(req.body);
  res.json(await tx(req, (db) => inv.rejeitar(db, req.ctx, id, b)));
}));
api.post('/investments/:id/cancel', allow('admin'), h(async (req, res) => {
  const id = uuidParam(req); const b = inv.motivoSchema.parse(req.body);
  res.json(await tx(req, (db) => inv.cancelar(db, req.ctx, id, b)));
}));
api.post('/investments/:id/disbursements', allow('faturamento'), h(async (req, res) => {
  const id = uuidParam(req); const b = inv.desembolsoSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => inv.desembolsar(db, req.ctx, id, b)));
}));
api.post('/investments/disbursements/:id/reverse', allow('admin'), h(async (req, res) => {
  const id = uuidParam(req); const b = inv.motivoSchema.parse(req.body);
  res.json(await tx(req, (db) => inv.estornar(db, req.ctx, id, b)));
}));
api.post('/investments/:id/revise', allow('admin'), h(async (req, res) => {
  const id = uuidParam(req); const b = inv.revisaoSchema.parse(req.body);
  res.json(await tx(req, (db) => inv.revisar(db, req.ctx, id, b)));
}));
api.post('/investments/:id/complete', allow('admin'), h(async (req, res) => {
  const id = uuidParam(req); const b = inv.notaSchema.parse(req.body);
  res.json(await tx(req, (db) => inv.concluir(db, req.ctx, id, b)));
}));

// Licitações e contratos: processo, propostas, homologação, contrato, aditivos e execução
api.get('/procurement/dashboard', allow(...STAFF), h(async (req, res) => { res.json(await tx(req, (db) => lic.painel(db, req.ctx))); }));
api.get('/procurement', allow(...STAFF), h(async (req, res) => {
  const q = lic.listaProcessosSchema.parse(req.query);
  res.json(await tx(req, (db) => lic.listarProcessos(db, req.ctx, q)));
}));
api.post('/procurement', allow('admin'), h(async (req, res) => {
  const b = lic.processoSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => lic.criarProcesso(db, req.ctx, b)));
}));
api.get('/procurement/:id', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => lic.obterProcesso(db, req.ctx, id)));
}));
api.post('/procurement/:id/bids', allow('farmacia', 'faturamento'), h(async (req, res) => {
  const id = uuidParam(req); const b = lic.propostaSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => lic.registrarProposta(db, req.ctx, id, b)));
}));
api.post('/procurement/bids/:id/disqualify', allow('admin'), h(async (req, res) => {
  const id = uuidParam(req); const b = lic.motivoSchema.parse(req.body);
  res.json(await tx(req, (db) => lic.desclassificar(db, req.ctx, id, b)));
}));
api.post('/procurement/:id/award', allow('admin'), h(async (req, res) => {
  const id = uuidParam(req); const b = lic.homologacaoSchema.parse(req.body);
  res.json(await tx(req, (db) => lic.homologar(db, req.ctx, id, b)));
}));
api.post('/procurement/:id/close', allow('admin'), h(async (req, res) => {
  const id = uuidParam(req); const b = lic.encerramentoSchema.parse(req.body);
  res.json(await tx(req, (db) => lic.encerrarProcesso(db, req.ctx, id, b)));
}));
api.post('/procurement/:id/contracts', allow('admin'), h(async (req, res) => {
  const id = uuidParam(req); const b = lic.contratoSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => lic.gerarContrato(db, req.ctx, id, b)));
}));
api.get('/contracts', allow(...STAFF), h(async (req, res) => {
  const q = lic.listaContratosSchema.parse(req.query);
  res.json(await tx(req, (db) => lic.listarContratos(db, req.ctx, q)));
}));
api.get('/contracts/:id', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => lic.obterContrato(db, req.ctx, id)));
}));
api.post('/contracts/:id/amendments', allow('admin'), h(async (req, res) => {
  const id = uuidParam(req); const b = lic.aditivoSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => lic.aditar(db, req.ctx, id, b)));
}));
api.post('/contracts/:id/executions', allow('farmacia', 'faturamento'), h(async (req, res) => {
  const id = uuidParam(req); const b = lic.execucaoSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => lic.executar(db, req.ctx, id, b)));
}));
api.post('/contracts/executions/:id/reverse', allow('admin'), h(async (req, res) => {
  const id = uuidParam(req); const b = lic.motivoSchema.parse(req.body);
  res.json(await tx(req, (db) => lic.estornar(db, req.ctx, id, b)));
}));
api.post('/contracts/:id/close', allow('admin'), h(async (req, res) => {
  const id = uuidParam(req); const b = lic.encerrarContratoSchema.parse(req.body);
  res.json(await tx(req, (db) => lic.encerrarContrato(db, req.ctx, id, b)));
}));

// BSC: objetivos por perspectiva, indicadores, metas e medições
api.get('/bsc', allow(...STAFF), h(async (req, res) => { res.json(await tx(req, (db) => bsc.mapa(db, req.ctx))); }));
api.post('/bsc/objectives', allow('admin'), h(async (req, res) => {
  const b = bsc.objetivoSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => bsc.criarObjetivo(db, req.ctx, b)));
}));
api.post('/bsc/indicators', allow('admin'), h(async (req, res) => {
  const b = bsc.indicadorSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => bsc.criarIndicador(db, req.ctx, b)));
}));
api.get('/bsc/indicators/:id', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => bsc.obterIndicador(db, req.ctx, id)));
}));
api.post('/bsc/indicators/:id/target', allow('admin'), h(async (req, res) => {
  const id = uuidParam(req); const b = bsc.metaSchema.parse(req.body);
  res.json(await tx(req, (db) => bsc.alterarMeta(db, req.ctx, id, b)));
}));
api.post('/bsc/indicators/:id/deactivate', allow('admin'), h(async (req, res) => {
  const id = uuidParam(req); const b = bsc.motivoSchema.parse(req.body);
  res.json(await tx(req, (db) => bsc.inativar(db, req.ctx, id, b)));
}));
api.post('/bsc/indicators/:id/measurements', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req); const b = bsc.medicaoSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => bsc.registrarMedicao(db, req.ctx, id, b)));
}));
api.post('/bsc/measurements/:id/correct', allow('admin'), h(async (req, res) => {
  const id = uuidParam(req); const b = bsc.correcaoSchema.parse(req.body);
  res.json(await tx(req, (db) => bsc.corrigirMedicao(db, req.ctx, id, b)));
}));

// Planejamento estratégico: planos de ação 5W2H
api.get('/plans', allow(...STAFF), h(async (req, res) => {
  const q = pln.listaSchema.parse(req.query);
  res.json(await tx(req, (db) => pln.listar(db, req.ctx, q)));
}));
api.get('/plans/dashboard', allow(...STAFF), h(async (req, res) => { res.json(await tx(req, (db) => pln.painel(db, req.ctx))); }));
api.post('/plans', allow('admin'), h(async (req, res) => {
  const b = pln.planoSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => pln.criarPlano(db, req.ctx, b)));
}));
api.get('/plans/:id', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => pln.obterPlano(db, req.ctx, id)));
}));
api.post('/plans/:id/actions', allow('admin'), h(async (req, res) => {
  const id = uuidParam(req); const b = pln.acaoSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => pln.adicionarAcao(db, req.ctx, id, b)));
}));
api.post('/plans/:id/complete', allow('admin'), h(async (req, res) => {
  const id = uuidParam(req); const b = pln.balancoSchema.parse(req.body);
  res.json(await tx(req, (db) => pln.concluirPlano(db, req.ctx, id, b)));
}));
api.post('/plans/:id/cancel', allow('admin'), h(async (req, res) => {
  const id = uuidParam(req); const b = pln.motivoSchema.parse(req.body);
  res.json(await tx(req, (db) => pln.cancelarPlano(db, req.ctx, id, b)));
}));
api.post('/plans/actions/:id/progress', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req); const b = pln.andamentoSchema.parse(req.body);
  res.json(await tx(req, (db) => pln.andamento(db, req.ctx, id, b)));
}));
api.post('/plans/actions/:id/done', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req); const b = pln.conclusaoSchema.parse(req.body);
  res.json(await tx(req, (db) => pln.concluir(db, req.ctx, id, b)));
}));
api.post('/plans/actions/:id/reschedule', allow('admin'), h(async (req, res) => {
  const id = uuidParam(req); const b = pln.reprogramacaoSchema.parse(req.body);
  res.json(await tx(req, (db) => pln.reprogramar(db, req.ctx, id, b)));
}));
api.post('/plans/actions/:id/cancel', allow('admin'), h(async (req, res) => {
  const id = uuidParam(req); const b = pln.motivoSchema.parse(req.body);
  res.json(await tx(req, (db) => pln.cancelarAcao(db, req.ctx, id, b)));
}));

// Rouparia: enxoval, distribuição por setor e lavanderia
api.get('/linen', allow(...STAFF), h(async (req, res) => { res.json(await tx(req, (db) => rou.painel(db, req.ctx))); }));
api.get('/linen/setup', allow(...STAFF), h(async (req, res) => { res.json(await tx(req, (db) => rou.cadastro(db))); }));
api.post('/linen/items', allow('admin'), h(async (req, res) => {
  const b = rou.itemSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => rou.criarItem(db, req.ctx, b)));
}));
api.post('/linen/sectors', allow('admin'), h(async (req, res) => {
  const b = rou.setorSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => rou.criarSetor(db, req.ctx, b)));
}));
api.post('/linen/pars', allow('admin'), h(async (req, res) => {
  const b = rou.cotaSchema.parse(req.body);
  res.json(await tx(req, (db) => rou.definirCota(db, req.ctx, b)));
}));
api.post('/linen/stock-in', allow('admin'), h(async (req, res) => {
  const b = rou.entradaSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => rou.entrada(db, req.ctx, b)));
}));
api.get('/linen/sectors/:id/suggestion', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => rou.sugestao(db, id)));
}));
api.post('/linen/distribution', allow(...STAFF), h(async (req, res) => {
  const b = rou.distribuicaoSchema.parse(req.body);
  res.json(await tx(req, (db) => rou.distribuir(db, req.ctx, b)));
}));
api.post('/linen/collection', allow(...STAFF), h(async (req, res) => {
  const b = rou.coletaSchema.parse(req.body);
  res.json(await tx(req, (db) => rou.coletar(db, req.ctx, b)));
}));
api.post('/linen/write-off', allow(...STAFF), h(async (req, res) => {
  const b = rou.baixaSchema.parse(req.body);
  res.json(await tx(req, (db) => rou.baixar(db, req.ctx, b)));
}));
api.get('/linen/batches', allow(...STAFF), h(async (req, res) => {
  const q = z.object({ abertas: z.enum(['1', 'true']).optional() }).parse(req.query);
  res.json(await tx(req, (db) => rou.remessas(db, req.ctx, !!q.abertas)));
}));
api.post('/linen/batches', allow(...STAFF), h(async (req, res) => {
  const b = rou.remessaSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => rou.enviar(db, req.ctx, b)));
}));
api.post('/linen/batches/:id/return', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req); const b = rou.retornoSchema.parse(req.body);
  res.json(await tx(req, (db) => rou.receber(db, req.ctx, id, b)));
}));
api.post('/linen/batches/:id/close', allow('admin'), h(async (req, res) => {
  const id = uuidParam(req); const b = rou.encerrarSchema.parse(req.body);
  res.json(await tx(req, (db) => rou.encerrar(db, req.ctx, id, b)));
}));

// SAME: arquivo de prontuários físicos
api.get('/same', allow(...STAFF), h(async (req, res) => { res.json(await tx(req, (db) => same.painel(db, req.ctx))); }));
api.get('/same/patient', allow(...STAFF), h(async (req, res) => {
  const q = same.consultaSchema.parse(req.query);
  res.json(await tx(req, (db) => same.consultar(db, req.ctx, q)));
}));
api.post('/same/volumes', allow(...STAFF), h(async (req, res) => {
  const b = same.volumeSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => same.abrirVolume(db, req.ctx, b)));
}));
api.post('/same/volumes/:id/location', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req); const b = same.localSchema.parse(req.body);
  res.json(await tx(req, (db) => same.mudarLocal(db, req.ctx, id, b)));
}));
api.post('/same/volumes/:id/found', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req); const b = same.localizadoSchema.parse(req.body);
  res.json(await tx(req, (db) => same.localizado(db, req.ctx, id, b)));
}));
api.get('/same/loans', allow(...STAFF), h(async (req, res) => {
  const q = same.listaSchema.parse(req.query);
  res.json(await tx(req, (db) => same.listar(db, req.ctx, q)));
}));
api.post('/same/loans', allow(...STAFF), h(async (req, res) => {
  const b = same.pedidoSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => same.solicitar(db, req.ctx, b)));
}));
api.get('/same/pull-list', allow(...STAFF), h(async (req, res) => {
  const q = same.separacaoSchema.parse(req.query);
  res.json(await tx(req, (db) => same.separacao(db, req.ctx, q)));
}));
api.post('/same/pull-list', allow(...STAFF), h(async (req, res) => {
  const b = same.loteSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => same.pedirLote(db, req.ctx, b)));
}));
api.post('/same/loans/:id/deliver', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req); const b = same.entregaSchema.parse(req.body);
  res.json(await tx(req, (db) => same.entregar(db, req.ctx, id, b)));
}));
api.post('/same/loans/:id/return', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req); const b = same.devolucaoSchema.parse(req.body);
  res.json(await tx(req, (db) => same.devolver(db, req.ctx, id, b)));
}));
api.post('/same/loans/:id/cancel', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req); const b = same.motivoSchema.parse(req.body);
  res.json(await tx(req, (db) => same.cancelar(db, req.ctx, id, b)));
}));
api.post('/same/loans/:id/lost', allow('admin'), h(async (req, res) => {
  const id = uuidParam(req); const b = same.motivoSchema.parse(req.body);
  res.json(await tx(req, (db) => same.extravio(db, req.ctx, id, b)));
}));

// Tesouraria: caixa da recepção (turnos, recebimentos, sangria, fechamento cego e conferência)
const CAIXA = ['recepcao', 'faturamento'] as const;
api.get('/cash/registers', allow(...STAFF), h(async (req, res) => { res.json(await tx(req, (db) => tes.listarCaixas(db))); }));
api.post('/cash/registers', allow('admin'), h(async (req, res) => {
  const b = tes.caixaSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => tes.criarCaixa(db, req.ctx, b)));
}));
api.post('/cash/registers/:id/deactivate', allow('admin'), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => tes.desativarCaixa(db, req.ctx, id)));
}));
api.get('/cash', allow(...CAIXA), h(async (req, res) => {
  const q = tes.diaSchema.parse(req.query);
  res.json(await tx(req, (db) => tes.painel(db, req.ctx, q)));
}));
api.get('/cash/mine', allow(...CAIXA), h(async (req, res) => { res.json(await tx(req, (db) => tes.meuTurno(db, req.ctx))); }));
api.get('/cash/receivables', allow(...CAIXA), h(async (req, res) => { res.json(await tx(req, (db) => tes.aReceber(db))); }));
api.post('/cash/sessions', allow(...CAIXA), h(async (req, res) => {
  const b = tes.abrirSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => tes.abrir(db, req.ctx, b)));
}));
api.get('/cash/sessions/:id', allow(...CAIXA), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => tes.obterTurno(db, req.ctx, id)));
}));
api.post('/cash/sessions/:id/receive', allow(...CAIXA), h(async (req, res) => {
  const id = uuidParam(req); const b = tes.receberSchema.parse(req.body);
  res.json(await tx(req, (db) => tes.receber(db, req.ctx, id, b)));
}));
api.post('/cash/sessions/:id/withdrawal', allow(...CAIXA), h(async (req, res) => {
  const id = uuidParam(req); const b = tes.sangriaSchema.parse(req.body);
  res.json(await tx(req, (db) => tes.sangria(db, req.ctx, id, b)));
}));
api.post('/cash/sessions/:id/deposit', allow(...CAIXA), h(async (req, res) => {
  const id = uuidParam(req); const b = tes.suprimentoSchema.parse(req.body);
  res.json(await tx(req, (db) => tes.suprimento(db, req.ctx, id, b)));
}));
api.post('/cash/sessions/:id/close', allow(...CAIXA), h(async (req, res) => {
  const id = uuidParam(req); const b = tes.fecharSchema.parse(req.body);
  res.json(await tx(req, (db) => tes.fechar(db, req.ctx, id, b)));
}));
api.post('/cash/sessions/:id/review', allow('faturamento'), h(async (req, res) => {
  const id = uuidParam(req); const b = tes.conferirSchema.parse(req.body);
  res.json(await tx(req, (db) => tes.conferir(db, req.ctx, id, b)));
}));
api.post('/cash/movements/:id/reverse', allow(...CAIXA), h(async (req, res) => {
  const id = uuidParam(req); const b = tes.estornoSchema.parse(req.body);
  res.json(await tx(req, (db) => tes.estornar(db, req.ctx, id, b)));
}));

// SAC / Ouvidoria e pesquisa de satisfação
api.get('/ombudsman', allow(...STAFF), h(async (req, res) => {
  const q = ouv.listaSchema.parse(req.query);
  res.json(await tx(req, (db) => ouv.listar(db, req.ctx, q)));
}));
api.get('/ombudsman/dashboard', allow(...STAFF), h(async (req, res) => {
  const q = ouv.periodoSchema.parse(req.query);
  res.json(await tx(req, (db) => ouv.painel(db, req.ctx, q)));
}));
api.get('/ombudsman/nps', allow(...STAFF), h(async (req, res) => {
  const q = ouv.periodoSchema.parse(req.query);
  res.json(await tx(req, (db) => ouv.nps(db, req.ctx, q)));
}));
api.post('/ombudsman/surveys', allow(...STAFF), h(async (req, res) => {
  const b = ouv.pesquisaSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => ouv.registrarPesquisa(db, req.ctx, b)));
}));
api.post('/ombudsman/surveys/:id/case', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req); const b = ouv.daPesquisaSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => ouv.manifestacaoDaPesquisa(db, req.ctx, id, b)));
}));
api.post('/ombudsman', allow(...STAFF), h(async (req, res) => {
  const b = ouv.manifestacaoSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => ouv.registrar(db, req.ctx, b)));
}));
api.get('/ombudsman/:id', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => ouv.obter(db, req.ctx, id)));
}));
for (const [rota, schema, fn] of [
  ['forward', ouv.encaminharSchema, ouv.encaminhar], ['opinion', ouv.parecerSchema, ouv.parecer], ['answer', ouv.respostaSchema, ouv.responder],
  ['close', ouv.encerrarSchema, ouv.encerrar], ['reopen', ouv.reabrirSchema, ouv.reabrir],
] as const) {
  api.post(`/ombudsman/:id/${rota}`, allow(...STAFF), h(async (req, res) => {
    const id = uuidParam(req); const b = (schema as z.ZodTypeAny).parse(req.body);
    res.json(await tx(req, (db) => (fn as any)(db, req.ctx, id, b)));
  }));
}

// Visitas: visitantes e acompanhantes na portaria
api.get('/visits', allow(...STAFF), h(async (req, res) => { res.json(await tx(req, (db) => vis.painel(db, req.ctx))); }));
api.get('/visits/patient', allow(...STAFF), h(async (req, res) => {
  const q = vis.consultaSchema.parse(req.query);
  res.json(await tx(req, (db) => vis.consultar(db, req.ctx, q)));
}));
api.post('/visits', allow(...STAFF), h(async (req, res) => {
  const b = vis.entradaSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => vis.registrarEntrada(db, req.ctx, b)));
}));
api.post('/visits/exit', allow(...STAFF), h(async (req, res) => {
  const b = z.object({ cracha: z.string().trim().min(5).max(30) }).parse(req.body);
  res.json(await tx(req, (db) => vis.saidaPorCracha(db, req.ctx, b.cracha)));
}));
api.post('/visits/:id/exit', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => vis.registrarSaida(db, req.ctx, id)));
}));
api.post('/visits/restrictions', allow(...STAFF), h(async (req, res) => {
  const b = vis.restricaoSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => vis.restringir(db, req.ctx, b)));
}));
api.post('/visits/restrictions/:id/end', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req); const b = vis.encerrarRestricaoSchema.parse(req.body);
  res.json(await tx(req, (db) => vis.encerrarRestricao(db, req.ctx, id, b)));
}));

// Controle bancário: contas, extrato (OFX/CSV) e conciliação
api.get('/bank/accounts', allow('faturamento'), h(async (req, res) => { res.json(await tx(req, (db) => bco.listarContas(db, req.ctx))); }));
api.post('/bank/accounts', allow('admin'), h(async (req, res) => {
  const b = bco.contaSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => bco.incluirConta(db, req.ctx, b)));
}));
api.post('/bank/accounts/:id/deactivate', allow('admin'), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => bco.desativarConta(db, req.ctx, id)));
}));
api.get('/bank/accounts/:id/statement', allow('faturamento'), h(async (req, res) => {
  const id = uuidParam(req); const q = bco.extratoSchema.parse(req.query);
  res.json(await tx(req, (db) => bco.extrato(db, req.ctx, id, q)));
}));
api.post('/bank/accounts/:id/import', allow('faturamento'), h(async (req, res) => {
  const id = uuidParam(req); const b = bco.importSchema.parse(req.body);
  res.json(await tx(req, (db) => bco.importar(db, req.ctx, id, b)));
}));
api.post('/bank/accounts/:id/lines', allow('faturamento'), h(async (req, res) => {
  const id = uuidParam(req); const b = bco.lancamentoSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => bco.lancar(db, req.ctx, id, b)));
}));
api.post('/bank/accounts/:id/auto-match', allow('faturamento'), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => bco.automatico(db, req.ctx, id)));
}));
api.get('/bank/lines/:id/suggestions', allow('faturamento'), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => bco.sugestoes(db, req.ctx, id)));
}));
api.post('/bank/lines/:id/match', allow('faturamento'), h(async (req, res) => {
  const id = uuidParam(req); const b = bco.conciliacaoSchema.parse(req.body);
  res.json(await tx(req, (db) => bco.conciliar(db, req.ctx, id, b)));
}));
api.post('/bank/lines/:id/unmatch', allow('faturamento'), h(async (req, res) => {
  const id = uuidParam(req); const b = bco.desfazerSchema.parse(req.body);
  res.json(await tx(req, (db) => bco.desfazer(db, req.ctx, id, b)));
}));

// Patrimônio: bens, depreciação, transferência, baixa e inventário físico
api.get('/assets', allow('faturamento'), h(async (req, res) => {
  const q = pat.listaSchema.parse(req.query);
  res.json(await tx(req, (db) => pat.listar(db, req.ctx, q)));
}));
api.post('/assets', allow('faturamento'), h(async (req, res) => {
  const b = pat.bemSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => pat.incluir(db, req.ctx, b)));
}));
api.get('/assets/inventories', allow('faturamento'), h(async (req, res) => { res.json(await tx(req, (db) => pat.listarInventarios(db))); }));
api.post('/assets/inventories', allow('faturamento'), h(async (req, res) => { res.status(201).json(await tx(req, (db) => pat.abrirInventario(db, req.ctx))); }));
api.get('/assets/inventories/:id', allow('faturamento'), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => pat.obterInventario(db, req.ctx, id)));
}));
api.post('/assets/inventories/:id/counts', allow('faturamento'), h(async (req, res) => {
  const id = uuidParam(req); const b = pat.conferenciaSchema.parse(req.body);
  res.json(await tx(req, (db) => pat.conferir(db, req.ctx, id, b)));
}));
api.post('/assets/inventories/:id/close', allow('faturamento'), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => pat.encerrarInventario(db, req.ctx, id)));
}));
api.get('/assets/:id', allow('faturamento'), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => pat.obter(db, req.ctx, id)));
}));
api.post('/assets/:id/transfer', allow('faturamento'), h(async (req, res) => {
  const id = uuidParam(req); const b = pat.transferenciaSchema.parse(req.body);
  res.json(await tx(req, (db) => pat.transferir(db, req.ctx, id, b)));
}));
api.post('/assets/:id/dispose', allow('admin'), h(async (req, res) => {
  const id = uuidParam(req); const b = pat.baixaSchema.parse(req.body);
  res.json(await tx(req, (db) => pat.baixar(db, req.ctx, id, b)));
}));

// Orçamento anual por centro de custo: planejado x realizado
api.get('/budgets', allow('faturamento'), h(async (req, res) => {
  const q = orc.anoSchema.parse(req.query);
  res.json(await tx(req, (db) => orc.obter(db, req.ctx, q)));
}));
api.post('/budgets', allow('faturamento'), h(async (req, res) => {
  const b = orc.criarSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => orc.criar(db, req.ctx, b)));
}));
api.put('/budgets/:id/lines', allow('faturamento'), h(async (req, res) => {
  const id = uuidParam(req); const b = orc.linhaSchema.parse(req.body);
  res.json(await tx(req, (db) => orc.definirLinha(db, req.ctx, id, b)));
}));
api.post('/budgets/:id/approve', allow('admin'), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => orc.aprovar(db, req.ctx, id)));
}));
api.post('/budgets/:id/reopen', allow('admin'), h(async (req, res) => {
  const id = uuidParam(req); const b = orc.reabrirSchema.parse(req.body);
  res.json(await tx(req, (db) => orc.reabrir(db, req.ctx, id, b)));
}));

// Custos por absorção: centros de custo, rateio das contas a pagar, relatório mensal e custo por procedimento
api.get('/costs/centers', allow('faturamento'), h(async (req, res) => { res.json(await tx(req, (db) => cst.listarCentros(db))); }));
api.post('/costs/centers/default', allow('admin'), h(async (req, res) => { res.json(await tx(req, (db) => cst.carregarCentrosPadrao(db, req.ctx))); }));
api.post('/costs/centers', allow('admin'), h(async (req, res) => {
  const b = cst.centroSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => cst.incluirCentro(db, req.ctx, b)));
}));
api.post('/costs/centers/:id/deactivate', allow('admin'), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => cst.desativarCentro(db, req.ctx, id)));
}));
api.get('/costs/payables', allow('faturamento'), h(async (req, res) => {
  const q = cst.competenciaSchema.parse(req.query);
  res.json(await tx(req, (db) => cst.contasParaRatear(db, req.ctx, q)));
}));
api.post('/costs/payables/:id/allocation', allow('faturamento'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = cst.rateioSchema.parse(req.body);
  res.json(await tx(req, (db) => cst.ratear(db, req.ctx, id, b)));
}));
api.get('/costs/report', allow('faturamento'), h(async (req, res) => {
  const q = cst.competenciaSchema.parse(req.query);
  res.json(await tx(req, (db) => cst.relatorio(db, req.ctx, q)));
}));

// SOS / emergência interna: códigos, time de resposta rápida, cronologia da parada e carrinho de emergência
api.get('/sos', allow(...STAFF), h(async (req, res) => { res.json(await tx(req, (db) => sos.painelSos(db, req.ctx))); }));
api.get('/sos/calls/:id', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => sos.obterChamado(db, req.ctx, id)));
}));
api.post('/sos/calls', allow(...STAFF), h(async (req, res) => {
  const b = sos.acionamentoSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => sos.acionar(db, req.ctx, b)));
}));
api.post('/sos/calls/:id/arrival', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req);
  const b = sos.chegadaSchema.parse(req.body);
  res.json(await tx(req, (db) => sos.chegada(db, req.ctx, id, b)));
}));
api.post('/sos/calls/:id/events', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req);
  const b = sos.eventoSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => sos.registrarEvento(db, req.ctx, id, b)));
}));
api.post('/sos/calls/:id/close', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req);
  const b = sos.encerramentoSchema.parse(req.body);
  res.json(await tx(req, (db) => sos.encerrar(db, req.ctx, id, b)));
}));
api.post('/sos/cart-checks', allow(...STAFF), h(async (req, res) => {
  const b = sos.carrinhoSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => sos.checarCarrinho(db, req.ctx, b)));
}));

// Prontuário eletrônico: resumo, alergias, problemas (CID-10), evoluções assinadas com adendo e linha do tempo
api.get('/records', allow(...STAFF), h(async (req, res) => {
  const q = z.object({ prontuario: z.string().trim().min(1).max(40) }).parse(req.query);
  res.json(await tx(req, (db) => pep.resumo(db, req.ctx, q)));
}));
api.get('/records/timeline', allow(...STAFF), h(async (req, res) => {
  const q = pep.linhaDoTempoSchema.parse(req.query);
  res.json(await tx(req, (db) => pep.linhaDoTempo(db, req.ctx, q)));
}));
api.post('/records/allergies', allow(...STAFF), h(async (req, res) => {
  const b = pep.alergiaSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => pep.registrarAlergia(db, req.ctx, b)));
}));
api.post('/records/allergies/:id/inactivate', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req);
  const b = pep.inativarAlergiaSchema.parse(req.body);
  res.json(await tx(req, (db) => pep.inativarAlergia(db, req.ctx, id, b)));
}));
api.post('/records/no-known-allergies', allow(...STAFF), h(async (req, res) => {
  const b = pep.negaAlergiaSchema.parse(req.body);
  res.json(await tx(req, (db) => pep.negarAlergias(db, req.ctx, b)));
}));
api.post('/records/problems', allow(...STAFF), h(async (req, res) => {
  const b = pep.problemaSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => pep.registrarProblema(db, req.ctx, b)));
}));
api.post('/records/problems/:id/resolve', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req);
  const b = pep.resolverProblemaSchema.parse(req.body);
  res.json(await tx(req, (db) => pep.resolverProblema(db, req.ctx, id, b)));
}));
api.post('/records/notes', allow(...STAFF), h(async (req, res) => {
  const b = pep.evolucaoSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => pep.evoluir(db, req.ctx, b)));
}));
api.post('/records/notes/:id/addendum', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req);
  const b = pep.adendoSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => pep.adendo(db, req.ctx, id, b)));
}));

// Nutrição: avaliação com NRS 2002 e caquexia, metas de energia e proteína, prescrição dietética
api.get('/nutrition', allow(...STAFF), h(async (req, res) => { res.json(await tx(req, (db) => nut.painelNutricao(db, req.ctx))); }));
api.post('/nutrition/assessments', allow(...STAFF), h(async (req, res) => {
  const b = nut.avaliacaoSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => nut.avaliar(db, req.ctx, b)));
}));
api.post('/nutrition/diets', allow(...STAFF), h(async (req, res) => {
  const b = nut.dietaSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => nut.prescreverDieta(db, req.ctx, b)));
}));
api.post('/nutrition/diets/:id/suspend', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req);
  const b = nut.suspensaoDietaSchema.parse(req.body);
  res.json(await tx(req, (db) => nut.suspenderDieta(db, req.ctx, id, b)));
}));
api.get('/nutrition/patient', allow(...STAFF), h(async (req, res) => {
  const q = z.object({ prontuario: z.string().trim().min(1).max(40) }).parse(req.query);
  res.json(await tx(req, (db) => nut.historico(db, req.ctx, q)));
}));

// Imunização: catálogo e lotes, aplicação com bloqueio de vacina viva em quimioterapia, carteira e rede de frio
api.get('/immunization', allow(...STAFF), h(async (req, res) => { res.json(await tx(req, (db) => imu.painelImunizacao(db, req.ctx))); }));
api.post('/immunization/vaccines/default', allow('admin'), h(async (req, res) => { res.json(await tx(req, (db) => imu.carregarVacinasPadrao(db, req.ctx))); }));
api.post('/immunization/vaccines', allow('admin'), h(async (req, res) => {
  const b = imu.vacinaSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => imu.incluirVacina(db, req.ctx, b)));
}));
api.post('/immunization/lots', allow('farmacia'), h(async (req, res) => {
  const b = imu.loteSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => imu.receberLote(db, req.ctx, b)));
}));
api.post('/immunization/lots/:id/discard', allow('farmacia'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = imu.descarteLoteSchema.parse(req.body);
  res.json(await tx(req, (db) => imu.descartarLote(db, req.ctx, id, b)));
}));
api.post('/immunization/applications', allow(...STAFF), h(async (req, res) => {
  const b = imu.aplicacaoSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => imu.aplicar(db, req.ctx, b)));
}));
api.get('/immunization/card', allow(...STAFF), h(async (req, res) => {
  const q = z.object({ prontuario: z.string().trim().min(1).max(40) }).parse(req.query);
  res.json(await tx(req, (db) => imu.carteira(db, req.ctx, q)));
}));
api.post('/immunization/cold-chain', allow(...STAFF), h(async (req, res) => {
  const b = imu.temperaturaSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => imu.registrarTemperatura(db, req.ctx, b)));
}));

// CCIH: liberação de antimicrobiano com revisão no 3º dia, vigilância de IRAS e precauções de isolamento
api.get('/ccih', allow(...STAFF), h(async (req, res) => { res.json(await tx(req, (db) => ccih.painelCcih(db, req.ctx))); }));
api.post('/ccih/antimicrobials', allow(...STAFF), h(async (req, res) => {
  const b = ccih.atbSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => ccih.solicitarAtb(db, req.ctx, b)));
}));
api.post('/ccih/antimicrobials/:id/decide', allow('admin'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = ccih.decisaoAtbSchema.parse(req.body);
  res.json(await tx(req, (db) => ccih.decidirAtb(db, req.ctx, id, b)));
}));
api.post('/ccih/antimicrobials/:id/review', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req);
  const b = ccih.revisaoAtbSchema.parse(req.body);
  res.json(await tx(req, (db) => ccih.revisarAtb(db, req.ctx, id, b)));
}));
api.post('/ccih/antimicrobials/:id/end', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req);
  const b = ccih.fimAtbSchema.parse(req.body);
  res.json(await tx(req, (db) => ccih.encerrarAtb(db, req.ctx, id, b)));
}));
api.post('/ccih/infections', allow(...STAFF), h(async (req, res) => {
  const b = ccih.irasSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => ccih.notificarIras(db, req.ctx, b)));
}));
api.post('/ccih/infections/:id/close', allow('admin'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = ccih.fechamentoIrasSchema.parse(req.body);
  res.json(await tx(req, (db) => ccih.fecharIras(db, req.ctx, id, b)));
}));
api.post('/ccih/precautions', allow(...STAFF), h(async (req, res) => {
  const b = ccih.precaucaoSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => ccih.iniciarPrecaucao(db, req.ctx, b)));
}));
api.post('/ccih/precautions/:id/end', allow('admin'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = ccih.fimPrecaucaoSchema.parse(req.body);
  res.json(await tx(req, (db) => ccih.encerrarPrecaucao(db, req.ctx, id, b)));
}));

// Laboratório: catálogo de analitos, pedido, coleta, resultados, valor crítico comunicado e liberação por outra pessoa
api.get('/lab', allow(...STAFF), h(async (req, res) => {
  const q = lab.painelLabSchema.parse(req.query);
  res.json(await tx(req, (db) => lab.painelLaboratorio(db, req.ctx, q)));
}));
api.get('/lab/analytes', allow(...STAFF), h(async (req, res) => { res.json(await tx(req, (db) => lab.listarAnalitos(db))); }));
api.post('/lab/analytes/default', allow('admin'), h(async (req, res) => { res.json(await tx(req, (db) => lab.carregarPadrao(db, req.ctx))); }));
api.post('/lab/analytes', allow('admin'), h(async (req, res) => {
  const b = lab.analitoSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => lab.incluirAnalito(db, req.ctx, b)));
}));
api.patch('/lab/analytes/:id', allow('admin'), h(async (req, res) => {
  const id = uuidParam(req);
  const b = lab.analitoUpdateSchema.parse(req.body);
  res.json(await tx(req, (db) => lab.atualizarAnalito(db, req.ctx, id, b)));
}));
api.post('/lab/orders', allow(...STAFF), h(async (req, res) => {
  const b = lab.pedidoSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => lab.solicitar(db, req.ctx, b)));
}));
api.get('/lab/orders/:id', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => lab.obterPedido(db, req.ctx, id)));
}));
api.post('/lab/orders/:id/collect', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => lab.coletar(db, req.ctx, id)));
}));
api.post('/lab/orders/:id/results', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req);
  const b = lab.resultadosSchema.parse(req.body);
  res.json(await tx(req, (db) => lab.lancarResultados(db, req.ctx, id, b)));
}));
api.post('/lab/orders/:id/release', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => lab.liberar(db, req.ctx, id)));
}));
api.post('/lab/orders/:id/cancel', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req);
  const b = lab.cancelamentoLabSchema.parse(req.body);
  res.json(await tx(req, (db) => lab.cancelarPedido(db, req.ctx, id, b)));
}));
api.post('/lab/results/:id/communicate', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req);
  const b = lab.comunicacaoSchema.parse(req.body);
  res.json(await tx(req, (db) => lab.comunicarCritico(db, req.ctx, id, b)));
}));

// Enfermagem na central de infusão: sinais vitais, checagem à beira do leito com dupla conferência, reações e extravasamento
api.get('/nursing', allow(...STAFF), h(async (req, res) => {
  const q = painelEnfSchema.parse(req.query);
  res.json(await tx(req, (db) => painelEnfermagem(db, req.ctx, q)));
}));
api.post('/nursing/vital-signs', allow(...STAFF), h(async (req, res) => {
  const b = sinaisSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => registrarSinais(db, req.ctx, b)));
}));
api.post('/nursing/administrations', allow(...STAFF), h(async (req, res) => {
  const b = administracaoSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => iniciarAdministracao(db, req.ctx, b)));
}));
api.post('/nursing/administrations/:id/finish', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req);
  const b = fimAdmSchema.parse(req.body ?? {});
  res.json(await tx(req, (db) => concluirAdministracao(db, req.ctx, id, b)));
}));
api.post('/nursing/administrations/:id/interrupt', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req);
  const b = interrupcaoSchema.parse(req.body);
  res.json(await tx(req, (db) => interromperAdministracao(db, req.ctx, id, b)));
}));
api.post('/nursing/reactions', allow(...STAFF), h(async (req, res) => {
  const b = reacaoSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => registrarReacao(db, req.ctx, b)));
}));

// Pronto-atendimento oncológico: chegada, classificação de risco, alerta de neutropenia febril/sepse, atendimento e desfecho
api.get('/emergency', allow(...STAFF), h(async (req, res) => {
  const q = listaPaSchema.parse(req.query);
  res.json(await tx(req, (db) => painelPa(db, req.ctx, q)));
}));
api.post('/emergency', allow(...STAFF), h(async (req, res) => {
  const b = chegadaSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => registrarChegada(db, req.ctx, b)));
}));
api.get('/emergency/:id', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => obterPassagem(db, req.ctx, id)));
}));
api.post('/emergency/:id/triage', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req); const b = triagemSchema.parse(req.body);
  res.json(await tx(req, (db) => triar(db, req.ctx, id, b)));
}));
api.post('/emergency/:id/call', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req); const b = chamadaSchema.parse(req.body ?? {});
  res.json(await tx(req, (db) => chamarPaciente(db, req.ctx, id, b)));
}));
api.post('/emergency/:id/antibiotic', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => registrarAntibiotico(db, req.ctx, id)));
}));
api.post('/emergency/:id/observation', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => colocarEmObservacao(db, req.ctx, id)));
}));
api.post('/emergency/:id/outcome', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req); const b = desfechoSchema.parse(req.body);
  res.json(await tx(req, (db) => registrarDesfecho(db, req.ctx, id, b)));
}));
api.post('/emergency/:id/evasion', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req); const b = evasaoSchema.parse(req.body ?? {});
  res.json(await tx(req, (db) => registrarEvasao(db, req.ctx, id, b)));
}));

// Agência transfusional: bolsas, solicitação com tipagem, reserva com prova cruzada, transfusão e reação (hemovigilância)
api.get('/blood-bank', allow(...STAFF), h(async (req, res) => { res.json(await tx(req, (db) => painelAgencia(db, req.ctx))); }));
api.post('/blood-bank/units', allow(...STAFF), h(async (req, res) => {
  const b = bolsaSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => receberBolsa(db, req.ctx, b)));
}));
api.post('/blood-bank/units/:id/discard', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req); const b = descarteSchema.parse(req.body);
  res.json(await tx(req, (db) => descartarBolsa(db, req.ctx, id, b)));
}));
api.post('/blood-bank/requests', allow(...STAFF), h(async (req, res) => {
  const b = solicitacaoSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => solicitarTransfusao(db, req.ctx, b)));
}));
api.get('/blood-bank/requests/:id', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => obterSolicitacao(db, req.ctx, id)));
}));
api.post('/blood-bank/requests/:id/reserve', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req); const b = reservaSchema.parse(req.body);
  res.json(await tx(req, (db) => reservarBolsas(db, req.ctx, id, b)));
}));
api.post('/blood-bank/requests/:id/cancel', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req); const b = cancelamentoStSchema.parse(req.body);
  res.json(await tx(req, (db) => cancelarSolicitacao(db, req.ctx, id, b)));
}));
api.post('/blood-bank/transfusions/:id/start', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req); const b = inicioSchema.parse(req.body);
  res.json(await tx(req, (db) => iniciarTransfusao(db, req.ctx, id, b)));
}));
api.post('/blood-bank/transfusions/:id/finish', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req); const b = fimSchema.parse(req.body);
  res.json(await tx(req, (db) => finalizarTransfusao(db, req.ctx, id, b)));
}));
api.post('/blood-bank/transfusions/:id/return', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req); const b = devolucaoSchema.parse(req.body);
  res.json(await tx(req, (db) => devolverBolsa(db, req.ctx, id, b)));
}));

// Anatomia patológica: coleta → laboratório → laudo → comunicação; prazos de 30 dias (laudo) e 60 dias (tratamento)
api.get('/pathology', allow(...STAFF), h(async (req, res) => {
  const q = listaApSchema.parse(req.query);
  res.json(await tx(req, (db) => painelAp(db, req.ctx, q)));
}));
api.post('/pathology', allow(...STAFF), h(async (req, res) => {
  const b = coletaSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => registrarColeta(db, req.ctx, b)));
}));
api.get('/pathology/:id', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => obterExameAp(db, req.ctx, id)));
}));
api.post('/pathology/:id/send', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req); const b = envioSchema.parse(req.body ?? {});
  res.json(await tx(req, (db) => enviarAoLaboratorio(db, req.ctx, id, b)));
}));
api.post('/pathology/:id/result', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req); const b = resultadoApSchema.parse(req.body);
  res.json(await tx(req, (db) => registrarResultadoAp(db, req.ctx, id, b)));
}));
api.post('/pathology/:id/communicate', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req); const b = comunicacaoSchema.parse(req.body);
  res.json(await tx(req, (db) => comunicarResultado(db, req.ctx, id, b)));
}));
api.post('/pathology/:id/treatment', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req); const b = tratamentoSchema.parse(req.body);
  res.json(await tx(req, (db) => informarInicioTratamento(db, req.ctx, id, b)));
}));
api.post('/pathology/:id/cancel', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req); const b = cancelamentoApSchema.parse(req.body);
  res.json(await tx(req, (db) => cancelarExameAp(db, req.ctx, id, b)));
}));

// Higienização: terminal (alta) e concorrente (rotina), com checklist; leito com terminal aberta não interna
api.get('/cleaning', allow(...STAFF), h(async (req, res) => {
  const q = listaLimpezaSchema.parse(req.query);
  res.json(await tx(req, (db) => listarLimpezas(db, req.ctx, q)));
}));
api.post('/cleaning', allow(...STAFF), h(async (req, res) => {
  const b = pedirLimpezaSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => pedirLimpeza(db, req.ctx, b)));
}));
api.post('/cleaning/routine', allow(...STAFF), h(async (req, res) => {
  res.json(await tx(req, (db) => gerarRotina(db, req.ctx)));
}));
api.post('/cleaning/:id/start', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => iniciarLimpeza(db, req.ctx, id)));
}));
api.post('/cleaning/:id/finish', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req); const b = concluirLimpezaSchema.parse(req.body);
  res.json(await tx(req, (db) => concluirLimpeza(db, req.ctx, id, b)));
}));
api.post('/cleaning/:id/cancel', allow('admin'), h(async (req, res) => {
  const id = uuidParam(req); const b = cancelarLimpezaSchema.parse(req.body);
  res.json(await tx(req, (db) => cancelarLimpeza(db, req.ctx, id, b)));
}));

// Segurança do paciente: a equipe notifica; o núcleo de segurança (admin) analisa, planeja ações, notifica a ANVISA e conclui
api.get('/safety-events', allow(...STAFF), h(async (req, res) => {
  const q = listaEventosSchema.parse(req.query);
  res.json(await tx(req, (db) => listarEventos(db, req.ctx, q)));
}));
api.post('/safety-events', allow(...STAFF), h(async (req, res) => {
  const b = notificarSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => notificarEvento(db, req.ctx, b)));
}));
api.get('/safety-events/:id', allow(...STAFF), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => obterEvento(db, req.ctx, id)));
}));
api.post('/safety-events/:id/analysis', allow('admin'), h(async (req, res) => {
  const id = uuidParam(req); const b = analiseSchema.parse(req.body);
  res.json(await tx(req, (db) => analisarEvento(db, req.ctx, id, b)));
}));
api.post('/safety-events/:id/notivisa', allow('admin'), h(async (req, res) => {
  const id = uuidParam(req); const b = notivisaSchema.parse(req.body);
  res.json(await tx(req, (db) => registrarNotivisa(db, req.ctx, id, b)));
}));
api.post('/safety-events/:id/actions', allow('admin'), h(async (req, res) => {
  const id = uuidParam(req); const b = acaoSchema.parse(req.body);
  res.status(201).json(await tx(req, (db) => criarAcao(db, req.ctx, id, b)));
}));
api.post('/safety-actions/:id/finish', allow('admin'), h(async (req, res) => {
  const id = uuidParam(req); const b = acaoFimSchema.parse(req.body);
  res.json(await tx(req, (db) => encerrarAcao(db, req.ctx, id, b)));
}));
api.post('/safety-events/:id/close', allow('admin'), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => concluirEvento(db, req.ctx, id)));
}));
api.post('/safety-events/:id/discard', allow('admin'), h(async (req, res) => {
  const id = uuidParam(req); const b = descartarSchema.parse(req.body);
  res.json(await tx(req, (db) => descartarEvento(db, req.ctx, id, b)));
}));

// Auditoria de contas: conferência das contas de convênio realizadas antes do envio à operadora
api.get('/account-audits', allow('faturamento'), h(async (req, res) => {
  const q = listaAuditoriaSchema.parse(req.query);
  res.json(await tx(req, (db) => listarContas(db, req.ctx, q)));
}));
api.get('/account-audits/:id', allow('faturamento'), h(async (req, res) => {
  const id = uuidParam(req);
  res.json(await tx(req, (db) => obterConta(db, req.ctx, id)));
}));
api.post('/account-audits/:id', allow('faturamento'), h(async (req, res) => {
  const id = uuidParam(req); const b = auditarSchema.parse(req.body);
  res.json(await tx(req, (db) => auditarConta(db, req.ctx, id, b)));
}));
api.patch('/account-audits/:id/guide', allow('faturamento'), h(async (req, res) => {
  const id = uuidParam(req); const b = guiaSchema.parse(req.body);
  res.json(await tx(req, (db) => corrigirGuia(db, req.ctx, id, b)));
}));

// Fluxo de caixa (financeiro): realizado, previsto e atrasado no período
api.get('/cash-flow', allow('faturamento'), h(async (req, res) => {
  const q = fluxoSchema.parse(req.query);
  res.json(await tx(req, (db) => fluxoDeCaixa(db, req.ctx, q)));
}));

api.get('/webhooks/outbox', allow('admin'), h(async (req, res) => {
  res.json(await tx(req, async (db) => ({ eventos: (await db.query(
    `SELECT o.id, o.event_id, o.event_type, o.status, o.attempts, o.last_error, o.created_at, o.sent_at, s.url
       FROM webhook_outbox o JOIN webhook_subscriptions s ON s.id = o.subscription_id ORDER BY o.id DESC LIMIT 100`)).rows })));
}));
