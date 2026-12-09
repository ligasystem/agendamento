/**
 * Importa (ou atualiza) o cadastro de um hospital a partir de um arquivo YAML.
 *
 *   npm run tenant:import -- cadastro/meu-hospital.yaml --simular   → valida e testa no banco, sem gravar
 *   npm run tenant:import -- cadastro/meu-hospital.yaml             → grava
 *
 * - Pode rodar quantas vezes quiser: cada item é localizado pelo código (ou nome) e atualizado.
 * - Nada é apagado. Agendas que saíram do arquivo são DESATIVADAS (o arquivo manda na grade).
 * - Estoque: o saldo inicial só entra na primeira carga do item (sem movimentação); depois o saldo é do sistema.
 * - Itens por procedimento/protocolo são acrescentados ou atualizados; os que saíram do arquivo são só listados.
 * - Tudo numa transação: se algo falhar, nada é gravado.
 * - Usa WORKER_DATABASE_URL do .env (criar o tenant exige atravessar a RLS de tenants).
 * - Modelo comentado: cadastro/exemplo.yaml. Arquivos reais em cadastro/ ficam fora do Git.
 */
import fs from 'node:fs';
import pg from 'pg';
import YAML from 'yaml';
import { z } from 'zod';

// ------------------------------------------------------------------ esquema do arquivo
const txt = z.string().trim().min(1);
const opt = txt.optional().nullable();
const codigo = z.string().trim().regex(/^[A-Za-z0-9_.\-]+$/, 'use só letras, números, ponto, hífen ou _');
const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'use HH:MM, ex.: 08:00');
const minutos = z.number().int().min(0);
const DIAS = { seg: 1, ter: 2, qua: 3, qui: 4, sex: 5, sab: 6, dom: 7 } as const;
type Dia = keyof typeof DIAS;

const ROOM_KIND = ['consultorio', 'sala_exame', 'sala_cirurgica', 'infusao', 'rpa', 'laboratorio'] as const;
const BED_KIND = ['enfermaria', 'apartamento', 'uti'] as const;
const TIPO = ['consulta', 'exame', 'cirurgia', 'medicacao'] as const;
const SUBTIPO = ['primeira_consulta', 'retorno', 'parecer', 'encaixe', 'exame', 'cirurgia', 'infusao'] as const;
const PROF = ['medico', 'enfermeiro', 'farmaceutico', 'nutricionista', 'psicologo', 'anestesista'] as const;
const CATEGORIA = ['medicamento', 'quimioterapico', 'contraste', 'radiofarmaco', 'insumo', 'opme', 'kit'] as const;
const dia = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'use AAAA-MM-DD');
const quantidade = z.number().positive();
const Consumo = z.array(z.object({ item: codigo, quantidade, critico: z.boolean().default(true) }).strict()).optional();

