const logger = require('../config/logger')
const socket = require('../config/socket')
const Caixa = require('../models/Caixa')
const Log = require('../models/Log')

const abrirCaixa = async (req, res) => {
  try {
    const caixaAberto = await Caixa.findOne({ status: 'aberto' })
    if (caixaAberto) return res.status(400).json({ mensagem: 'Já existe um caixa aberto. Feche-o antes de abrir um novo.' })
    const { saldoInicial = 0 } = req.body
    if (typeof saldoInicial !== 'number' || !Number.isFinite(saldoInicial) || saldoInicial < 0) {
      return res.status(400).json({ mensagem: 'Saldo inicial inválido' })
    }
    const caixa = await Caixa.create({ abertoPor: req.user._id, saldoInicial })
    await Log.create({
      usuario: req.user._id, nomeUsuario: req.user.nome,
      acao: 'caixa_aberto',
      detalhes: `Caixa aberto com saldo inicial de R$${saldoInicial}`,
      referencia: caixa._id
    })
    socket.emit('caixa:aberto', { abertoPor: req.user.nome, saldoInicial })
    res.status(201).json({ caixa, mensagem: 'Caixa aberto com sucesso' })
  } catch (error) {
    // Índice único parcial em {status:'aberto'} barra abertura dupla concorrente
    // (dois cliques/terminais) que a checagem findOne acima sozinha não pega.
    if (error.code === 11000) {
      return res.status(400).json({ mensagem: 'Já existe um caixa aberto. Feche-o antes de abrir um novo.' })
    }
    logger.error('Erro ao abrir caixa:', error)
    res.status(500).json({ mensagem: 'Erro ao abrir caixa' })
  }
}

const fecharCaixa = async (req, res) => {
  try {
    const { saldoContado } = req.body
    const caixa = await Caixa.findOne({ _id: req.params.id, status: 'aberto' })
    if (!caixa) return res.status(400).json({ mensagem: 'Caixa não encontrado ou já fechado' })
    const totalSangrias = caixa.sangrias.reduce((acc, s) => acc + s.valor, 0)
    // saldoFinal é o dinheiro físico esperado na gaveta — só entra o que foi
    // recebido em espécie (totalDinheiro já inclui a parte em dinheiro de pagamentos
    // mistos). Usar totalVendas aqui contava pix/débito/crédito/fiado como se
    // fossem dinheiro e deixava a diferença de caixa sempre errada.
    const saldoFinal = caixa.saldoInicial + caixa.totalDinheiro - totalSangrias
    const diferenca = saldoContado - saldoFinal
    caixa.status = 'fechado'
    caixa.fechadoEm = new Date()
    caixa.fechadoPor = req.user._id
    caixa.saldoFinal = saldoFinal
    caixa.saldoContado = saldoContado
    caixa.diferenca = diferenca
    await caixa.save()
    await Log.create({
      usuario: req.user._id, nomeUsuario: req.user.nome,
      acao: 'caixa_fechado',
      detalhes: `Caixa fechado. Vendas: R$${caixa.totalVendas}. Diferença: R$${diferenca}`,
      referencia: caixa._id
    })
    socket.emit('caixa:fechado', { fechadoPor: req.user.nome, diferenca })
    res.json({ caixa, mensagem: 'Caixa fechado com sucesso' })
  } catch (error) {
    logger.error('Erro ao fechar caixa:', error)
    res.status(500).json({ mensagem: 'Erro ao fechar caixa' })
  }
}

const registrarSangria = async (req, res) => {
  try {
    const { valor, motivo } = req.body
    if (typeof valor !== 'number' || !Number.isFinite(valor) || valor <= 0) {
      return res.status(400).json({ mensagem: 'Valor da sangria inválido' })
    }
    const caixa = await Caixa.findOne({ status: 'aberto' })
    if (!caixa) return res.status(400).json({ mensagem: 'Não há caixa aberto para registrar sangria' })

    // Clique duplo/duplo toque no botão (comum em tela de PDV) já causou sangria
    // duplicada em produção -- duas entradas idênticas a ~100ms de diferença. O
    // guard no frontend (desabilitar o botão) resolve o caso comum, mas aqui é
    // defesa extra: recusa um segundo POST com valor+motivo+usuário iguais chegando
    // a poucos segundos do anterior, mesmo vindo de uma aba/retry diferente.
    const agora = Date.now()
    const duplicada = caixa.sangrias.find(s =>
      s.valor === valor &&
      s.motivo === motivo &&
      s.registradoPor.toString() === req.user._id.toString() &&
      (agora - new Date(s.em).getTime()) < 10_000
    )
    if (duplicada) {
      logger.warn(`Sangria duplicada bloqueada: caixa ${caixa._id}, valor=${valor}, motivo="${motivo}", usuario=${req.user.nome}`)
      return res.status(409).json({ mensagem: 'Essa sangria já foi registrada há poucos segundos — evite registrar duas vezes.' })
    }

    caixa.sangrias.push({ valor, motivo, registradoPor: req.user._id })
    await caixa.save()
    await Log.create({
      usuario: req.user._id, nomeUsuario: req.user.nome,
      acao: 'sangria',
      detalhes: `Sangria R$${valor} — ${motivo}`,
      referencia: caixa._id
    })
    socket.emit('caixa:sangria', { registradoPor: req.user.nome, valor, motivo })
    res.json({ mensagem: 'Sangria registrada', caixa })
  } catch (error) {
    logger.error('Erro ao registrar sangria:', error)
    res.status(500).json({ mensagem: 'Erro ao registrar sangria' })
  }
}

const caixaAtual = async (req, res) => {
  try {
    const caixa = await Caixa.findOne({ status: 'aberto' }).populate('abertoPor', 'nome')
    res.json({ caixa: caixa || null })
  } catch (error) {
    logger.error('Erro ao buscar caixa:', error)
    res.status(500).json({ mensagem: 'Erro ao buscar caixa' })
  }
}

const listarAbertos = async (req, res) => {
  try {
    const caixas = await Caixa.find({ status: 'aberto' }).populate('abertoPor', 'nome perfil').sort({ abertoEm: 1 })
    res.json({ caixas })
  } catch (error) {
    logger.error('Erro ao listar caixas abertos:', error)
    res.status(500).json({ mensagem: 'Erro ao listar caixas abertos' })
  }
}

const listarHistorico = async (req, res) => {
  try {
    const { page = 1, limit = 10 } = req.query
    const caixas = await Caixa.find({ status: 'fechado' })
      .populate('abertoPor', 'nome')
      .populate('fechadoPor', 'nome')
      .sort({ fechadoEm: -1 })
      .limit(Number(limit))
      .skip((Number(page) - 1) * Number(limit))
    const total = await Caixa.countDocuments({ status: 'fechado' })
    res.json({ caixas, total, paginas: Math.ceil(total / Number(limit)) })
  } catch (error) {
    logger.error('Erro ao listar histórico de caixas:', error)
    res.status(500).json({ mensagem: 'Erro ao buscar histórico' })
  }
}

module.exports = { abrirCaixa, fecharCaixa, registrarSangria, caixaAtual, listarAbertos, listarHistorico }