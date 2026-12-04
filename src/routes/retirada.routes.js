const logger = require('../config/logger')
const mongoose = require('mongoose')
const express = require('express')
const router = express.Router()
const Retirada = require('../models/Retirada')
const QuitacaoFolha = require('../models/QuitacaoFolha')
const Produto = require('../models/Produto')
const User = require('../models/User')
const Log = require('../models/Log')
const { protect, authorize } = require('../middleware/auth.middleware')
const { mesAtualBRT } = require('../utils/brt')
const { reconciliarMes } = require('../services/retiradaReconciliacao.service')

router.use(protect)

// GET /retiradas/minhas — apenas protect, sem authorize (colaborador vê as próprias)
router.get('/minhas', async (req, res) => {
  try {
    const mes = req.query.mes ? parseInt(req.query.mes) : mesAtualBRT()
    const retiradas = await Retirada.find({ colaborador: req.user._id, mes })
      .sort({ createdAt: -1 })
    res.json({ retiradas, mes })
  } catch (error) {
    logger.error('Erro ao listar retiradas próprias:', error)
    res.status(500).json({ mensagem: 'Erro ao listar retiradas' })
  }
})

router.use(authorize('admin', 'gerente'))

// GET /retiradas/colaboradores — lista usuários ativos para retiradas (admin/gerente apenas)
router.get('/colaboradores', async (req, res) => {
  try {
    const colaboradores = await User.find({ ativo: true }, 'nome email perfil')
      .sort({ nome: 1 })
    res.json({ colaboradores })
  } catch (error) {
    logger.error('Erro ao buscar colaboradores:', error)
    res.status(500).json({ mensagem: 'Erro ao buscar colaboradores' })
  }
})

// GET /retiradas?mes=202605&colaboradorId=xxx&page=1&limit=10
router.get('/', async (req, res) => {
  try {
    const mes = req.query.mes ? parseInt(req.query.mes) : mesAtualBRT()
    const page = Math.max(1, parseInt(req.query.page) || 1)
    const limit = Math.min(50, parseInt(req.query.limit) || 10)
    const filtro = { mes }
    if (req.query.colaboradorId) filtro.colaborador = req.query.colaboradorId

    const [total, retiradas] = await Promise.all([
      Retirada.countDocuments(filtro),
      Retirada.find(filtro)
        .populate('colaborador', 'nome email perfil')
        .populate('registradaPor', 'nome')
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit),
    ])

    res.json({ retiradas, total, totalPages: Math.ceil(total / limit) || 1, page, mes })
  } catch (error) {
    logger.error('Erro ao listar retiradas:', error)
    res.status(500).json({ mensagem: 'Erro ao listar retiradas' })
  }
})

// GET /retiradas/folha?mes=202605 — resumo mensal por colaborador
router.get('/folha', async (req, res) => {
  try {
    const mes = req.query.mes ? parseInt(req.query.mes) : mesAtualBRT()

    const [colaboradoresAtivos, retiradas, quitacoes] = await Promise.all([
      User.find({ ativo: true }, 'nome email perfil'),
      Retirada.find({ mes }).populate('colaborador', 'nome email perfil'),
      QuitacaoFolha.find({ mes }).populate('registradaPor', 'nome'),
    ])

    // Quem foi desligado/desativado no meio do mês não pode sumir da folha
    // DAQUELE mês — a compra já aconteceu, só a conta dele não está mais
    // ativa hoje. Junta quem está ativo agora com quem tem retirada nesse
    // mês (mesmo já desligado), senão o total da folha fica menor que o
    // que realmente saiu nas formas de pagamento "colaborador".
    const colaboradoresMap = new Map(colaboradoresAtivos.map(c => [c._id.toString(), c]))
    for (const r of retiradas) {
      if (r.colaborador && !colaboradoresMap.has(r.colaborador._id.toString())) {
        colaboradoresMap.set(r.colaborador._id.toString(), r.colaborador)
      }
    }
    const colaboradores = Array.from(colaboradoresMap.values())

    const folha = colaboradores.map(col => {
      const minhas = retiradas.filter(r => r.colaborador?._id.toString() === col._id.toString())
      const quitacao = quitacoes.find(q => q.colaborador.toString() === col._id.toString()) || null
      return {
        colaborador: { id: col._id, nome: col.nome, email: col.email },
        totalRetiradas: minhas.reduce((acc, r) => acc + r.total, 0),
        qtdRetiradas: minhas.length,
        itens: minhas.flatMap(r => r.itens),
        quitacao: quitacao ? {
          id: quitacao._id,
          total: quitacao.total,
          observacao: quitacao.observacao,
          registradaPor: quitacao.registradaPor?.nome,
          data: quitacao.createdAt,
        } : null,
      }
    })

    res.json({ folha, mes, totalGeral: folha.reduce((acc, f) => acc + f.totalRetiradas, 0) })
  } catch (error) {
    logger.error('Erro ao gerar folha:', error)
    res.status(500).json({ mensagem: 'Erro ao gerar folha' })
  }
})