const Arquivo = z.object({
  hospital: z.object({
    slug: z.string().regex(/^[a-z0-9-]{3,40}$/, 'só minúsculas, números e hífen (3 a 40)'),
    nome: txt,
    cnpj: z.string().regex(/^\d{14}$/, '14 dígitos, sem pontuação').optional().nullable(),
    fuso: txt.default('America/Sao_Paulo'),
    regras: z.object({
      antecedencia_minima_bot_horas: minutos.optional(),
      cancelamento_minimo_bot_horas: minutos.optional(),
      bot_pode_cadastrar_paciente: z.boolean().optional(),
      bloquear_com_pendencia_financeira: z.boolean().optional(),
      politica_estoque: z.enum(['block', 'alert']).optional(),
      lembretes_horas: z.array(z.number().int().positive()).optional(),
    }).strict().optional(),
  }).strict(),
  especialidades: z.array(z.object({ codigo, nome: txt }).strict()).default([]),
  profissionais: z.array(z.object({
    nome: txt, tipo: z.enum(PROF).default('medico'), conselho: opt, especialidade: codigo.optional().nullable(),
    ativo: z.boolean().default(true),
  }).strict()).default([]),
  salas: z.array(z.object({
    nome: txt, tipo: z.enum(ROOM_KIND), andar: opt, ativo: z.boolean().default(true),
    equipamentos: z.array(z.object({ nome: txt, modalidade: txt }).strict()).default([]),
    poltronas: z.array(codigo).default([]),
    leitos_infusao: z.array(codigo).default([]),
  }).strict()).default([]),
  leitos: z.array(z.object({ codigo, tipo: z.enum(BED_KIND), unidade: opt }).strict()).default([]),
  convenios: z.array(z.object({
    nome: txt, tipo: z.enum(['convenio', 'particular', 'sus']).default('convenio'),
    ans: z.union([z.string(), z.number()]).transform(String).optional().nullable(),
    planos: z.array(txt).default([]),
    cobertura: z.array(z.object({
      procedimentos: z.union([z.literal('todos'), z.array(codigo)]),
      plano: opt,
      coberto: z.boolean().default(true),
      exige_autorizacao: z.boolean().default(false),
      prazo_autorizacao_dias: minutos.default(0),
      coparticipacao: z.number().min(0).default(0),
      valor_negociado: z.number().min(0).optional().nullable(),
      obs: opt,
    }).strict()).default([]),
  }).strict()).default([]),
  fornecedores: z.array(z.object({
    nome: txt, cnpj: z.string().regex(/^\d{14}$/, '14 dígitos, sem pontuação').optional().nullable(),
    email: z.string().email().optional().nullable(), telefone: opt, ativo: z.boolean().default(true),
  }).strict()).default([]),
  estoque: z.array(z.object({
    codigo, nome: txt, categoria: z.enum(CATEGORIA), unidade: txt.default('un'),
    estoque_minimo: z.number().min(0).default(0), ativo: z.boolean().default(true),
    saldo_inicial: z.number().min(0).optional().nullable(), lote: opt, validade: dia.optional().nullable(),
  }).strict()).default([]),
  preparos: z.array(z.object({
    codigo, titulo: txt, jejum_horas: minutos.optional().nullable(), suspender_medicacoes: opt,
    contraste: z.boolean().default(false), acompanhante: z.boolean().default(false),
    instrucoes: txt, whatsapp: txt,
  }).strict()).default([]),
  procedimentos: z.array(z.object({
    codigo, nome: txt, tipo: z.enum(TIPO), subtipo: z.enum(SUBTIPO),
    modalidade: opt, especialidade: codigo.optional().nullable(),
    duracao_min: z.number().int().positive(), intervalo_min: minutos.default(0),
    tipo_sala: z.enum(ROOM_KIND), preparo: codigo.optional().nullable(),
    bot_pode_agendar: z.boolean().default(true), validacao_farmaceutica: z.boolean().default(false),
    rpa_min: minutos.default(0), leito_pos_op: z.enum(BED_KIND).optional().nullable(), dias_pos_op: minutos.default(0),
    preco_particular: z.number().min(0).default(0), ativo: z.boolean().default(true),
    itens: Consumo,
  }).strict()).default([]),
  protocolos: z.array(z.object({
    codigo, nome: txt, procedimento: codigo,
    pre_medicacao_min: minutos.default(0), infusao_min: z.number().int().positive(), observacao_min: minutos.default(0),
    exige_leito: z.boolean().default(false),
    itens: Consumo,
  }).strict()).default([]),
  agendas: z.array(z.object({
    nome: txt, tipo: z.enum(TIPO),
    profissional: opt, especialidade: codigo.optional().nullable(),
    sala: txt, equipamento: opt, procedimentos: z.array(codigo).optional().nullable(),
    dias: z.array(z.enum(Object.keys(DIAS) as [Dia, ...Dia[]])).min(1),
    inicio: hhmm, fim: hhmm, intervalo_min: z.number().int().positive(),
    bot: z.boolean().default(true),
    valido_de: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), valido_ate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().nullable(),
  }).strict()).default([]),
}).strict();
type Cadastro = z.infer<typeof Arquivo>;

