// Remove dados pessoais de um payload de webhook antes de gravar em webhook_inbox.
// Estratégia dupla: objetos inteiros de pessoas são trocados por "[removido]" e,
// em qualquer nível, chaves sensíveis também. O que sobra: ids, produto, preço, status, datas, origem.

const OBJETOS_DE_PESSOA = new Set([
  "buyer", "subscriber", "user", "producer", "affiliates", "affiliate",
  "shipping", "billing", "delivery", "student",
]);

const CHAVES_SENSIVEIS = new Set([
  "email", "name", "first_name", "last_name", "document", "document_type",
  "phone", "checkout_phone", "checkout_phone_code", "cellphone",
  "address", "zipcode", "zip", "city", "state", "neighborhood", "number", "complement",
  "buyer_ip", "ip", "hottok", "ucode", "support_email",
]);

export function redact(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redact);
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const key = k.toLowerCase();
    if (OBJETOS_DE_PESSOA.has(key) || CHAVES_SENSIVEIS.has(key)) {
      out[k] = "[removido]";
    } else {
      out[k] = redact(v);
    }
  }
  return out;
}
