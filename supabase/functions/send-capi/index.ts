// Fase 3: reprocessa vendas pendentes para a Meta CAPI (reenvio com espera crescente).
// Fase 6: também envia os InitiateCheckout pendentes (cliques no checkout), no mesmo agendamento.
// verify_jwt = true (padrão): só chamada com a chave do projeto (agendador ou painel), nunca pelo navegador.
import { db } from "../_shared/db.ts";
import { processarPendentes } from "../_shared/capi.ts";
import { processarCheckouts } from "../_shared/capi_checkout.ts";

Deno.serve(async (req) => {
  if (req.method !== "POST") return Response.json({ error: "metodo" }, { status: 405 });
  const sql = db();
  try {
    const compras = await processarPendentes(sql, 50);
    // Falha no checkout não pode travar as compras (já processadas acima).
    const checkouts = await processarCheckouts(sql, 50).catch((e) => {
      console.error("send-capi checkout:", (e as Error).message);
      return { erro: true };
    });
    return Response.json({ ...compras, checkouts });
  } catch (e) {
    console.error("send-capi:", (e as Error).message);
    return Response.json({ error: "falha" }, { status: 500 });
  }
});