// ------------------------------------------------------------------ leitura e checagem cruzada
const args = process.argv.slice(2);
const simular = args.includes('--simular');
const file = args.find((a) => !a.startsWith('--'));
if (!file) {
  console.error('Uso: npm run tenant:import -- cadastro/<arquivo>.yaml [--simular]');
  process.exit(1);
}

let data: Cadastro;
try {
  const parsed = Arquivo.safeParse(YAML.parse(fs.readFileSync(file, 'utf8')));
  if (!parsed.success) {
    console.error(`\n✖ O arquivo ${file} tem problemas:\n`);
    for (const i of parsed.error.issues) console.error(`  • ${i.path.join(' → ') || '(raiz)'}: ${i.message}`);
    process.exit(1);
  }
  data = parsed.data;
} catch (e) {
  console.error(`\n✖ Não consegui ler ${file}: ${(e as Error).message}`);
  process.exit(1);
}

const erros: string[] = [];
const dup = (lista: string[], oque: string) => {
  const vistos = new Set<string>();
  for (const x of lista) { if (vistos.has(x.toLowerCase())) erros.push(`${oque} repetido: "${x}"`); vistos.add(x.toLowerCase()); }
};
try { new Intl.DateTimeFormat('pt-BR', { timeZone: data.hospital.fuso }); } catch { erros.push(`fuso inválido: "${data.hospital.fuso}"`); }
dup(data.especialidades.map((e) => e.codigo), 'código de especialidade');
dup(data.profissionais.map((p) => p.nome), 'nome de profissional');
dup(data.salas.map((s) => s.nome), 'nome de sala');
dup(data.salas.flatMap((s) => s.equipamentos.map((e) => e.nome)), 'nome de equipamento');
dup(data.leitos.map((l) => l.codigo), 'código de leito');
dup(data.convenios.map((c) => c.nome), 'nome de convênio');
dup(data.preparos.map((p) => p.codigo), 'código de preparo');
dup(data.fornecedores.map((f) => f.nome), 'nome de fornecedor');
dup(data.fornecedores.flatMap((f) => (f.cnpj ? [f.cnpj] : [])), 'CNPJ de fornecedor');
dup(data.estoque.map((i) => i.codigo), 'código de item de estoque');
for (const p of [...data.procedimentos, ...data.protocolos]) dup((p.itens ?? []).map((i) => i.item), `item no consumo de ${p.codigo}`);
dup(data.procedimentos.map((p) => p.codigo), 'código de procedimento');
dup(data.protocolos.map((p) => p.codigo), 'código de protocolo');
dup(data.agendas.map((a) => a.nome), 'nome de agenda');

const esp = new Set(data.especialidades.map((e) => e.codigo));
const prep = new Set(data.preparos.map((p) => p.codigo));
const procs = new Map(data.procedimentos.map((p) => [p.codigo, p]));
const profs = new Set(data.profissionais.map((p) => p.nome));
const salas = new Map(data.salas.map((s) => [s.nome, s]));
const modalidades = new Set(data.salas.flatMap((s) => s.equipamentos.map((e) => e.modalidade)));
const precisa = (ok: boolean, msg: string) => { if (!ok) erros.push(msg); };

