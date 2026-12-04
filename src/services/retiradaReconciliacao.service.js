const Venda = require('../models/Venda')
const Troca = require('../models/Troca')
const Retirada = require('../models/Retirada')
const logger = require('../config/logger')
const { getIntervaloMes } = require('../utils/brt')

// Toda venda com formaPagamento=colaborador e toda troca cuja diferença foi paga
// por colaborador DEVEM ter uma Retirada correspondente — é o mesmo efeito colateral
// que o controller de venda/troca já tenta criar na hora, dentro da transação. Na
// prática, gaps esporádicos (falha de rede, timeout de função serverless no meio da
// transação etc.) já aconteceram em producão sem lançar nenhum erro visível. Essa
// função varre um mês inteiro e recria qualquer Retirada que ficou faltando, pra
// fechar a folha sem depender de alguém notar a divergência manualmente.
async function reconciliarMes(mes) {
  const { inicio, fim } = getIntervaloMes(mes)
  const corrigidas = []

  const vendasColab = await Venda.find({
    formaPagamento: 'colaborador', cancelada: false, createdAt: { $gte: inicio, $lte: fim },
  })
  for (const v of vendasColab) {
    // Não trava no texto exato da observação (formatos antigos variam) — só
    // precisa garantir que a retirada ligada a essa venda não é, ela mesma,
    // a retirada de uma TROCA que reusa o mesmo vendaOrigem.
    const existente = await Retirada.findOne({
      vendaOrigem: v._id,
      observacao: { $not: /^Troca #/ },
    })
    if (existente) continue
    const r = await Retirada.create({
      colaborador: v.colaborador,
      itens: v.itens.map(i => ({
        produto: i.produto, nomeProduto: i.nomeProduto,
        quantidade: i.quantidade, precoUnitario: i.precoUnitario, subtotal: i.subtotal,
      })),
      total: v.total,
      mes,
      observacao: `Venda #${v.numero} — PDV (reconciliação automática)`,
      registradaPor: v.vendedor,
      vendaOrigem: v._id,
    })
    logger.warn(`Reconciliação: Retirada ${r._id} recriada p/ venda #${v.numero} (colaborador=${v.colaborador}, total=R$${v.total.toFixed(2)})`)
    corrigidas.push({ tipo: 'venda', numero: v.numero, colaborador: v.colaborador, total: v.total })
  }

  const trocasColab = await Troca.find({
    formaPagamentoDiferenca: 'colaborador', diferenca: { $gt: 0 }, createdAt: { $gte: inicio, $lte: fim },
  })
  for (const t of trocasColab) {
    const existente = await Retirada.findOne({ observacao: { $regex: `^Troca #${t.numero}(\\s|$)` } })
    if (existente) continue
    if (!t.colaborador) {
      // Troca antiga, de antes do campo existir — sem como saber de quem era a conta.
      logger.error(`Reconciliação: troca #${t.numero} com diferença colaborador=${t.diferenca} sem Retirada E sem colaborador salvo na troca — precisa de correção manual`)
      continue
    }
    const r = await Retirada.create({
      colaborador: t.colaborador,
      itens: [{
        produto: t.itensNovos[0].produto,
        nomeProduto: `Diferença troca #${t.numero}`,
        quantidade: 1, precoUnitario: t.diferenca, subtotal: t.diferenca,
      }],
      total: t.diferenca,
      mes,
      observacao: `Troca #${t.numero} — PDV (reconciliação automática)`,
      registradaPor: t.registradaPor,
      vendaOrigem: t.vendaOrigem || null,
    })
    logger.warn(`Reconciliação: Retirada ${r._id} recriada p/ troca #${t.numero} (colaborador=${t.colaborador}, total=R$${t.diferenca.toFixed(2)})`)
    corrigidas.push({ tipo: 'troca', numero: t.numero, colaborador: t.colaborador, total: t.diferenca })
  }

  const totalCorrigido = corrigidas.reduce((s, c) => s + c.total, 0)
  if (corrigidas.length > 0) {
    logger.warn(`Reconciliação mes=${mes}: ${corrigidas.length} retirada(s) recriada(s), total R$${totalCorrigido.toFixed(2)}`)
  }
  return { mes, qtdCorrigidas: corrigidas.length, totalCorrigido, corrigidas }
}

module.exports = { reconciliarMes }
