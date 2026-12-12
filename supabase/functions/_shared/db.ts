// Conexão direta ao Postgres. O schema `tracking` não é exposto na API REST (Fase 0),
// então as funções usam SUPABASE_DB_URL (variável padrão das Edge Functions) com postgres.js.
// prepare:false porque a URL pode passar pelo pooler em modo transação, que não aceita prepared statements.
import postgres from "npm:postgres@3.4.11";

let sql: ReturnType<typeof postgres> | null = null;

export function db() {
  if (!sql) {
    const url = Deno.env.get("SUPABASE_DB_URL");
    if (!url) throw new Error("SUPABASE_DB_URL ausente");
    sql = postgres(url, { prepare: false, max: 1, idle_timeout: 20 });
  }
  return sql;
}