for (const p of data.profissionais) if (p.especialidade) precisa(esp.has(p.especialidade), `profissional "${p.nome}": especialidade "${p.especialidade}" não está em especialidades`);
for (const p of data.procedimentos) {
  if (p.especialidade) precisa(esp.has(p.especialidade), `procedimento ${p.codigo}: especialidade "${p.especialidade}" não está em especialidades`);
  if (p.preparo) precisa(prep.has(p.preparo), `procedimento ${p.codigo}: preparo "${p.preparo}" não está em preparos`);
  if (p.tipo === 'exame') precisa(!!p.modalidade, `procedimento ${p.codigo}: exame precisa de "modalidade" (igual à de um equipamento)`);
  if (p.modalidade) precisa(modalidades.has(p.modalidade), `procedimento ${p.codigo}: nenhum equipamento tem a modalidade "${p.modalidade}"`);
}
for (const p of data.protocolos) {
  const pr = procs.get(p.procedimento);
  precisa(!!pr, `protocolo ${p.codigo}: procedimento "${p.procedimento}" não está em procedimentos`);
  if (pr) precisa(pr.tipo === 'medicacao', `protocolo ${p.codigo}: o procedimento ${p.procedimento} precisa ser do tipo medicacao`);
}
for (const i of data.estoque) {
  if ((i.lote || i.validade) && i.saldo_inicial == null) erros.push(`estoque ${i.codigo}: lote e validade acompanham o saldo_inicial`);
}
for (const p of data.procedimentos) if (p.itens && p.tipo === 'consulta') erros.push(`procedimento ${p.codigo}: consulta não consome itens de estoque`);
for (const c of data.convenios) for (const r of c.cobertura) {
  if (r.plano) precisa(c.planos.includes(r.plano), `convênio "${c.nome}": plano "${r.plano}" da cobertura não está em planos`);
  if (r.procedimentos !== 'todos') for (const code of r.procedimentos) precisa(procs.has(code), `convênio "${c.nome}": procedimento "${code}" da cobertura não existe`);
}
for (const a of data.agendas) {
  const s = salas.get(a.sala);
  precisa(!!s, `agenda "${a.nome}": sala "${a.sala}" não está em salas`);
  if (a.profissional) precisa(profs.has(a.profissional), `agenda "${a.nome}": profissional "${a.profissional}" não está em profissionais`);
  if (a.especialidade) precisa(esp.has(a.especialidade), `agenda "${a.nome}": especialidade "${a.especialidade}" não está em especialidades`);
  if (a.equipamento) precisa(!!s?.equipamentos.some((e) => e.nome === a.equipamento), `agenda "${a.nome}": equipamento "${a.equipamento}" não fica na sala "${a.sala}"`);
  precisa(a.fim > a.inicio, `agenda "${a.nome}": fim (${a.fim}) precisa ser depois do início (${a.inicio})`);
  for (const code of a.procedimentos ?? []) {
    const pr = procs.get(code);
    precisa(!!pr, `agenda "${a.nome}": procedimento "${code}" não existe`);
    if (pr) precisa(pr.tipo === a.tipo, `agenda "${a.nome}" é de ${a.tipo}, mas o procedimento ${code} é de ${pr.tipo}`);
    if (pr && s) precisa(pr.tipo_sala === s.tipo, `agenda "${a.nome}": ${code} pede sala "${pr.tipo_sala}", mas "${a.sala}" é "${s.tipo}"`);
  }
}
if (erros.length) {
  console.error(`\n✖ ${erros.length} problema(s) no arquivo ${file}:\n`);
  for (const e of erros) console.error(`  • ${e}`);
  process.exit(1);
}

// ------------------------------------------------------------------ gravação
if (!process.env.WORKER_DATABASE_URL) {
  console.error('WORKER_DATABASE_URL não definido. Rode na pasta do projeto, onde está o arquivo .env.');
  process.exit(1);
}
const db = new pg.Client({ connectionString: process.env.WORKER_DATABASE_URL, connectionTimeoutMillis: 15000 });
let tenantId = '';
const cont: Record<string, { novos: number; atualizados: number }> = {};
const conta = (oque: string, novo: boolean) => {
  cont[oque] ??= { novos: 0, atualizados: 0 };
  cont[oque][novo ? 'novos' : 'atualizados']++;
};