// POST /retiradas/reconciliar?mes=202612 — verifica e corrige na hora qualquer
// venda/troca de colaborador sem Retirada correspondente (mesmo gap que a rotina
// automática diária cobre — aqui é pra conferir sob demanda, sem esperar a virada do dia).
router.post('/reconciliar', async (req, res) => {
  try {
    const mes = req.query.mes ? parseInt(req.query.mes) : mesAtualBRT()
    const resultado = await reconciliarMes(mes)
    if (resultado.qtdCorrigidas > 0) {
      await Log.create({
        usuario: req.user._id,
        nomeUsuario: req.user.nome,
        acao: 'folha_reconciliada',
        detalhes: `Reconciliação manual mes=${mes}: ${resultado.qtdCorrigidas} retirada(s) recriada(s), R$${resultado.totalCorrigido.toFixed(2)}`,
      })
    }
    res.json(resultado)
  } catch (error) {
    logger.error('Erro ao reconciliar retiradas:', error)
    res.status(500).json({ mensagem: 'Erro ao reconciliar retiradas' })
  }
})

// POST /retiradas
router.post('/', async (req, res) => {
  const { colaboradorId, itens, observacao } = req.body
  if (!colaboradorId || !itens || itens.length === 0)
    return res.status(400).json({ mensagem: 'Colaborador e itens são obrigatórios' })
  if (itens.length > 50)
    return res.status(400).json({ mensagem: 'Máximo de 50 itens por retirada' })

  const session = await mongoose.startSession()
  let retirada, colaboradorNome, total
  try {
    // Valida todos os itens (com quantidade agregada por produto) ANTES de decrementar
    // qualquer estoque, e faz tudo dentro de uma transação — se um item no meio da
    // lista falhar, nada do que já foi checado antes chega a ser descontado de verdade.
    await session.withTransaction(async () => {
      const colaborador = await User.findById(colaboradorId).session(session)
      if (!colaborador || !colaborador.ativo)
        throw new Error('Usuário inválido para retirada')
      colaboradorNome = colaborador.nome

      const quantidadeTotalPorProduto = new Map()
      for (const item of itens) {
        quantidadeTotalPorProduto.set(item.produtoId, (quantidadeTotalPorProduto.get(item.produtoId) || 0) + item.quantidade)
      }

      total = 0
      const itensFormatados = []
      for (const item of itens) {
        const produto = await Produto.findById(item.produtoId).session(session)
        if (!produto) throw new Error(`Produto não encontrado: ${item.produtoId}`)
        const quantidadeTotalPedida = quantidadeTotalPorProduto.get(item.produtoId)
        if (produto.estoque < quantidadeTotalPedida)
          throw new Error(`Estoque insuficiente: ${produto.nome} (disponível: ${produto.estoque})`)

        const subtotal = produto.precoVenda * item.quantidade
        total += subtotal
        itensFormatados.push({
          produto: produto._id,
          nomeProduto: produto.nome,
          quantidade: item.quantidade,
          precoUnitario: produto.precoVenda,
          subtotal,
        })
      }
      for (const item of itensFormatados) {
        await Produto.findByIdAndUpdate(item.produto, { $inc: { estoque: -item.quantidade } }, { session })
      }

      const mes = mesAtualBRT()

      const [r] = await Retirada.create([{
        colaborador: colaboradorId,
        itens: itensFormatados,
        total,
        mes,
        observacao: observacao || '',
        registradaPor: req.user._id,
      }], { session })
      retirada = r

      await Log.create([{
        usuario: req.user._id,
        nomeUsuario: req.user.nome,
        acao: 'retirada_criada',
        detalhes: `Retirada de ${colaborador.nome} — R$${total.toFixed(2)}`,
        referencia: retirada._id,
      }], { session })
    })

    res.status(201).json({ retirada })
  } catch (error) {
    if (error.message?.startsWith('Produto não encontrado') || error.message?.startsWith('Estoque insuficiente') || error.message === 'Usuário inválido para retirada') {
      return res.status(400).json({ mensagem: error.message })
    }
    logger.error('Erro ao criar retirada:', error)
    res.status(500).json({ mensagem: 'Erro ao registrar retirada' })
  } finally {
    session.endSession()
  }
})

