// Fase 3: reprocessa vendas pendentes para a Meta CAPI (reenvio com espera crescente).
// verify_jwt = true (padrão): só chamada com a chave do projeto (agendador ou painel), nunca pelo navegador.
import { db } from "../_shared/db.ts";
import { processarPendentes } from "../_shared/capi.ts";

Deno.serve(async (req) => {
  if (req.method !== "POST") return Response.json({ error: "metodo" }, { status: 405 });
  try {
    const r = await processarPendentes(db(), 50);
    return Response.json(r);
  } catch (e) {
    console.error("send-capi:", (e as Error).message);
    return Response.json({ error: "falha" }, { status: 500 });
  }
});