/** Acha a linha pelo(s) campo(s) de identidade dentro do tenant; atualiza ou insere. Devolve o id. */
async function upsert(oque: string, table: string, chave: Record<string, unknown>, valores: Record<string, unknown>): Promise<string> {
  const kc = Object.keys(chave);
  const where = kc.map((c, i) => `${c} = $${i + 2}`).join(' AND ');
  const found = await db.query(`SELECT id FROM ${table} WHERE tenant_id = $1 AND ${where}`, [tenantId, ...kc.map((c) => chave[c])]);
  const all = { ...chave, ...valores };
  const cols = Object.keys(all);
  if (found.rows[0]) {
    const vc = Object.keys(valores);
    if (vc.length)
      await db.query(`UPDATE ${table} SET ${vc.map((c, i) => `${c} = $${i + 2}`).join(', ')} WHERE id = $1`,
        [found.rows[0].id, ...vc.map((c) => valores[c])]);
    conta(oque, false);
    return found.rows[0].id;
  }
  const ins = await db.query(
    `INSERT INTO ${table} (tenant_id, ${cols.join(', ')}) VALUES ($1, ${cols.map((_, i) => `$${i + 2}`).join(', ')}) RETURNING id`,
    [tenantId, ...cols.map((c) => all[c])]);
  conta(oque, true);
  return ins.rows[0].id;
}

const h = data.hospital;
const regras = h.regras ?? {};
const settings: Record<string, unknown> = {};
if (regras.antecedencia_minima_bot_horas !== undefined) settings.bot_min_lead_hours = regras.antecedencia_minima_bot_horas;
if (regras.cancelamento_minimo_bot_horas !== undefined) settings.bot_cancel_min_hours = regras.cancelamento_minimo_bot_horas;
if (regras.bot_pode_cadastrar_paciente !== undefined) settings.bot_can_create_patient = regras.bot_pode_cadastrar_paciente;
if (regras.bloquear_com_pendencia_financeira !== undefined) settings.block_on_financial_pendency = regras.bloquear_com_pendencia_financeira;
if (regras.politica_estoque !== undefined) settings.inventory_policy = regras.politica_estoque;
if (regras.lembretes_horas !== undefined) settings.reminder_hours = regras.lembretes_horas;