// POST /retiradas/quitar — fecha conta de um colaborador no mês (sem caixa)
router.post('/quitar', async (req, res) => {
  try {
    const { colaboradorId, mes, observacao } = req.body
    if (!colaboradorId || !mes) return res.status(400).json({ mensagem: 'colaboradorId e mes são obrigatórios' })

    const colaborador = await User.findById(colaboradorId)
    if (!colaborador) return res.status(404).json({ mensagem: 'Colaborador não encontrado' })

    const mesInt = parseInt(mes)
    const retiradas = await Retirada.find({ colaborador: colaboradorId, mes: mesInt })
    const total = retiradas.reduce((acc, r) => acc + r.total, 0)

    const quitacao = await QuitacaoFolha.findOneAndUpdate(
      { colaborador: colaboradorId, mes: mesInt },
      { total, observacao: observacao || '', registradaPor: req.user._id },
      { upsert: true, new: true }
    )

    await Log.create({
      usuario: req.user._id,
      nomeUsuario: req.user.nome,
      acao: 'folha_quitada',
      detalhes: `Folha de ${colaborador.nome} quitada — ${mesInt} — R$${total.toFixed(2)}`,
      referencia: quitacao._id,
    })

    res.json({ quitacao, mensagem: `Conta de ${colaborador.nome} quitada com sucesso` })
  } catch (error) {
    logger.error('Erro ao quitar folha:', error)
    res.status(500).json({ mensagem: 'Erro ao quitar conta' })
  }
})

// DELETE /retiradas/quitar/:colaboradorId — desfaz quitação de um mês
router.delete('/quitar/:colaboradorId', async (req, res) => {
  try {
    const { mes } = req.query
    if (!mes) return res.status(400).json({ mensagem: 'mes é obrigatório' })
    await QuitacaoFolha.findOneAndDelete({ colaborador: req.params.colaboradorId, mes: parseInt(mes) })
    res.json({ mensagem: 'Quitação desfeita' })
  } catch (error) {
    logger.error('Erro ao desfazer quitação:', error)
    res.status(500).json({ mensagem: 'Erro ao desfazer quitação' })
  }
})

// DELETE /retiradas/:id — estorna e remove
router.delete('/:id', async (req, res) => {
  const session = await mongoose.startSession()
  try {
    let encontrada = true
    await session.withTransaction(async () => {
      const retirada = await Retirada.findById(req.params.id).session(session)
      if (!retirada) { encontrada = false; return }

      for (const item of retirada.itens) {
        await Produto.findByIdAndUpdate(item.produto, { $inc: { estoque: item.quantidade } }, { session })
      }
      await Retirada.findByIdAndDelete(req.params.id, { session })
    })
    if (!encontrada) return res.status(404).json({ mensagem: 'Retirada não encontrada' })
    res.json({ mensagem: 'Retirada estornada e removida' })
  } catch (error) {
    logger.error('Erro ao deletar retirada:', error)
    res.status(500).json({ mensagem: 'Erro ao remover retirada' })
  } finally {
    session.endSession()
  }
})

module.exports = router
