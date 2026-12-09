import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError } from '../lib/errors.js';
import { enqueue } from './outbox.js';

export interface Requirement {
  id: string; code: string; name: string; category: string; unit: string;
  quantity: number; critical: boolean;
  on_hand: number; reserved: number; available: number; min_stock: number; expires_at: string | null;
}

export interface InventoryCheck {
  status: 'ok' | 'alerta' | 'insuficiente' | 'nao_aplicavel';
  itens: { codigo: string; nome: string; categoria: string; necessario: number; disponivel: number; critico: boolean; situacao: string }[];
  bloqueios: { codigo: string; mensagem: string }[];
  alertas: string[];
}

/**
 * Itens consumidos pelo procedimento + protocolo terapêutico.
 * Com lock=true trava as linhas de inventory_items (ordem por id → sem deadlock).
 */
export async function requirements(db: Db, procedureId: string, protocolId: string | null, lock = false): Promise<Requirement[]> {
  const need = await db.query(
    `SELECT inventory_item_id, sum(quantity) AS quantity, bool_or(critical) AS critical FROM (
       SELECT inventory_item_id, quantity, critical FROM procedure_items WHERE procedure_id = $1
       UNION ALL
       SELECT inventory_item_id, quantity, critical FROM protocol_items WHERE protocol_id = $2
     ) x GROUP BY inventory_item_id`, [procedureId, protocolId]);
  if (!need.rowCount) return [];
  const ids = need.rows.map((r) => r.inventory_item_id);
  const items = await db.query(
    `SELECT id, code, name, category, unit, quantity_on_hand, quantity_reserved, min_stock, expires_at
       FROM inventory_items WHERE id = ANY($1) ORDER BY id ${lock ? 'FOR UPDATE' : ''}`, [ids]);
  return items.rows.map((it) => {
    const n = need.rows.find((r) => r.inventory_item_id === it.id)!;
    return {
      id: it.id, code: it.code, name: it.name, category: it.category, unit: it.unit,
      quantity: Number(n.quantity), critical: n.critical,
      on_hand: it.quantity_on_hand, reserved: it.quantity_reserved,
      available: it.quantity_on_hand - it.quantity_reserved, min_stock: it.min_stock, expires_at: it.expires_at,
    };
  });
}

export function evaluate(reqs: Requirement[], policy: 'block' | 'alert', atDate?: Date | null): InventoryCheck {
  if (!reqs.length) return { status: 'nao_aplicavel', itens: [], bloqueios: [], alertas: [] };
  const out: InventoryCheck = { status: 'ok', itens: [], bloqueios: [], alertas: [] };
  for (const r of reqs) {
    let situacao = 'ok';
    const expired = r.expires_at && atDate && new Date(r.expires_at + 'T23:59:59') < atDate;
    if (r.available < r.quantity || expired) {
      situacao = expired ? 'vencido_na_data' : 'insuficiente';
      const msg = `${r.name}: ${expired ? `lote vence em ${r.expires_at}` : `necessário ${r.quantity} ${r.unit}, disponível ${r.available}`}`;
      if (r.critical && policy === 'block') out.bloqueios.push({ codigo: 'ESTOQUE_INSUFICIENTE', mensagem: msg });
      else out.alertas.push(`${msg} (${r.critical ? 'crítico — política de alerta' : 'não crítico'})`);
    } else if (r.available - r.quantity < r.min_stock) {
      situacao = 'abaixo_minimo';
      out.alertas.push(`${r.name}: ficará abaixo do estoque mínimo (${r.min_stock} ${r.unit}).`);
    }
    out.itens.push({ codigo: r.code, nome: r.name, categoria: r.category, necessario: r.quantity,
                     disponivel: r.available, critico: r.critical, situacao });
  }
  out.status = out.bloqueios.length ? 'insuficiente' : out.alertas.length ? 'alerta' : 'ok';
  return out;
}

