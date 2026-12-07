/**
 * Simulador da plataforma WhatsApp: recebe os webhooks do LigaSystem, valida a assinatura
 * HMAC-SHA256 (com proteção contra replay) e imprime a mensagem que seria enviada ao paciente.
 *
 *   npm run mock:whatsapp        (porta 4010, secret whsec_demo_esperanca)
 */
import crypto from 'node:crypto';
import http from 'node:http';

export interface ReceivedEvent { event_id: string; event_type: string; tenant_id: string; data: any; signature_ok: boolean }

const SECRETS: Record<string, string> = {
  '10000000-0000-4000-8000-000000000001': process.env.WEBHOOK_SECRET ?? 'whsec_demo_esperanca',
  '10000000-0000-4000-8000-000000000002': 'whsec_demo_oncovida',
};

/** Verificação recomendada para o receptor: HMAC(secret, `${t}.${body}`) + tolerância de 5 min. */
export function verifySignature(secret: string, header: string | undefined, body: string, toleranceSec = 300): boolean {
  const m = header?.match(/^t=(\d+),v1=([a-f0-9]{64})$/);
  if (!m) return false;
  if (Math.abs(Date.now() / 1000 - Number(m[1])) > toleranceSec) return false;
  const expected = crypto.createHmac('sha256', secret).update(`${m[1]}.${body}`).digest('hex');
  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(m[2]));
}

export function startReceiver(port = 4010, onEvent?: (e: ReceivedEvent) => void, quiet = false) {
  const seen = new Set<string>();
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      try {
        const ev = JSON.parse(body);
        const ok = verifySignature(SECRETS[ev.tenant_id] ?? '', req.headers['x-ligasystem-signature'] as string, body);
        if (!ok) { res.writeHead(401).end('assinatura inválida'); return; }
        if (seen.has(ev.event_id)) { res.writeHead(200).end('duplicado ignorado'); return; } // entrega "at-least-once"
        seen.add(ev.event_id);
        onEvent?.({ ...ev, signature_ok: ok });
        if (!quiet) {
          const d = ev.data;
          const to = d?.paciente?.telefone ?? '-';
          const text = d?.mensagem_whatsapp ?? d?.preparo_texto_whatsapp ?? d?.preparo?.texto_whatsapp ?? '';
          console.log(`\n📲 [${ev.event_type}] → ${to}  (${d?.protocolo ?? d?.waitlist_id ?? d?.item?.codigo ?? ''})`);
          if (text && ev.event_type !== 'appointment.preparo') console.log(text.split('\n').map((l: string) => '   ' + l).join('\n'));
          if (ev.event_type === 'appointment.preparo') console.log('   (orientações de preparo enviadas)');
        }
        res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
      } catch {
        res.writeHead(400).end();
      }
    });
  });
  return new Promise<http.Server>((resolve) => server.listen(port, () => resolve(server)));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  startReceiver(Number(process.env.PORT ?? 4010)).then(() =>
    console.log('📱 Mock WhatsApp ouvindo em http://localhost:4010/webhooks/ligasystem'));
}
