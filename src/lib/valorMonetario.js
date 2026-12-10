// [2026-12] `clientes.valor` é numeric: "100,20" (formato brasileiro, como o OCR local lê no boleto) fazia o Postgres recusar com
// `invalid input syntax for type numeric: "100,20"` e o upload do PDF / a propagação do Pix falhava. Aqui qualquer formato de
// valor vira número com ponto decimal ("100.20"); texto que não é valor devolve undefined (o campo é omitido, nunca derruba a gravação).
//   "100,20" -> "100.20"   "1.234,56" -> "1234.56"   "R$ 58,25" -> "58.25"   "100.20" -> "100.20"   "1.234" -> "1234"
// null/'' -> null (limpar o valor de propósito).
export function normalizarValor(v) {
  if (v === null || v === '') return null;
  if (typeof v === 'number') return Number.isFinite(v) && v >= 0 ? v.toFixed(2).replace(/\.00$/, '') : undefined;
  if (typeof v !== 'string') return undefined;
  let s = v.replace(/R\$|\s/gi, '');
  if (!s) return null;
  if (!/^\d[\d.,]*$/.test(s)) return undefined;
  const temVirgula = s.includes(',');
  if (temVirgula) s = s.replace(/\./g, '').replace(',', '.'); // vírgula decimal; pontos são milhar
  else if (/^\d{1,3}(\.\d{3})+$/.test(s)) s = s.replace(/\./g, ''); // "1.234" = mil duzentos e trinta e quatro
  if (!/^\d+(\.\d+)?$/.test(s)) return undefined;
  return s;
}
