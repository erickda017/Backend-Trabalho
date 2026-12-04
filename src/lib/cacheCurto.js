// Cache em memória, de vida curta, com deduplicação de chamadas simultâneas.
// Serve para respostas que o front/extensão repetem várias vezes por minuto (dashboard, pendências, config):
// várias requisições dentro do TTL batem no banco UMA vez só. Vale só para este processo (1 instância no Render).
const entradas = new Map(); // chave -> { valor, expira } | { promessa }
const LIMITE_ENTRADAS = 500;

export async function cacheCurto(chave, ttlMs, buscar) {
  const agora = Date.now();
  const e = entradas.get(chave);
  if (e?.valor !== undefined && e.expira > agora) return e.valor;
  if (e?.promessa) return e.promessa; // já tem uma busca em andamento: reaproveita

  const promessa = (async () => {
    try {
      const valor = await buscar();
      entradas.set(chave, { valor, expira: Date.now() + ttlMs });
      if (entradas.size > LIMITE_ENTRADAS) {
        for (const [k, v] of entradas) if (v.expira !== undefined && v.expira <= Date.now()) entradas.delete(k);
        if (entradas.size > LIMITE_ENTRADAS) entradas.delete(entradas.keys().next().value);
      }
      return valor;
    } catch (err) {
      entradas.delete(chave); // erro não fica em cache
      throw err;
    }
  })();
  entradas.set(chave, { promessa });
  return promessa;
}

/** Descarta entradas cujo nome começa com `prefixo` (ex.: depois de gravar algo que muda o resultado). */
export function invalidarCache(prefixo) {
  for (const k of [...entradas.keys()]) if (k.startsWith(prefixo)) entradas.delete(k);
}
