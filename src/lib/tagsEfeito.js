import { supabase } from './supabase.js';
import { buscarTodos, emBlocos } from './buscarTodos.js';

// Extraída de routes/tags.routes.js pra ser reaproveitada por qualquer lugar
// que aplique uma tag `permite_disparo: false` em massa -- além da atribuição
// manual de tag (1 cliente por vez, ver POST /tags/:id/clientes/:clienteId),
// agora também a importação de clientes PAGOS (ver routes/clientes.routes.js,
// POST /importar-pagos), que aplica a tag "Pago" em vários clientes de uma
// vez a partir de uma lista de nomes colada.
//
// Cancela (status -> 'cancelado') os itens ainda `pendente` dos clientes
// informados, em qualquer envio do usuário que não esteja concluído ou já
// cancelado -- é o "sai dos lotes atual e futuros" quando uma tag
// `permite_disparo: false` (ex.: Pago/Cancelado) é aplicada a um cliente.
export async function cancelarItensPendentesDosClientes(clienteIds, usuarioId) {
  if (!clienteIds || !clienteIds.length) return;

  // Acha os itens pendentes pelo join com envios (dono + lote ainda aberto) e cancela por id -- tudo em blocos de 100
  // (antes: ids de todos os lotes abertos + de todos os clientes numa só URL).
  const { data: itens, error } = await emBlocos(clienteIds, (bloco) =>
    buscarTodos(() =>
      supabase
        .from('envio_itens')
        .select('id, envios!inner(usuario_id, status)')
        .eq('envios.usuario_id', usuarioId)
        .not('envios.status', 'in', '(concluido,cancelado)')
        .in('cliente_id', bloco)
        .eq('status', 'pendente')
        .order('id'),
    ),
  );
  if (error || !itens?.length) return;

  await emBlocos(
    itens.map((i) => i.id),
    (bloco) => supabase.from('envio_itens').update({ status: 'cancelado' }).in('id', bloco).eq('status', 'pendente'),
  );
}