try {
  await db.connect();
  await db.query('BEGIN');

  const t = await db.query(
    `INSERT INTO tenants (slug, name, cnpj, timezone) VALUES ($1, $2, $3, $4)
     ON CONFLICT (slug) DO UPDATE SET name = EXCLUDED.name, cnpj = EXCLUDED.cnpj, timezone = EXCLUDED.timezone
     RETURNING id, (xmax = 0) AS novo`, [h.slug, h.nome, h.cnpj ?? null, h.fuso]);
  tenantId = t.rows[0].id;
  conta('hospital', t.rows[0].novo);
  if (Object.keys(settings).length)
    await db.query(`UPDATE tenants SET settings = settings || $2::jsonb WHERE id = $1`, [tenantId, JSON.stringify(settings)]);
  await db.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantId]);

  const espId = new Map<string, string>();
  for (const e of data.especialidades)
    espId.set(e.codigo, await upsert('especialidades', 'specialties', { code: e.codigo }, { name: e.nome }));

  const profId = new Map<string, string>();
  for (const p of data.profissionais)
    profId.set(p.nome, await upsert('profissionais', 'professionals', { name: p.nome }, {
      kind: p.tipo, council: p.conselho ?? null, specialty_id: p.especialidade ? espId.get(p.especialidade) : null, active: p.ativo,
    }));

  const salaId = new Map<string, string>();
  const eqId = new Map<string, string>();
  for (const s of data.salas) {
    const id = await upsert('salas', 'rooms', { name: s.nome }, { kind: s.tipo, floor: s.andar ?? null, active: s.ativo });
    salaId.set(s.nome, id);
    for (const e of s.equipamentos)
      eqId.set(e.nome, await upsert('equipamentos', 'equipments', { name: e.nome }, { room_id: id, modality: e.modalidade }));
    for (const c of s.poltronas) await upsert('poltronas/leitos de infusão', 'chairs', { room_id: id, code: c }, { kind: 'poltrona' });
    for (const c of s.leitos_infusao) await upsert('poltronas/leitos de infusão', 'chairs', { room_id: id, code: c }, { kind: 'leito' });
  }

  for (const l of data.leitos) await upsert('leitos', 'beds', { code: l.codigo }, { kind: l.tipo, unit: l.unidade ?? null });

  for (const f of data.fornecedores) {
    const vals = { email: f.email ?? null, phone: f.telefone ?? null, active: f.ativo };
    if (!f.cnpj) { await upsert('fornecedores', 'suppliers', { name: f.nome }, vals); continue; }
    // Pelo CNPJ. Se ainda não houver, o fornecedor de mesmo nome cadastrado sem CNPJ recebe o CNPJ.
    await db.query(
      `UPDATE suppliers SET cnpj = $2 WHERE id = (SELECT id FROM suppliers WHERE tenant_id = $1 AND cnpj IS NULL AND lower(name) = lower($3) LIMIT 1)
         AND NOT EXISTS (SELECT 1 FROM suppliers WHERE tenant_id = $1 AND cnpj = $2)`, [tenantId, f.cnpj, f.nome]);
    await upsert('fornecedores', 'suppliers', { cnpj: f.cnpj }, { name: f.nome, ...vals });
  }

  const itemId = new Map<string, string>();
  const saldoIgnorado: string[] = [];
  for (const i of data.estoque) {
    const id = await upsert('itens de estoque', 'inventory_items', { code: i.codigo }, {
      name: i.nome, category: i.categoria, unit: i.unidade, min_stock: i.estoque_minimo, active: i.ativo,
    });
    itemId.set(i.codigo, id);
    if (i.saldo_inicial == null) continue;
    const { rows: [m] } = await db.query(
      `SELECT count(*)::int AS n, (array_agg(quantity) FILTER (WHERE actor = 'importador' AND note LIKE 'Saldo inicial%'))[1]::float AS inicial
         FROM inventory_movements WHERE inventory_item_id = $1`, [id]);
    if (m.n) {
      // Já carregado com o mesmo valor: nada a dizer. Valor diferente ou item já movimentado: avisa e mantém o saldo do sistema.
      if (m.inicial !== i.saldo_inicial) saldoIgnorado.push(`${i.codigo} (arquivo: ${i.saldo_inicial}${m.inicial != null ? `; carregado antes: ${m.inicial}` : ''})`);
      continue;
    }
    if (i.saldo_inicial > 0) {
      await db.query(`UPDATE inventory_items SET quantity_on_hand = $2, lot = coalesce($3, lot), expires_at = coalesce($4::date, expires_at) WHERE id = $1`,
        [id, i.saldo_inicial, i.lote ?? null, i.validade ?? null]);
      await db.query(`INSERT INTO inventory_movements (tenant_id, inventory_item_id, type, quantity, actor, note) VALUES ($1,$2,'entrada',$3,'importador',$4)`,
        [tenantId, id, i.saldo_inicial, `Saldo inicial (cadastro)${i.lote ? ` · lote ${i.lote}` : ''}`]);
      conta('saldos iniciais', true);
    }
  }
  const acharItem = async (code: string, dono: string) => {
    if (itemId.has(code)) return itemId.get(code)!;
    const { rows: [x] } = await db.query(`SELECT id FROM inventory_items WHERE tenant_id = $1 AND code = $2`, [tenantId, code]);
    if (!x) throw new Error(`${dono}: o item "${code}" não está em estoque nem cadastrado no hospital`);
    itemId.set(code, x.id); return x.id as string;
  };
  const foraDoArquivo: string[] = [];
  /** Consumo (procedure_items / protocol_items): acrescenta ou atualiza; o que saiu do arquivo só é listado. */
  async function consumo(oque: string, table: 'procedure_items' | 'protocol_items', col: 'procedure_id' | 'protocol_id', donoId: string, dono: string,
                         itens: { item: string; quantidade: number; critico: boolean }[] | undefined) {
    if (!itens) return;
    const ids: string[] = [];
    for (const it of itens) {
      const iid = await acharItem(it.item, dono); ids.push(iid);
      const r = await db.query(
        `INSERT INTO ${table} (tenant_id, ${col}, inventory_item_id, quantity, critical) VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (tenant_id, ${col}, inventory_item_id) DO UPDATE SET quantity = EXCLUDED.quantity, critical = EXCLUDED.critical
         RETURNING (xmax = 0) AS novo`, [tenantId, donoId, iid, it.quantidade, it.critico]);
      conta(oque, r.rows[0].novo);
    }
    const { rows } = await db.query(
      `SELECT i.code FROM ${table} x JOIN inventory_items i ON i.id = x.inventory_item_id WHERE x.${col} = $1 AND NOT (x.inventory_item_id = ANY($2::uuid[]))`, [donoId, ids]);
    for (const r of rows) foraDoArquivo.push(`${dono} → ${r.code}`);
  }

  const prepId = new Map<string, string>();
  for (const p of data.preparos)
    prepId.set(p.codigo, await upsert('preparos', 'preparos', { code: p.codigo }, {
      title: p.titulo, fasting_hours: p.jejum_horas ?? null, suspend_medications: p.suspender_medicacoes ?? null,
      requires_contrast: p.contraste, requires_companion: p.acompanhante, instructions: p.instrucoes, whatsapp_text: p.whatsapp,
    }));

  const procId = new Map<string, string>();
  for (const p of data.procedimentos)
    procId.set(p.codigo, await upsert('procedimentos', 'procedures', { code: p.codigo }, {
      name: p.nome, appointment_type: p.tipo, default_subtype: p.subtipo, exam_modality: p.modalidade ?? null,
      specialty_id: p.especialidade ? espId.get(p.especialidade) : null,
      duration_minutes: p.duracao_min, turnover_minutes: p.intervalo_min, room_kind: p.tipo_sala,
      preparo_id: p.preparo ? prepId.get(p.preparo) : null, bot_bookable: p.bot_pode_agendar,
      requires_pharma_validation: p.validacao_farmaceutica, rpa_minutes: p.rpa_min,
      postop_bed_kind: p.leito_pos_op ?? null, postop_days: p.dias_pos_op, price_particular: p.preco_particular, active: p.ativo,
    }));

  for (const p of data.procedimentos) await consumo('itens por procedimento', 'procedure_items', 'procedure_id', procId.get(p.codigo)!, `procedimento ${p.codigo}`, p.itens);

  for (const p of data.protocolos) {
    const pid = await upsert('protocolos', 'therapy_protocols', { code: p.codigo }, {
      name: p.nome, procedure_id: procId.get(p.procedimento), premedication_minutes: p.pre_medicacao_min,
      infusion_minutes: p.infusao_min, observation_minutes: p.observacao_min, requires_bed: p.exige_leito,
    });
    await consumo('itens por protocolo', 'protocol_items', 'protocol_id', pid, `protocolo ${p.codigo}`, p.itens);
  }

  for (const c of data.convenios) {
    const insId = await upsert('convênios', 'insurers', { name: c.nome }, { kind: c.tipo, ans_code: c.ans ?? null });
    const planoId = new Map<string, string>();
    for (const p of c.planos) planoId.set(p, await upsert('planos', 'insurance_plans', { insurer_id: insId, name: p }, {}));
    // Regras em ordem: uma regra posterior para o mesmo procedimento/plano substitui a anterior ("todos" + exceções).
    for (const r of c.cobertura) {
      const codes = r.procedimentos === 'todos' ? data.procedimentos.map((p) => p.codigo) : r.procedimentos;
      for (const code of codes) {
        const planId = r.plano ? planoId.get(r.plano)! : null;
        const found = await db.query(
          `SELECT id FROM coverage_rules WHERE tenant_id = $1 AND insurer_id = $2 AND plan_id IS NOT DISTINCT FROM $3 AND procedure_id = $4`,
          [tenantId, insId, planId, procId.get(code)]);
        const vals = [r.coberto, r.exige_autorizacao, r.prazo_autorizacao_dias, r.coparticipacao, r.valor_negociado ?? null, r.obs ?? null];
        if (found.rows[0]) {
          await db.query(`UPDATE coverage_rules SET covered = $2, requires_authorization = $3, auth_lead_days = $4, copay_amount = $5,
                          negotiated_price = $6, notes = $7 WHERE id = $1`, [found.rows[0].id, ...vals]);
          conta('regras de cobertura', false);
        } else {
          await db.query(`INSERT INTO coverage_rules (tenant_id, insurer_id, plan_id, procedure_id, covered, requires_authorization,
                          auth_lead_days, copay_amount, negotiated_price, notes) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
            [tenantId, insId, planId, procId.get(code), ...vals]);
          conta('regras de cobertura', true);
        }
      }
    }
  }

  // Grade: uma linha por (agenda, dia da semana). O arquivo é a fonte da verdade.
  const mantidas: string[] = [];
  for (const a of data.agendas)
    for (const d of a.dias)
      mantidas.push(await upsert('agendas (agenda × dia)', 'schedule_templates', { name: a.nome, weekday: DIAS[d] }, {
        appointment_type: a.tipo,
        professional_id: a.profissional ? profId.get(a.profissional) : null,
        specialty_id: a.especialidade ? espId.get(a.especialidade) : null,
        room_id: salaId.get(a.sala), equipment_id: a.equipamento ? eqId.get(a.equipamento) : null,
        procedure_ids: a.procedimentos?.length ? a.procedimentos.map((c) => procId.get(c)) : null,
        start_time: a.inicio, end_time: a.fim, slot_minutes: a.intervalo_min, allow_bot: a.bot,
        valid_from: a.valido_de ?? '2000-01-01', valid_until: a.valido_ate ?? null, active: true,
      }));
  const off = await db.query(
    `UPDATE schedule_templates SET active = false WHERE tenant_id = $1 AND active AND NOT (id = ANY($2::uuid[])) RETURNING name, weekday`,
    [tenantId, mantidas]);

  if (simular) await db.query('ROLLBACK'); else await db.query('COMMIT');

  console.log(`\n${simular ? '🧪 SIMULAÇÃO (nada foi gravado)' : '✔ Cadastro gravado'} · ${h.nome} (slug: ${h.slug})\n`);
  for (const [k, v] of Object.entries(cont)) console.log(`  ${k.padEnd(28)} ${String(v.novos).padStart(4)} novo(s)  ${String(v.atualizados).padStart(4)} atualizado(s)`);
  if (off.rowCount) {
    console.log(`\n  Agendas desativadas (não estão mais no arquivo):`);
    for (const r of off.rows) console.log(`   - ${r.name} (${Object.keys(DIAS)[r.weekday - 1]})`);
  }
  if (saldoIgnorado.length) {
    console.log(`\n  Saldo inicial ignorado (o item já tem movimentação; o saldo agora é do sistema):`);
    for (const c of saldoIgnorado) console.log(`   - ${c}`);
  }
  if (foraDoArquivo.length) {
    console.log(`\n  Consumo cadastrado que não está no arquivo (mantido; nada é apagado):`);
    for (const c of foraDoArquivo) console.log(`   - ${c}`);
  }
  if (simular) console.log('\n  Tudo certo. Rode de novo sem --simular para gravar.\n');
  else console.log(`\n  Próximo passo: npm run key:create -- admin "Administrador" ${h.slug}\n`);
} catch (e) {
  await db.query('ROLLBACK').catch(() => {});
  const err = e as Error & { detail?: string };
  console.error(`\n✖ Falhou e NADA foi gravado: ${err.message}${err.detail ? `\n  ${err.detail}` : ''}`);
  process.exitCode = 1;
} finally {
  await db.end();
}