/** Reserva os itens para o agendamento (deve ser chamado com requirements(lock=true) na mesma transação). */
export async function reserve(db: Db, ctx: Ctx, appointmentId: string, reqs: Requirement[], atDate: Date): Promise<InventoryCheck> {
  const check = evaluate(reqs, ctx.settings.inventory_policy, atDate);
  if (check.bloqueios.length)
    throw new AppError(409, 'ESTOQUE_INSUFICIENTE', 'Item crítico sem saldo para este procedimento', check);
  // Reserva, saldo reservado e movimento de todos os itens numa ida ao banco (as linhas dos itens já estão travadas).
  if (reqs.length)
    await db.query(
      `WITH x AS (SELECT * FROM unnest($3::uuid[], $4::numeric[], $5::boolean[]) WITH ORDINALITY AS x(item, qtd, critico, ordem))
       , r AS (INSERT INTO inventory_reservations (tenant_id, appointment_id, inventory_item_id, quantity, critical)
               SELECT $1, $2, item, qtd, critico FROM x ORDER BY ordem)
       , u AS (UPDATE inventory_items i SET quantity_reserved = i.quantity_reserved + s.qtd
                 FROM (SELECT item, sum(qtd) AS qtd FROM x GROUP BY item) s WHERE i.id = s.item)
       INSERT INTO inventory_movements (tenant_id, inventory_item_id, type, quantity, appointment_id, actor)
       SELECT $1, item, 'reserva', qtd, $2, $6 FROM x ORDER BY ordem`,
      [ctx.tenantId, appointmentId, reqs.map((r) => r.id), reqs.map((r) => r.quantity), reqs.map((r) => r.critical), ctx.actorName]);
  for (const r of reqs) {
    if (r.available - r.quantity < r.min_stock)
      await enqueue(db, ctx.tenantId, 'inventory.low_stock', {
        item: { codigo: r.code, nome: r.name, categoria: r.category },
        disponivel_apos_reserva: r.available - r.quantity, estoque_minimo: r.min_stock });
  }
  return check;
}

/**
 * Liquida as reservas do agendamento:
 *  - 'baixa'   → realizado: consome saldo físico
 *  - 'estorno' → cancelado/falta/reagendado: devolve a reserva
 */
export async function settle(db: Db, ctx: Ctx, appointmentId: string | string[], mode: 'baixa' | 'estorno') {
  return (await settlePorAgendamento(db, ctx, appointmentId, mode)).total;
}

/** Como settle, mas devolve também quantas reservas foram liquidadas em cada agendamento. */
export async function settlePorAgendamento(db: Db, ctx: Ctx, appointmentId: string | string[], mode: 'baixa' | 'estorno') {
  const porAgendamento = new Map<string, number>();
  const ids = Array.isArray(appointmentId) ? appointmentId : [appointmentId];
  const { rows } = await db.query(
    `SELECT r.id, r.inventory_item_id, r.quantity, r.appointment_id FROM inventory_reservations r
      WHERE r.appointment_id = ANY($1::uuid[]) AND r.status = 'reservada'
      ORDER BY array_position($1::uuid[], r.appointment_id), r.inventory_item_id
      FOR UPDATE`, [ids]);
  for (const r of rows) porAgendamento.set(r.appointment_id, (porAgendamento.get(r.appointment_id) ?? 0) + 1);
  if (!rows.length) return { total: 0, porAgendamento };
  await db.query(`SELECT id FROM inventory_items WHERE id = ANY($1) ORDER BY id FOR UPDATE`,
                 [rows.map((r) => r.inventory_item_id)]);
  // Saldos, situação das reservas e movimentos numa ida ao banco. GREATEST(0, x − a − b) = aplicar a e b em sequência.
  await db.query(
    `WITH r AS (SELECT * FROM unnest($1::uuid[], $2::uuid[], $3::numeric[], $7::uuid[]) WITH ORDINALITY AS r(id, item, qtd, ag, ordem))
     , u AS (UPDATE inventory_items i
                SET quantity_on_hand = CASE WHEN $4 = 'baixa' THEN GREATEST(0, i.quantity_on_hand - s.qtd) ELSE i.quantity_on_hand END,
                    quantity_reserved = GREATEST(0, i.quantity_reserved - s.qtd)
               FROM (SELECT item, sum(qtd) AS qtd FROM r GROUP BY item) s WHERE i.id = s.item)
     , v AS (UPDATE inventory_reservations x SET status = $5 FROM r WHERE x.id = r.id)
     INSERT INTO inventory_movements (tenant_id, inventory_item_id, type, quantity, appointment_id, actor)
     SELECT $6, item, $4::movement_type, qtd, ag, $8 FROM r ORDER BY ordem`,
    [rows.map((r) => r.id), rows.map((r) => r.inventory_item_id), rows.map((r) => r.quantity), mode, mode === 'baixa' ? 'consumida' : 'estornada',
     ctx.tenantId, rows.map((r) => r.appointment_id), ctx.actorName]);
  return { total: rows.length, porAgendamento };
}
