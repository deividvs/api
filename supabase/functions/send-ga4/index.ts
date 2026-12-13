// Fase 4: reprocessa vendas pendentes para o GA4 Measurement Protocol.
// verify_jwt = true: só chamada com a chave do projeto (agendador ou painel), nunca pelo navegador.
// Com {"validar": true}: monta o evento da venda mais recente e manda só para /debug/mp/collect (não aparece nos relatórios).
import { db } from "../_shared/db.ts";
import { sha256Hex } from "../_shared/hash.ts";
import { decidirGa4, enviarGa4, ga4Config, processarPendentesGa4 } from "../_shared/ga4.ts";

Deno.serve(async (req) => {
  if (req.method !== "POST") return Response.json({ error: "metodo" }, { status: 405 });
  try {
    let body: Record<string, unknown> = {};
    try {
      body = await req.json();
    } catch { /* corpo vazio */ }

    if (body.validar === true) {
      const cfg = ga4Config();
      if (!cfg) return Response.json({ configurado: false });
      const sql = db();
      const [r] = await sql`
        select * from tracking.tracking_events
        where platform = 'hotmart' and status in ('approved','completed')
        order by occurred_at desc limit 1`;
      if (!r) return Response.json({ configurado: true, venda: null });
      const hTx = r.email_hash ? undefined : await sha256Hex(`tx:${r.transaction_id}`);
      // Data trocada para agora: a validação olha o formato, não a idade da venda.
      const d = decidirGa4({ ...r, occurred_at: new Date().toISOString() }, Date.now(), hTx);
      if (d.tipo !== "enviar") return Response.json({ configurado: true, decisao: d });
      const resp = await enviarGa4(cfg, d.corpo, true);
      return Response.json({ configurado: true, http: resp.status, validacao: resp.json });
    }

    const r = await processarPendentesGa4(db(), 50, sha256Hex);
    return Response.json(r);
  } catch (e) {
    console.error("send-ga4:", (e as Error).message);
    return Response.json({ error: "falha" }, { status: 500 });
  }
});
