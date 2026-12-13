// Fase 5: puxa o gasto diário por anúncio da Meta (Marketing API) para tracking.meta_ad_spend.
// verify_jwt = true: só o agendador (pg_cron) ou quem tem a chave do projeto chama.
// Corpo opcional: {"dias": N} (1 a 90; padrão 3). O agendador diário usa 28 (prazo em que a Meta ainda ajusta números).
import { db } from "../_shared/db.ts";
import { sincronizar } from "../_shared/meta_insights.ts";

Deno.serve(async (req) => {
  if (req.method !== "POST") return Response.json({ error: "metodo" }, { status: 405 });
  let dias = 3;
  try {
    const b = await req.json();
    if (typeof b?.dias === "number") dias = b.dias;
  } catch { /* corpo vazio */ }
  try {
    return Response.json(await sincronizar(db(), dias));
  } catch (e) {
    console.error("meta-insights-sync:", (e as Error).message.slice(0, 300));
    return Response.json({ error: "falha" }, { status: 500 });
  }
});
