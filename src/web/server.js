'use strict'

// Painel local: API JSON + o painel React já compilado (pasta dist, gerada no npm install).
// A API só lê, exceto: disparar captura, gerar exportação, reprocessar uma nota e, só no
// próprio computador, cadastrar clientes (certificado e senha nunca passam pela rede).

const crypto = require('node:crypto')
const fs = require('node:fs')
const http = require('node:http')
const path = require('node:path')
const archiver = require('archiver')
const express = require('express')
const { COLUNAS_PUBLICAS, DA_CARTEIRA } = require('../services/clientes')
const { diasParaVencer } = require('../certificado')
const { consultarCadastro } = require('../sefaz/consultaCadastro')
const { descriptografar } = require('../crypto')
const { detalharNfe, detalharNfse, detalharCte } = require('../services/detalheNota')
const { montarPlanilhaDoMes } = require('../services/planilhaMes')
const { gerarDanfse, situacaoDanfse } = require('../services/danfse/gerar')
const { gerarDacte } = require('../services/dacte/gerar')
const { pastaDoCliente, nomeNoZip } = require('../services/armazenamento')

const POR_PAGINA = 50
const HOSTS_LOCAIS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1'])
const ENDERECOS_LOCAIS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])
const ROTA_CERTIFICADO = /^\/(clientes(\/\d{14}\/certificado)?|escritorio(\/certificado)?|procurador\/certificado)$/
const LIMITE_PFX = '300kb' // o .pfx chega em base64 dentro do JSON
const LIMITE_IMPORTACAO = '64mb' // XMLs e ZIPs da tela Importar XMLs, em base64 dentro do JSON
/** Abre a pasta no Explorador do Windows (fora do Windows, no gerenciador de arquivos). */
function abrirNoExplorador(pasta) {
  const [cmd, args] = process.platform === 'win32' ? ['explorer.exe', [pasta]] : [process.platform === 'darwin' ? 'open' : 'xdg-open', [pasta]]
  try {
    require('node:child_process').spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: false }).on('error', () => {}).unref()
  } catch {
    // sem gerenciador de arquivos (servidor sem tela): não há o que abrir
  }
}

// Arquivos da exportação: <CNPJ>[_apelido]_<AAAA-MM>[_NF-e|_NFS-e].zip ou, planilha/relatório soltos,
// <apelido>_<AAAA-MM>_<NF-e|NFS-e|CT-e>.xlsx|.pdf. Só letras, números, '-' e '_' (nada de '/' ou '..').
const PADRAO_EXPORTACAO = /^[A-Za-z0-9-]+(?:_[A-Za-z0-9-]+)*_\d{4}-\d{2}(_(?:NFS?|CT)-e)?\.(zip|xlsx|pdf)$/
const TIPO_DA_EXPORTACAO = { zip: 'application/zip', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', pdf: 'application/pdf' }

class ErroHttp extends Error {
  constructor(status, mensagem) {
    super(mensagem)
    this.status = status
  }
}

function iguaisSemVazarTempo(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest()
  const hb = crypto.createHash('sha256').update(String(b)).digest()
  return crypto.timingSafeEqual(ha, hb)
}

/**
 * @param {object} deps
 * @param {object} deps.ctx        criarContexto(...)
 * @param {object} deps.agendador  criarAgendador(...)
 * @param {Function} [deps.ehLocal] (req) => o pedido veio do próprio computador (troca nos testes)
 * @param {Function} [deps.estoque] () => motor do SPED ({ porta, token } ou { erro }), para onde vai /estoque
 * @param {boolean} [deps.exigirPasta] sem pasta principal escolhida a captura é recusada (o app passa true)
 */
function criarApp({ ctx, agendador, estoque, atualizacao, escolherPasta, exigirPasta = false, ehLocal = (req) => ENDERECOS_LOCAIS.has(req.socket.remoteAddress), pastaPainel = path.join(__dirname, 'dist') }) {
  const { db, config, logger } = ctx
  const app = express()
  app.disable('x-powered-by')
  app.set('etag', false)

  // Cabeçalhos de segurança: nada de fora entra na página.
  app.use((req, res, next) => {
    res.set({
      'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      'Cache-Control': 'no-store',
    })
    next()
  })

  // Painel local: só aceita o próprio PC como Host (barra DNS rebinding).
  const exposto = !HOSTS_LOCAIS.has(config.painelHost)
  app.use((req, res, next) => {
    if (exposto) return next()
    const host = String(req.headers.host || '').replace(/:\d+$/, '')
    if (!HOSTS_LOCAIS.has(host)) return res.status(403).json({ erro: 'Acesso permitido só pelo próprio computador (127.0.0.1).' })
    next()
  })

  // Senha (obrigatória quando o painel está exposto na rede).
  if (config.painelSenha) {
    app.use((req, res, next) => {
      const [tipo, valor] = String(req.headers.authorization || '').split(' ')
      const senha = tipo === 'Basic' && valor ? Buffer.from(valor, 'base64').toString('utf8').replace(/^[^:]*:/, '') : ''
      if (senha && iguaisSemVazarTempo(senha, config.painelSenha)) return next()
      res.set('WWW-Authenticate', 'Basic realm="Smart Fiscal", charset="UTF-8"')
      res.status(401).json({ erro: 'Senha do painel necessária.' })
    })
  }

  // SPED (motor em Python): tudo de /estoque vai para ele, com o token desta execução. Vem antes
  // dos leitores de JSON: o arquivo do cliente passa direto, sem ser lido aqui.
  app.use('/estoque', (req, res) => {
    const motor = estoque?.()
    if (!motor?.porta) return res.status(503).json({ erro: motor?.erro || 'O motor do SPED não está ligado.' })
    if (req.method !== 'GET' && req.get('X-Painel') !== '1') return res.status(403).json({ erro: 'Requisição recusada.' })
    const cabecalhos = { host: `127.0.0.1:${motor.porta}`, 'x-estoque-token': motor.token }
    for (const k of ['content-type', 'content-length']) if (req.headers[k]) cabecalhos[k] = req.headers[k]
    const pedido = http.request({ host: '127.0.0.1', port: motor.porta, method: req.method, path: req.url, headers: cabecalhos }, (r) => {
      res.status(r.statusCode)
      for (const k of ['content-type', 'content-length', 'content-disposition']) if (r.headers[k]) res.set(k, r.headers[k])
      r.pipe(res)
    })
    pedido.on('error', (e) => {
      logger.error('Motor do SPED não respondeu', { rota: req.path, erro: e.message })
      if (!res.headersSent) res.status(502).json({ erro: 'O motor do SPED não respondeu. Feche e abra o Smart Fiscal.' })
    })
    req.pipe(pedido)
  })

  // Cadastro e troca de certificado: recusa quem não está no próprio PC antes de ler o corpo.
  const jsonCertificado = express.json({ limit: LIMITE_PFX })
  app.use('/api', (req, res, next) => {
    if (req.method !== 'POST' || !ROTA_CERTIFICADO.test(req.path)) return next()
    if (!ehLocal(req)) return res.status(403).json({ erro: 'O cadastro de clientes só pode ser feito no próprio computador do sistema.' })
    jsonCertificado(req, res, next)
  })
  // Importar XMLs: só no próprio PC (grava na pasta) e recusa antes de ler um corpo de até 64 MB.
  const jsonImportacao = express.json({ limit: LIMITE_IMPORTACAO })
  app.use('/api', (req, res, next) => {
    if (req.method !== 'POST' || !['/importar', '/fator-r/importar'].includes(req.path)) return next()
    if (!ehLocal(req)) return res.status(403).json({ erro: 'A importação só pode ser feita no próprio computador do sistema.' })
    jsonImportacao(req, res, (err) => {
      if (err?.type === 'entity.too.large') return res.status(413).json({ erro: 'Arquivos grandes demais para uma importação só. Separe em partes menores.' })
      next(err)
    })
  })
  // ZIP das selecionadas e da tela Exportar: até 2.000 ids cabem em 64 KB; o limite maior vale só nestas rotas.
  const jsonZip = express.json({ limit: '64kb' })
  app.use('/api', (req, res, next) => (req.method === 'POST' && ['/notas/zip', '/exportacao/zip'].includes(req.path) ? jsonZip(req, res, next) : next()))
  app.use('/api', express.json({ limit: '10kb' }))

  // Ações (POST) só pelo próprio painel: exige cabeçalho que um formulário de outro site não envia.
  app.use('/api', (req, res, next) => {
    if (req.method !== 'GET' && req.get('X-Painel') !== '1') return res.status(403).json({ erro: 'Requisição recusada.' })
    next()
  })

  // ---------- consultas ----------

  const sql = {
    clientes: db.prepare(`SELECT ${COLUNAS_PUBLICAS} FROM clientes WHERE ${DA_CARTEIRA} ORDER BY razao_social`),
    contagemPorCliente: db.prepare(`SELECT cliente_id,
        COUNT(*) total,
        SUM(CASE WHEN status = 'resumo' AND cancelada = 0 THEN 1 ELSE 0 END) resumo,
        SUM(CASE WHEN status = 'ciencia_enviada' AND cancelada = 0 THEN 1 ELSE 0 END) ciencia,
        SUM(CASE WHEN status = 'ciencia_erro' AND cancelada = 0 THEN 1 ELSE 0 END) ciencia_erro,
        SUM(CASE WHEN status = 'completa' THEN 1 ELSE 0 END) completa,
        SUM(CASE WHEN status = 'ciencia_enviada' AND cancelada = 0 AND tentativas_download >= @maxTentativas THEN 1 ELSE 0 END) esgotadas,
        SUM(CASE WHEN competencia = @competencia THEN 1 ELSE 0 END) no_mes,
        SUM(CASE WHEN competencia = @competencia AND tipo = 'entrada' THEN 1 ELSE 0 END) entradas_no_mes,
        SUM(CASE WHEN competencia = @competencia AND tipo = 'saida' THEN 1 ELSE 0 END) saidas_no_mes
      FROM notas GROUP BY cliente_id`),
    competencias: db.prepare('SELECT DISTINCT competencia FROM notas WHERE competencia IS NOT NULL ORDER BY competencia DESC'),
    // Anos e meses das pastas: só notas com XML, como a lista do mês (as sem XML ficam em "XMLs não baixados").
    mesesDoCliente: db.prepare(`SELECT competencia,
        SUM(tipo = 'entrada') entradas, SUM(tipo = 'saida') saidas, SUM(tipo = 'outro') outros
      FROM notas WHERE cliente_id = @cliente AND competencia IS NOT NULL AND (@modelo IS NULL OR modelo = @modelo) AND status = 'completa'
      GROUP BY competencia ORDER BY competencia DESC`),
    saidasDoMes: db.prepare("SELECT COUNT(*) n FROM notas WHERE tipo = 'saida' AND competencia = ?"),
    nota: db.prepare('SELECT * FROM notas WHERE id = ?'),
    eventosComArquivo: db.prepare('SELECT caminho_xml FROM eventos WHERE chave = ? AND caminho_xml IS NOT NULL ORDER BY tp_evento, n_seq'),
    notaComCliente: db.prepare(`SELECT n.id, n.tipo, n.modelo, n.chave, n.numero, n.serie, n.data_emissao, n.emitente_cnpj, n.emitente_nome, n.emitente_ie,
        n.destinatario_cnpj, n.destinatario_nome, n.valor_total, n.status, n.cancelada, n.situacao_sefaz, n.competencia, n.ciencia_em,
        n.caminho_xml IS NOT NULL tem_xml, c.cnpj cliente_cnpj, COALESCE(c.apelido, c.razao_social) cliente_nome
      FROM notas n JOIN clientes c ON c.id = n.cliente_id WHERE n.id = ?`),
    eventosDaNota: db.prepare('SELECT tp_evento, n_seq, descricao, data_evento, protocolo FROM eventos WHERE chave = ? ORDER BY data_evento, id'),
    ultimaCaptura: db.prepare("SELECT fim FROM execucoes WHERE tipo = 'captura' AND fim IS NOT NULL ORDER BY fim DESC, id DESC LIMIT 1"),
    // O que a última captura de cada cliente trouxe (para a coluna Última captura).
    ultimaCapturaPorCliente: db.prepare(`SELECT cliente_id, c_stat, docs_recebidos, notas_recebidas, eventos_recebidos FROM execucoes
      WHERE id IN (SELECT MAX(id) FROM execucoes WHERE tipo = 'captura' AND fim IS NOT NULL AND erro IS NULL GROUP BY cliente_id)`),
    ultimaCapturaCtePorCliente: db.prepare(`SELECT cliente_id, docs_recebidos, notas_recebidas, eventos_recebidos FROM execucoes
      WHERE id IN (SELECT MAX(id) FROM execucoes WHERE tipo = 'captura_cte' AND fim IS NOT NULL AND erro IS NULL GROUP BY cliente_id)`),
    ultimaCapturaNfsePorCliente: db.prepare(`SELECT cliente_id, docs_recebidos, notas_recebidas, eventos_recebidos FROM execucoes
      WHERE id IN (SELECT MAX(id) FROM execucoes WHERE tipo = 'captura_nfse' AND fim IS NOT NULL AND erro IS NULL GROUP BY cliente_id)`),
    clientePorCnpj: db.prepare('SELECT id, cnpj, papel, tambem_cliente, cert_arquivo FROM clientes WHERE cnpj = ?'),
    ultimaCapturaDoCliente: db.prepare(`SELECT e.id FROM execucoes e JOIN clientes c ON c.id = e.cliente_id
      WHERE c.cnpj = @cnpj AND e.tipo = @tipo AND e.fim IS NOT NULL AND e.erro IS NULL ORDER BY e.id DESC LIMIT 1`),
    ativosNaOrdem: db.prepare("SELECT cnpj FROM clientes WHERE ativo = 1 AND papel = 'cliente' AND cert_arquivo <> '' ORDER BY id"),
    execucoes: db.prepare(`SELECT e.*, c.cnpj, COALESCE(c.apelido, c.razao_social) cliente_nome FROM execucoes e
      LEFT JOIN clientes c ON c.id = e.cliente_id ORDER BY e.id DESC LIMIT 200`),
    zerarTentativas: db.prepare("UPDATE notas SET tentativas_download = 0, atualizado_em = ? WHERE id = ? AND tipo = 'entrada'"),
    reenviarCiencia: db.prepare("UPDATE notas SET status = 'resumo', ciencia_erro = NULL, atualizado_em = ? WHERE id = ? AND tipo = 'entrada'"),
  }

  const agora = () => (ctx.deps.agora ? ctx.deps.agora() : new Date())
  const competenciaAtual = () => new Date(agora().getTime() - 3 * 3600e3).toISOString().slice(0, 7)

  // Captura disparada pelo painel (fora do horário do agendador).
  let capturaManual = null
  // Quem a captura do painel está processando e quem espera (para o painel mostrar o andamento).
  const andamento = { atual: null, fila: [] }
  function capturaOcupada() {
    return !!(capturaManual || agendador.estado().rodandoAgora || ctx.ciclo.cicloEmAndamento() || ctx.pastas.movendoAgora())
  }

  const pastaPendente = () => exigirPasta && !ctx.pastas.temPasta()
  function exigirPastaEscolhida() {
    if (pastaPendente()) throw new ErroHttp(409, 'Escolha a pasta principal na tela Pastas antes de capturar.')
  }

  app.get('/api/resumo', (req, res) => {
    res.json({
      ...ctx.resumo.resumo(),
      ambiente: { producao: config.tpAmb === '1', sefazSimulada: config.sefazMock },
      versao: process.env.SMART_FISCAL_VERSAO || '',
      cadastroLiberado: ehLocal(req),
      backup: ctx.backup.estado(),
      agendador: agendador.estado(),
      ultimaCaptura: sql.ultimaCaptura.get()?.fim ?? null,
      capturaEmAndamento: capturaOcupada(),
      pastaPendente: pastaPendente(),
      capturaProgresso: ctx.ciclo.progresso(),
      limites: { consultasChavePorCiclo: config.maxConsultasChavePorCiclo, tentativasDownload: config.maxTentativasDownload },
    })
  })

  const futuro = (iso) => (iso && new Date(iso).getTime() > agora().getTime() ? iso : null)

  const titularDoProcurador = db.prepare('SELECT titular FROM procuradores WHERE id = ?').pluck()

  app.get('/api/clientes', (req, res) => {
    const contagens = new Map(sql.contagemPorCliente.all({ maxTentativas: config.maxTentativasDownload, competencia: competenciaAtual() }).map((c) => [c.cliente_id, c]))
    const capturas = new Map(sql.ultimaCapturaPorCliente.all().map((e) => [e.cliente_id, e]))
    const capturasNfse = new Map(sql.ultimaCapturaNfsePorCliente.all().map((e) => [e.cliente_id, e]))
    const capturasCte = new Map(sql.ultimaCapturaCtePorCliente.all().map((e) => [e.cliente_id, e]))
    const clientes =
      sql.clientes.all().map((c) => {
        const n = contagens.get(c.id) || {}
        const u = capturas.get(c.id)
        return {
          cnpj: c.cnpj,
          razaoSocial: c.razao_social,
          // O apelido do escritório é o nome da pasta dele ("escritorio"); na lista vale a razão social.
          apelido: c.papel === 'escritorio' ? null : c.apelido,
          escritorio: c.papel === 'escritorio',
          uf: c.uf,
          ativo: !!c.ativo,
          ultNsu: c.ult_nsu,
          maxNsu: c.max_nsu,
          ultimaConsulta: c.ultima_consulta,
          ultimoErro: c.ultimo_erro,
          proximaConsulta: futuro(c.proxima_consulta),
          bloqueadoAte: futuro(c.bloqueado_ate),
          // notas/eventos ficam null nas capturas gravadas antes dessas colunas existirem.
          ultimoRecebido: u ? { cStat: u.c_stat, docs: u.docs_recebidos || 0, notas: u.notas_recebidas, eventos: u.eventos_recebidos } : null,
          nfse: {
            ultimoRecebido: capturasNfse.has(c.id)
              ? { notas: capturasNfse.get(c.id).notas_recebidas || 0, eventos: capturasNfse.get(c.id).eventos_recebidos || 0, docs: capturasNfse.get(c.id).docs_recebidos || 0 }
              : null,
            ultimaConsulta: c.nfse_ultima_consulta,
            proximaConsulta: futuro(c.nfse_proxima_consulta),
            ultimoErro: c.nfse_ultimo_erro,
          },
          cte: {
            ultimoRecebido: capturasCte.has(c.id)
              ? { notas: capturasCte.get(c.id).notas_recebidas || 0, eventos: capturasCte.get(c.id).eventos_recebidos || 0, docs: capturasCte.get(c.id).docs_recebidos || 0 }
              : null,
            ultimaConsulta: c.cte_ultima_consulta,
            proximaConsulta: futuro(c.cte_proxima_consulta),
            bloqueadoAte: futuro(c.cte_bloqueado_ate),
            ultimoErro: c.cte_ultimo_erro,
          },
          // Busca automática ligada por tipo de nota (os horários pulam o que estiver desligado).
          automatica: { nfe: c.auto_nfe !== 0, nfse: c.auto_nfse !== 0, cte: c.auto_cte !== 0 },
          notasTotal: n.total || 0,
          temCertificado: !!c.cert_arquivo,
          // Sem A1: o procurador que já mostrou ter procuração para o cliente (descoberto na captura de NFS-e).
          procurador: !c.cert_arquivo && c.procurador_id ? titularDoProcurador.get(c.procurador_id) || null : null,
          certValidade: c.cert_validade,
          certDias: c.cert_validade ? diasParaVencer(c.cert_validade, agora()) : null,
          notas: {
            resumo: n.resumo || 0,
            ciencia: n.ciencia || 0,
            cienciaErro: n.ciencia_erro || 0,
            completa: n.completa || 0,
            esgotadas: n.esgotadas || 0,
            noMes: n.no_mes || 0,
            entradasNoMes: n.entradas_no_mes || 0,
            saidasNoMes: n.saidas_no_mes || 0,
          },
        }
      })
    res.json({ clientes, capturandoAgora: andamento.atual || ctx.ciclo.progresso()?.cnpj || null, filaCaptura: [...andamento.fila] })
  })

  app.get('/api/clientes/:cnpj/meses', (req, res) => {
    const cliente = sql.clientePorCnpj.get(req.params.cnpj)
    if (!cliente || (cliente.papel !== 'cliente' && !cliente.tambem_cliente)) throw new ErroHttp(404, 'Cliente não cadastrado.')
    const anos = []
    const modelo = req.query.modelo || null
    if (modelo && !['nfe', 'nfse', 'cte'].includes(modelo)) throw new ErroHttp(400, 'Modelo inválido.')
    for (const m of sql.mesesDoCliente.all({ cliente: cliente.id, modelo })) {
      const ano = Number(m.competencia.slice(0, 4))
      let grupo = anos[anos.length - 1]
      if (!grupo || grupo.ano !== ano) anos.push((grupo = { ano, entradas: 0, saidas: 0, outros: 0, meses: [] }))
      grupo.entradas += m.entradas
      grupo.saidas += m.saidas
      grupo.outros += m.outros
      grupo.meses.push({ mes: Number(m.competencia.slice(5, 7)), entradas: m.entradas, saidas: m.saidas, outros: m.outros })
    }
    res.json(anos)
  })

  app.get('/api/competencias', (req, res) => {
    res.json(sql.competencias.all().map((c) => c.competencia))
  })

  const FILTROS_STATUS = {
    resumo: "n.status = 'resumo' AND n.cancelada = 0",
    ciencia_enviada: "n.status = 'ciencia_enviada' AND n.cancelada = 0",
    ciencia_erro: "n.status = 'ciencia_erro' AND n.cancelada = 0",
    completa: "n.status = 'completa' AND n.cancelada = 0",
    sem_xml: "n.status <> 'completa' AND n.cancelada = 0",
    // Lista do mês: só notas com XML (completas e canceladas que têm o XML).
    com_xml: "n.status = 'completa'",
    cancelada_com_xml: "n.status = 'completa' AND n.cancelada = 1",
    aguardando_xml: "n.status = 'ciencia_enviada' AND n.cancelada = 0 AND n.tentativas_download < @maxTentativas",
    esgotada: "n.status = 'ciencia_enviada' AND n.cancelada = 0 AND n.tentativas_download >= @maxTentativas",
    cancelada: 'n.cancelada = 1',
  }

  const COLUNAS_ORDEM = {
    tipo: 'n.tipo',
    numero: 'CAST(n.numero AS INTEGER)',
    emissao: 'n.data_emissao',
    emitente_cnpj: 'n.emitente_cnpj',
    emitente_nome: 'n.emitente_nome',
    destinatario_cnpj: 'n.destinatario_cnpj',
    valor: 'n.valor_total',
  }
  const ORDENS = { 'emissao-desc': 'n.data_emissao DESC, n.id DESC' }
  const MAX_IDS = 2001

  // LIKE com escape no nome e, com 3+ dígitos, no CNPJ de emitente ou destinatário
  function filtroContraparte(valor, p) {
    const termo = String(valor).trim().slice(0, 100)
    const digitos = termo.replace(/\D/g, '')
    const k = Object.keys(p).length
    p[`ct${k}`] = `%${termo.replace(/[\\%_]/g, (m) => '\\' + m)}%`
    let cnpj = ''
    if (digitos.length >= 3) {
      p[`ct${k}Cnpj`] = `%${digitos}%`
      cnpj = ` OR n.emitente_cnpj LIKE @ct${k}Cnpj OR n.destinatario_cnpj LIKE @ct${k}Cnpj`
    }
    return `(n.emitente_nome LIKE @ct${k} ESCAPE '\\' OR n.destinatario_nome LIKE @ct${k} ESCAPE '\\'${cnpj})`
  }

  app.get('/api/notas', (req, res) => {
    const q = req.query
    const where = []
    const p = { maxTentativas: config.maxTentativasDownload }
    if (q.cnpj) {
      where.push('c.cnpj = @cnpj')
      p.cnpj = String(q.cnpj).replace(/\D/g, '')
    }
    if (q.tipo && !['entrada', 'saida', 'outro'].includes(q.tipo)) throw new ErroHttp(400, 'Tipo inválido.')
    if (q.modelo && !['nfe', 'nfse', 'cte'].includes(q.modelo)) throw new ErroHttp(400, 'Modelo inválido.')
    if (q.competencia) {
      if (!/^\d{4}-\d{2}$/.test(q.competencia)) throw new ErroHttp(400, 'Competência inválida (use AAAA-MM).')
      where.push('n.competencia = @competencia')
      p.competencia = q.competencia
    }
    // Só as notas que chegaram na última captura do modelo (link "Ver notas" da tela Capturar).
    if (q.novas === '1') {
      if (!q.cnpj || !['nfe', 'nfse', 'cte'].includes(q.modelo)) throw new ErroHttp(400, 'Informe o cliente e o modelo.')
      const ultima = sql.ultimaCapturaDoCliente.get({ cnpj: p.cnpj, tipo: { nfse: 'captura_nfse', cte: 'captura_cte' }[q.modelo] || 'captura' })
      where.push('n.captura_id = @captura')
      p.captura = ultima?.id ?? -1
    }
    if (q.status) {
      if (!FILTROS_STATUS[q.status]) throw new ErroHttp(400, 'Filtro de estado inválido.')
      where.push(FILTROS_STATUS[q.status])
    }
    const contraparte = q.contraparte || q.emitente
    if (contraparte) where.push(filtroContraparte(contraparte, p))
    if (q.busca) {
      const termo = String(q.busca).trim().slice(0, 100)
      let clausula = filtroContraparte(termo, p)
      if (/^\d{1,9}$/.test(termo)) {
        clausula = `(${clausula} OR CAST(n.numero AS INTEGER) = @buscaNumero)`
        p.buscaNumero = Number(termo)
      }
      where.push(clausula)
    }
    for (const [campo, op] of [['valorMin', '>='], ['valorMax', '<=']]) {
      if (q[campo] === undefined || q[campo] === '') continue
      const v = Number(String(q[campo]).replace(/\./g, '').replace(',', '.'))
      if (!Number.isFinite(v)) throw new ErroHttp(400, 'Valor inválido.')
      where.push(`n.valor_total ${op} @${campo}`)
      p[campo] = v
    }
    // Cada contagem respeita o outro filtro: Entradas/Saídas seguem o modelo escolhido, e NF-e/NFS-e seguem o tipo.
    const clausulaTipo = q.tipo ? 'n.tipo = @tipo' : null
    const clausulaModelo = q.modelo ? 'n.modelo = @modelo' : null
    if (q.tipo) p.tipo = q.tipo
    if (q.modelo) p.modelo = q.modelo
    const contar = (coluna, extra) => {
      const w = [...where, extra].filter(Boolean)
      return db.prepare(`SELECT n.${coluna} valor, COUNT(*) qtd FROM notas n JOIN clientes c ON c.id = n.cliente_id ${w.length ? `WHERE ${w.join(' AND ')}` : ''} GROUP BY n.${coluna}`).all(p)
    }
    const contagemTipo = { entradas: 0, saidas: 0, outros: 0 }
    for (const l of contar('tipo', clausulaModelo)) {
      if (l.valor === 'entrada') contagemTipo.entradas = l.qtd
      else if (l.valor === 'saida') contagemTipo.saidas = l.qtd
      else if (l.valor === 'outro') contagemTipo.outros = l.qtd
    }
    const contagemModelo = { nfe: 0, nfse: 0, cte: 0 }
    for (const l of contar('modelo', clausulaTipo)) if (l.valor in contagemModelo) contagemModelo[l.valor] = l.qtd
    // Pastas do mês (NF-e/NFS-e → Entradas/Saídas) só precisam dos números.
    if (q.somenteContagem === '1') return res.json({ contagemTipo, contagemModelo })
    if (clausulaTipo) where.push(clausulaTipo)
    if (clausulaModelo) where.push(clausulaModelo)
    const filtro = where.length ? `WHERE ${where.join(' AND ')}` : ''
    let ordem = ORDENS['emissao-desc']
    if (q.ordem !== undefined && q.ordem !== '') {
      const m = /^([a-z_]+)-(asc|desc)$/.exec(String(q.ordem))
      if (!m || !COLUNAS_ORDEM[m[1]]) throw new ErroHttp(400, 'Ordenação inválida.')
      ordem = `${COLUNAS_ORDEM[m[1]]} ${m[2].toUpperCase()}, n.id ${m[2].toUpperCase()}`
    }
    if (q.somenteIds === '1') {
      const ids = db.prepare(`SELECT n.id FROM notas n JOIN clientes c ON c.id = n.cliente_id ${filtro} ORDER BY ${ordem} LIMIT ${MAX_IDS}`).all(p)
      return res.json({ ids: ids.map((l) => l.id) })
    }
    const pagina = Math.max(1, Number.parseInt(q.pagina, 10) || 1)
    const base = `FROM notas n JOIN clientes c ON c.id = n.cliente_id ${filtro}`
    const total = db.prepare(`SELECT COUNT(*) n, COALESCE(SUM(n.valor_total), 0) valor ${base}`).get(p)
    const notas = db
      .prepare(`SELECT n.id, n.tipo, n.modelo, n.destinatario_cnpj, n.destinatario_nome, n.chave, n.numero, n.serie, n.data_emissao, n.emitente_cnpj, n.emitente_nome, n.valor_total, n.status,
          n.cancelada, n.competencia, n.ciencia_em, n.ciencia_erro, n.tentativas_download, n.exportada_em,
          n.caminho_xml IS NOT NULL tem_xml, c.cnpj cliente_cnpj, COALESCE(c.apelido, c.razao_social) cliente_nome
        ${base} ORDER BY ${ordem} LIMIT ${POR_PAGINA} OFFSET @offset`)
      .all({ ...p, offset: (pagina - 1) * POR_PAGINA })
    res.json({ total: total.n, valorTotal: total.valor, pagina, porPagina: POR_PAGINA, limiteTentativas: config.maxTentativasDownload, contagemTipo, contagemModelo, notas })
  })

  function notaOu404(id) {
    const nota = /^\d{1,12}$/.test(id) ? sql.nota.get(Number(id)) : null
    if (!nota) throw new ErroHttp(404, 'Nota não encontrada.')
    return nota
  }

  // Arquivo dentro da pasta esperada (nunca segue caminho para fora dela).
  function dentroDe(pasta, relativo) {
    const base = path.resolve(pasta)
    const alvo = path.resolve(base, relativo)
    return alvo.startsWith(base + path.sep) ? alvo : null
  }

  app.get('/api/notas/:id/xml', (req, res) => {
    const nota = notaOu404(req.params.id)
    const arquivo = nota.caminho_xml && dentroDe(config.pastaXmls, nota.caminho_xml)
    if (!arquivo || !fs.existsSync(arquivo)) throw new ErroHttp(404, 'Esta nota ainda não tem o XML completo.')
    res.set('Content-Type', 'application/xml; charset=utf-8')
    res.attachment(nomeNoZip(nota))
    fs.createReadStream(arquivo).pipe(res)
  })

  // DANFSe (PDF) da NFS-e, gerado do XML na hora (NT 008/2026). NF-e não tem: o DANFE é a tela "Ver nota".
  app.get('/api/notas/:id/pdf', async (req, res) => {
    const nota = notaOu404(req.params.id)
    if (nota.modelo !== 'nfse' && nota.modelo !== 'cte') throw new ErroHttp(404, 'O PDF (DANFSe ou DACTE) é só para NFS-e e CT-e.')
    const arquivo = nota.caminho_xml && dentroDe(config.pastaXmls, nota.caminho_xml)
    if (!arquivo || !fs.existsSync(arquivo)) throw new ErroHttp(404, 'O XML desta nota não foi encontrado na pasta de XMLs.')
    const tipos = db.prepare('SELECT tp_evento FROM eventos WHERE chave = ?').all(nota.chave).map((e) => e.tp_evento)
    const xml = fs.readFileSync(arquivo, 'utf8')
    const pdf = nota.modelo === 'cte'
      ? await gerarDacte(xml, { situacao: nota.cancelada ? 'cancelado' : 'autorizado' })
      : await gerarDanfse(xml, { situacao: situacaoDanfse(nota, tipos) })
    res.set('Content-Type', 'application/pdf')
    res.attachment(nomeNoZip(nota).replace(/\.xml$/, '.pdf'))
    res.send(pdf)
  })

  // Planilha do mês (abas NF-e, NFS-e e Retenções) para baixar na hora; não marca nada como exportado.
  app.get('/api/planilha', async (req, res) => {
    const competencia = String(req.query.competencia || '')
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(competencia)) throw new ErroHttp(400, 'Competência inválida (use AAAA-MM).')
    const cliente = db.prepare(`SELECT * FROM clientes WHERE cnpj = ? AND ${DA_CARTEIRA}`).get(String(req.query.cnpj || '').replace(/\D/g, ''))
    if (!cliente) throw new ErroHttp(404, 'Cliente não cadastrado.')
    const notas = db.prepare('SELECT * FROM notas WHERE cliente_id = ? AND competencia = ? ORDER BY modelo, tipo, data_emissao').all(cliente.id, competencia)
    const lerXml = (n) => {
      const arquivo = n.caminho_xml && dentroDe(config.pastaXmls, n.caminho_xml)
      return arquivo && fs.existsSync(arquivo) ? fs.readFileSync(arquivo, 'utf8') : null
    }
    const xlsx = await montarPlanilhaDoMes({ notas, lerXml })
    res.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    res.attachment(`${pastaDoCliente(cliente)}_${competencia}.xlsx`)
    res.send(xlsx)
  })

  // XML da nota + eventos da chave que têm arquivo (cancelamento, carta de correção), num ZIP.
  app.get('/api/notas/:id/xml-eventos', (req, res) => {
    const nota = notaOu404(req.params.id)
    const arquivo = nota.caminho_xml && dentroDe(config.pastaXmls, nota.caminho_xml)
    if (!arquivo || !fs.existsSync(arquivo)) throw new ErroHttp(404, 'Esta nota ainda não tem o XML completo.')
    const eventos = sql.eventosComArquivo
      .all(nota.chave)
      .map((e) => dentroDe(config.pastaXmls, e.caminho_xml))
      .filter((a) => a && fs.existsSync(a))
    // "Baixar XML": sem evento vai o XML solto; com evento, um ZIP com a nota e os eventos.
    const nome = nomeNoZip(nota).replace(/\.xml$/, '') // <chave>-nfe, -nfse ou -cte
    if (!eventos.length) {
      res.set('Content-Type', 'application/xml')
      res.set('Content-Disposition', `attachment; filename="${nome}.xml"`)
      return fs.createReadStream(arquivo).pipe(res)
    }
    res.set('Content-Type', 'application/zip')
    res.set('Content-Disposition', `attachment; filename="${nome}-eventos.zip"`)
    const zip = archiver('zip', { zlib: { level: 9 } })
    zip.on('error', (e) => {
      logger.error('Falha ao montar o ZIP da nota com eventos', { erro: e.message })
      res.destroy(e)
    })
    zip.pipe(res)
    zip.append(fs.createReadStream(arquivo), { name: `${nome}.xml` })
    for (const a of eventos) zip.append(fs.createReadStream(a), { name: path.basename(a) })
    zip.finalize()
  })

  // Tela "Ver nota": dados do banco, XML lido (se houver) e eventos da chave.
  app.get('/api/notas/:id/detalhe', (req, res) => {
    const nota = notaOu404(req.params.id)
    let nfe = null
    let nfse = null
    let cte = null
    let erroXml = null
    if (nota.caminho_xml) {
      const arquivo = dentroDe(config.pastaXmls, nota.caminho_xml)
      if (!arquivo || !fs.existsSync(arquivo)) erroXml = 'O arquivo XML desta nota não foi encontrado na pasta de XMLs.'
      else {
        const xml = fs.readFileSync(arquivo, 'utf8')
        if (nota.modelo === 'nfse') nfse = detalharNfse(xml)
        else if (nota.modelo === 'cte') cte = detalharCte(xml)
        else nfe = detalharNfe(xml)
        if (!nfe && !nfse && !cte) erroXml = 'Não foi possível ler o XML desta nota.'
      }
    }
    res.json({ nota: sql.notaComCliente.get(nota.id), nfe, nfse, cte, erroXml, eventos: sql.eventosDaNota.all(nota.chave) })
  })

  app.post('/api/notas/:id/reprocessar', (req, res) => {
    const nota = notaOu404(req.params.id)
    if (nota.tipo === 'saida') throw new ErroHttp(409, 'Nota de saída não passa por ciência nem download.')
    if (nota.cancelada) throw new ErroHttp(409, 'Nota cancelada: não há o que reprocessar.')
    if (nota.status === 'ciencia_enviada') {
      sql.zerarTentativas.run(agora().toISOString(), nota.id)
      logger.info('Download reprocessado pelo painel', { chave: nota.chave })
      return res.json({ ok: true, mensagem: 'O download será tentado de novo na próxima captura.' })
    }
    if (nota.status === 'ciencia_erro') {
      sql.reenviarCiencia.run(agora().toISOString(), nota.id)
      logger.info('Nota com erro na ciência volta a aguardar a ciência do cliente', { chave: nota.chave })
      return res.json({ ok: true, mensagem: 'A nota volta a aguardar a ciência do cliente.' })
    }
    throw new ErroHttp(409, 'Só dá para reprocessar notas com ciência enviada ou com erro na ciência.')
  })

  const MAX_CNPJS_CAPTURA = 500

  // NF-e, NFS-e e/ou CT-e; sem o campo, todos.
  function modelosDaCaptura(modelos) {
    if (modelos === undefined) return ['nfe', 'nfse', 'cte']
    if (!Array.isArray(modelos) || !modelos.length || modelos.some((m) => !['nfe', 'nfse', 'cte'].includes(m))) {
      throw new ErroHttp(400, 'Escolha NF-e, NFS-e e/ou CT-e.')
    }
    return [...new Set(modelos)]
  }

  function capturaDeLista(cnpjsBrutos, res, modelos) {
    if (!Array.isArray(cnpjsBrutos) || cnpjsBrutos.length < 1 || cnpjsBrutos.length > MAX_CNPJS_CAPTURA) {
      throw new ErroHttp(400, `Informe de 1 a ${MAX_CNPJS_CAPTURA} CNPJs para capturar.`)
    }
    const cnpjs = [...new Set(cnpjsBrutos.map((c) => String(c).replace(/\D/g, '')))]
    for (const cnpj of cnpjs) {
      const cliente = sql.clientePorCnpj.get(cnpj)
      if (!cliente) throw new ErroHttp(404, `Cliente ${cnpj} não cadastrado.`)
      if (!cliente.cert_arquivo && !ctx.clientes.obterProcurador()) throw new ErroHttp(400, `Cliente ${cnpj} está sem certificado: cadastre o A1 para capturar.`)
      if (cliente.papel === 'escritorio' && !cliente.tambem_cliente) throw new ErroHttp(400, 'O escritório é capturado sempre junto; não o marque na lista.')
    }
    exigirPastaEscolhida()
    if (capturaOcupada()) throw new ErroHttp(409, 'Já existe uma captura em andamento. Aguarde terminar.')
    const escritorio = ctx.clientes.obterEscritorio()
    const marcados = new Set(cnpjs)
    const escritorioNaFila = escritorio?.ativo && (modelos.includes('nfe') || (escritorio.tambem_cliente && marcados.has(escritorio.cnpj)))
    andamento.fila = [
      ...(escritorioNaFila ? [escritorio.cnpj] : []),
      ...sql.ativosNaOrdem.all().map((c) => c.cnpj).filter((c) => marcados.has(c)),
    ]
    const aoIniciarCliente = (cnpj) => {
      andamento.fila = andamento.fila.filter((c) => c !== cnpj)
      andamento.atual = cnpj
    }
    capturaManual = Promise.resolve(ctx.ciclo.executarCiclo({ cnpjs, aoIniciarCliente, modelos }))
      .then((r) => {
        if (r?.ok === false) logger.error('Captura pelo painel não rodou', { erro: r.erro })
        else logger.info('Captura pelo painel terminada', { clientes: r?.clientes?.length ?? 0, comErro: r?.clientes?.filter((c) => c.erro).length ?? 0 })
      })
      .catch((e) => logger.error('Erro na captura pelo painel', { erro: e.message }))
      .finally(() => {
        capturaManual = null
        andamento.atual = null
        andamento.fila = []
      })
    logger.info('Captura dos clientes marcados disparada pelo painel', { clientes: cnpjs.length })
    res.status(202).json({ ok: true, mensagem: `Captura de ${cnpjs.length} clientes iniciada.` })
  }

  // Importar XMLs de NF-e, CT-e e NFS-e obtidos fora do app; a geração (PDF, Excel, ZIP) roda depois no organizador.
  app.post('/api/importar', (req, res) => {
    if (pastaPendente()) throw new ErroHttp(409, 'Escolha a pasta principal na tela Pastas antes de importar.')
    if (capturaOcupada()) throw new ErroHttp(409, 'Espere a captura terminar para importar.')
    const lista = Array.isArray(req.body?.arquivos) ? req.body.arquivos : []
    const arquivos = lista
      .filter((a) => a && typeof a.nome === 'string' && typeof a.base64 === 'string')
      .map((a) => ({ nome: path.basename(a.nome), bytes: Buffer.from(a.base64, 'base64') }))
    if (!arquivos.length) throw new ErroHttp(400, 'Arraste ao menos um arquivo XML ou ZIP.')
    const r = ctx.importacao.importar(arquivos)
    if (r.clientesAfetados.length) ctx.organizador.agendar({ conferirArquivos: true })
    res.json(r)
  })

  // Fator R: PDFs da folha (Fortes Pessoal) → tabela de 12 meses. O envio passa pela mesma barreira do Importar XMLs.
  function mesOpcional(valor) {
    if (valor === undefined || valor === '') return undefined
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(String(valor))) throw new ErroHttp(400, 'Mês inválido (use AAAA-MM).')
    return String(valor)
  }
  app.get('/api/fator-r', (req, res) => res.json(ctx.fatorR.listar(mesOpcional(req.query.ate))))
  app.post('/api/fator-r/importar', async (req, res) => {
    const lista = Array.isArray(req.body?.arquivos) ? req.body.arquivos : []
    const arquivos = lista.filter((a) => a && typeof a.nome === 'string' && typeof a.base64 === 'string')
    if (!arquivos.length) throw new ErroHttp(400, 'Arraste ao menos um PDF ou ZIP.')
    res.json(await ctx.fatorR.importar(arquivos))
  })
  app.post('/api/fator-r/excluir', (req, res) => {
    exigirLocal(req)
    if (!ctx.fatorR.excluir(String(req.body?.cnpj || ''))) throw new ErroHttp(404, 'Empresa não encontrada no Fator R.')
    res.json({ ok: true })
  })
  app.post('/api/fator-r/planilha', async (req, res) => {
    const ate = mesOpcional(req.body?.ate)
    const xlsx = await ctx.fatorR.planilha(ate)
    if (!xlsx) throw new ErroHttp(404, 'Envie os PDFs da folha antes de baixar o Excel.')
    res.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    res.attachment(`Fator_R${ate ? `_${ate}` : ''}.xlsx`)
    res.send(xlsx)
  })

  // Inscrição estadual pela consulta cadastro da SEFAZ (botão "Preencher pelo CNPJ" do Converter inventário).
  // Qualquer A1 no prazo serve: o da própria empresa, se ela é cliente; senão o do escritório; senão o de outro cliente.
  const certificadosParaConsulta = db.prepare(`SELECT cnpj, cert_arquivo, cert_senha_enc, cert_validade FROM clientes WHERE cert_arquivo <> ''
    ORDER BY (cnpj = ?) DESC, (papel = 'escritorio') DESC, id`)
  app.get('/api/consulta-ie', async (req, res) => {
    if (!ehLocal(req)) throw new ErroHttp(403, 'A consulta da inscrição estadual só pode ser feita no próprio computador do sistema.')
    const cnpj = String(req.query.cnpj || '').replace(/D/g, '')
    const uf = String(req.query.uf || '').trim().toUpperCase()
    if (cnpj.length !== 14) throw new ErroHttp(400, 'Preencha o CNPJ para consultar a inscrição estadual.')
    if (!/^[A-Z]{2}$/.test(uf)) throw new ErroHttp(400, 'Preencha a UF para consultar a inscrição estadual.')
    const cert = certificadosParaConsulta.all(cnpj).find((c) => !c.cert_validade || diasParaVencer(c.cert_validade, new Date()) >= 0)
    if (!cert) throw new ErroHttp(400, 'Cadastre um certificado A1 no prazo (do escritório ou de um cliente) para consultar a inscrição estadual.')
    if (config.sefazMock) return res.json({ ie: '0' + cnpj.slice(0, 8), situacao: '1', nome: null })
    try {
      const pfx = fs.readFileSync(path.join(config.pastaCerts, cert.cert_arquivo))
      res.json(await consultarCadastro({ cnpj, uf, pfx, passphrase: descriptografar(cert.cert_senha_enc, config.masterKey) }))
    } catch (e) {
      throw new ErroHttp(400, e.message)
    }
  })

  // Buscar notas antigas: fila de chaves de NF-e baixadas pela SVRS com o certificado do cliente, uma por minuto.
  function exigirLocalBusca(req) {
    if (!ehLocal(req)) throw new ErroHttp(403, 'A busca de notas antigas só pode ser feita no próprio computador do sistema.')
  }

  app.get('/api/busca-antiga', (req, res) => {
    exigirLocalBusca(req)
    const texto = (k) => (typeof req.query[k] === 'string' && req.query[k] ? req.query[k] : undefined)
    const direcao = ['entrada', 'saida'].includes(texto('direcao')) ? texto('direcao') : undefined
    const filtros = { cnpj: texto('cnpj')?.replace(/\D/g, ''), direcao, situacao: texto('situacao'), de: Number(texto('de')) || 0, limite: Number(texto('limite')) || undefined }
    // Empresas com saídas por período ainda sendo achadas: a fila delas não está concluída, ainda vem nota.
    const achando = new Set((ctx.saidas?.listarPeriodos() || []).filter((p) => p.situacao === 'na-espera' || p.situacao === 'procurando').map((p) => p.cnpj))
    const estado = ctx.buscaAntiga.estado()
    estado.clientes = estado.clientes.map((c) => ({ ...c, achandoNotas: achando.has(c.cnpj) }))
    estado.achandoNotas = achando.size > 0
    res.json({ estado, linhas: ctx.buscaAntiga.listar(filtros) })
  })

  app.post('/api/busca-antiga/cliente-pausa', (req, res) => {
    exigirLocalBusca(req)
    const cliente = sql.clientePorCnpj.get(String(req.body?.cnpj || '').replace(/\D/g, ''))
    if (!cliente) throw new ErroHttp(404, 'Cliente não encontrado.')
    ctx.buscaAntiga.pausarCliente(cliente.id, req.body?.pausada === true)
    // Continuar: as buscas de saída da empresa que esperavam voltam a andar agora, não no próximo horário.
    if (req.body?.pausada !== true) andarSaidas()
    res.json({ ok: true })
  })
  const andarSaidas = () => ctx.saidas?.procurar().catch((e) => logger.warn('Saídas por período falharam', { erro: e.message }))

  // Saídas pelo certificado: descoberta das chaves das NF-e de saída pelo número (consulta de protocolo, cStat 613).
  const clienteDasSaidas = (req) => {
    const cliente = sql.clientePorCnpj.get(String(req.body?.cnpj || '').replace(/\D/g, ''))
    if (!cliente) throw new ErroHttp(404, 'Cliente não encontrado.')
    return cliente
  }
  app.get('/api/saidas', (req, res) => {
    exigirLocalBusca(req)
    const j = ctx.saidas.janela()
    res.json({ clientes: ctx.saidas.listar(), rodando: ctx.saidas.rodando(), periodos: ctx.saidas.listarPeriodos().map(periodoDaApi), janela: { de: mesDaApi(j.de), ate: mesDaApi(j.ate) } })
  })
  // Saídas por período: o mês é 'AAAA-MM' na API e AAMM (o formato da chave) no serviço.
  const mesDoServico = (v) => {
    const m = /^(\d{4})-(\d{2})$/.exec(String(v || ''))
    if (!m || Number(m[2]) < 1 || Number(m[2]) > 12) throw new ErroHttp(400, 'Escolha o mês no formato AAAA-MM.')
    return m[1].slice(2) + m[2]
  }
  const mesDaApi = (aamm) => `20${aamm.slice(0, 2)}-${aamm.slice(2)}`
  const periodoDaApi = (p) => ({ ...p, de: mesDaApi(p.de_aamm), ate: mesDaApi(p.ate_aamm) })
  const pedidoDoCorpo = (req) => ({ clienteId: clienteDasSaidas(req).id, de: mesDoServico(req.body?.de), ate: mesDoServico(req.body?.ate), serie: req.body?.serie == null || req.body.serie === '' ? undefined : String(req.body.serie) }) // sem série: todas as que a empresa usa
  app.post('/api/saidas/periodo', async (req, res) => {
    exigirLocalBusca(req)
    const pedido = pedidoDoCorpo(req)
    let r
    try {
      r = await ctx.saidas.pedirPeriodo(pedido)
    } catch (e) {
      throw new ErroHttp(e.codigo || 400, e.message)
    }
    res.status(r.naEspera ? 202 : 200).json(r)
  })
  // Várias empresas de uma vez (Capturar → NF-e → Saídas): todas entram na espera; responde na hora.
  app.post('/api/saidas/periodos', (req, res) => {
    exigirLocalBusca(req)
    const cnpjs = Array.isArray(req.body?.cnpjs) ? [...new Set(req.body.cnpjs.map((c) => String(c).replace(/\D/g, '')))] : []
    if (!cnpjs.length) throw new ErroHttp(400, 'Marque pelo menos uma empresa.')
    const de = mesDoServico(req.body?.de)
    const ate = mesDoServico(req.body?.ate)
    const recusadas = []
    const porId = new Map()
    for (const cnpj of cnpjs) {
      const c = sql.clientePorCnpj.get(cnpj)
      if (c) porId.set(c.id, c)
      else recusadas.push({ cnpj, nome: null, motivo: 'Cliente não encontrado.' })
    }
    let r
    try {
      r = ctx.saidas.pedirVarios({ clienteIds: [...porId.keys()], de, ate })
    } catch (e) {
      throw new ErroHttp(400, e.message)
    }
    for (const x of r.recusadas) {
      const c = porId.get(x.clienteId)
      recusadas.push({ cnpj: c.cnpj, nome: c.apelido || c.razao_social, motivo: x.motivo })
    }
    res.json({ naFila: r.naFila, recusadas })
  })
  // Nº de uma nota recente da empresa: ponto de partida da busca quando os primeiros números já não existem na SEFAZ.
  app.post('/api/saidas/partida', (req, res) => {
    exigirLocalBusca(req)
    const cliente = clienteDasSaidas(req)
    try {
      ctx.saidas.definirPartida({ clienteId: cliente.id, serie: req.body?.serie, numero: req.body?.numero })
    } catch (e) {
      throw new ErroHttp(400, e.message)
    }
    res.json({ ok: true })
  })
  app.post('/api/saidas/periodo/retomar', (req, res) => {
    exigirLocalBusca(req)
    if (!ctx.saidas.retomarPeriodo(Number(req.body?.id) || 0)) throw new ErroHttp(404, 'Pedido com erro não encontrado.')
    res.json({ ok: true })
  })
  app.post('/api/saidas/periodo/excluir', (req, res) => {
    exigirLocalBusca(req)
    if (!ctx.saidas.excluirPeriodo(Number(req.body?.id) || 0)) throw new ErroHttp(404, 'Pedido não encontrado.')
    res.json({ ok: true })
  })

  app.post('/api/busca-antiga/tentar-de-novo', (req, res) => {
    exigirLocalBusca(req)
    res.json({ voltaram: ctx.buscaAntiga.tentarDeNovo(Array.isArray(req.body?.ids) ? req.body.ids : []) })
  })

  app.post('/api/busca-antiga', (req, res) => {
    exigirLocalBusca(req)
    const cliente = sql.clientePorCnpj.get(String(req.body?.cnpj || '').replace(/\D/g, ''))
    if (!cliente) throw new ErroHttp(404, 'Cliente sem certificado: escolha um cliente com certificado A1.')
    let r
    try {
      r = ctx.buscaAntiga.adicionar(cliente.id, String(req.body?.texto || ''))
    } catch (e) {
      if (e.codigo === 404) throw new ErroHttp(404, e.message)
      throw e
    }
    if (!r.adicionadas && !r.repetidas && !r.naoNfe && !r.outroEstado) throw new ErroHttp(400, 'Cole ao menos uma chave de 44 dígitos.')
    res.json(r)
  })

  app.post('/api/busca-antiga/pausar', (req, res) => {
    exigirLocalBusca(req)
    ctx.buscaAntiga.pausar()
    res.json({ ok: true })
  })

  app.post('/api/busca-antiga/continuar', (req, res) => {
    exigirLocalBusca(req)
    ctx.buscaAntiga.continuar()
    andarSaidas()
    res.json({ ok: true })
  })

  app.post('/api/busca-antiga/limpar', (req, res) => {
    exigirLocalBusca(req)
    res.json({ removidas: ctx.buscaAntiga.limparConcluidas() })
  })

  app.post('/api/busca-antiga/excluir', (req, res) => {
    exigirLocalBusca(req)
    const ids = Array.isArray(req.body?.ids) ? req.body.ids : []
    if (!ids.length) throw new ErroHttp(400, 'Marque ao menos uma chave para excluir.')
    res.json({ removidas: ctx.buscaAntiga.excluir(ids) })
  })

  app.post('/api/captura', (req, res) => {
    if (req.body && 'cnpjs' in req.body) return capturaDeLista(req.body.cnpjs, res, modelosDaCaptura(req.body.modelos))
    const cnpj = req.body?.cnpj ? String(req.body.cnpj).replace(/\D/g, '') : undefined
    const alvo = cnpj ? sql.clientePorCnpj.get(cnpj) : null
    if (cnpj && !alvo) throw new ErroHttp(404, 'Cliente não cadastrado.')
    if (alvo && !alvo.cert_arquivo && !ctx.clientes.obterProcurador()) throw new ErroHttp(400, 'Cliente sem certificado: cadastre o A1 para capturar.')
    exigirPastaEscolhida()
    if (capturaOcupada()) throw new ErroHttp(409, 'Já existe uma captura em andamento. Aguarde terminar.')
    const execucao = cnpj ? ctx.ciclo.executarCiclo({ cnpj }) : agendador.executarAgora('painel')
    capturaManual = Promise.resolve(execucao)
      .catch((e) => logger.error('Erro na captura pelo painel', { erro: e.message }))
      .finally(() => {
        capturaManual = null
      })
    logger.info('Captura disparada pelo painel', { cnpj: cnpj || 'todos' })
    res.status(202).json({ ok: true, mensagem: cnpj ? `Captura de ${cnpj} iniciada.` : 'Captura de todos os clientes iniciada.' })
  })

  app.post('/api/automacao', async (req, res) => {
    const b = req.body || {}
    // Só os horários: quem entra neles é a escolha de cada cliente, na tela Capturar.
    if (b.horarios === undefined) throw new ErroHttp(400, 'Nada para mudar.')
    try {
      ctx.automacao.definirHorarios(b.horarios)
    } catch (e) {
      throw new ErroHttp(400, e.message)
    }
    await agendador.reagendar()
    res.json({ ok: true, agendador: agendador.estado() })
  })

  // "Baixar selecionados": `incluir` (xml, danfe, danfse, dacte, excel, pdf) escolhe o conteúdo; um arquivo só vai solto, o resto em ZIP.
  app.post('/api/notas/zip', async (req, res) => {
    const { ids, incluir } = req.body || {}
    let zip
    try {
      zip = await ctx.selecao.montar(ids, Array.isArray(incluir) ? { incluir: incluir.map(String) } : undefined)
    } catch (e) {
      if (e.status) throw new ErroHttp(e.status, e.message)
      throw e
    }
    if (zip.conteudo) {
      res.set('Content-Type', zip.tipo)
      res.set('Content-Disposition', `attachment; filename="${zip.nome}"`)
      return res.send(zip.conteudo)
    }
    res.set('Content-Type', 'application/zip')
    res.set('Content-Disposition', `attachment; filename="${zip.nome}"`)
    const arquivo = archiver('zip', { zlib: { level: 9 } })
    arquivo.on('error', (e) => {
      logger.error('Falha ao montar o ZIP das selecionadas', { erro: e.message })
      res.destroy(e)
    })
    arquivo.on('warning', (e) => logger.warn('Aviso ao montar o ZIP das selecionadas', { erro: e.message }))
    arquivo.pipe(res)
    for (const a of zip.arquivos) arquivo.append(a.caminho ? fs.createReadStream(a.caminho) : a.conteudo, { name: a.nome })
    arquivo.finalize()
  })

  // Tela Exportar: clientes e contagem de notas para montar os filtros.
  app.get('/api/exportacao/opcoes', (req, res) => res.json(ctx.exportacaoLote.opcoes()))

  app.post('/api/exportacao/zip', async (req, res) => {
    let lote
    try {
      lote = ctx.exportacaoLote.preparar(req.body || {})
    } catch (e) {
      if (e.status) throw new ErroHttp(e.status, e.message)
      throw e
    }
    res.set('Content-Type', 'application/zip')
    res.set('Content-Disposition', `attachment; filename="${lote.nome}"`)
    const arquivo = archiver('zip', { zlib: { level: 9 } })
    arquivo.on('error', (e) => {
      logger.error('Falha ao montar o ZIP da exportação', { erro: e.message })
      res.destroy(e)
    })
    arquivo.on('warning', (e) => logger.warn('Aviso ao montar o ZIP da exportação', { erro: e.message }))
    let fechada = false
    const fechou = new Promise((r) => res.once('close', () => r((fechada = true))))
    arquivo.pipe(res)
    try {
      // Um arquivo por vez: muitas notas não enchem a memória nem abrem milhares de arquivos.
      for await (const a of lote.arquivos()) {
        const gravado = new Promise((r) => arquivo.once('entry', r))
        arquivo.append(a.caminho ? fs.createReadStream(a.caminho) : a.conteudo, { name: a.nome })
        await Promise.race([gravado, fechou])
        if (fechada) break
      }
      if (fechada) arquivo.abort()
      else await arquivo.finalize()
    } catch (e) {
      logger.error('Falha ao montar o ZIP da exportação', { erro: e.message })
      res.destroy(e)
    }
  })

  app.post('/api/exportar', async (req, res) => {
    const { cnpj, competencia, modelo, incluir } = req.body || {}
    if (!cnpj || !competencia) throw new ErroHttp(400, 'Informe o cliente e a competência.')
    let r
    try {
      r = await ctx.exportacao.exportar({ cnpj: String(cnpj), competencia: String(competencia), modelo: modelo ? String(modelo) : undefined, incluir: Array.isArray(incluir) ? incluir.map(String) : undefined })
    } catch (e) {
      throw new ErroHttp(/inválid|não cadastrado/i.test(e.message) ? 400 : 500, e.message)
    }
    res.json({
      nome: r.nome,
      bytes: r.bytes,
      xmls: r.xmls,
      canceladas: r.canceladas,
      semXml: r.semXml,
      porTipo: r.porTipo,
      totalNotas: r.totalNotas,
      avisos: r.avisos,
      url: `/api/exportacoes/${encodeURIComponent(r.nome)}`,
    })
  })

  app.get('/api/exportacoes/:nome', (req, res) => {
    const nome = req.params.nome
    const arquivo = PADRAO_EXPORTACAO.test(nome) && dentroDe(config.pastaExports, nome)
    if (!arquivo || !fs.existsSync(arquivo)) throw new ErroHttp(404, 'Arquivo de exportação não encontrado.')
    res.set('Content-Type', TIPO_DA_EXPORTACAO[nome.split('.').pop()])
    res.attachment(nome)
    fs.createReadStream(arquivo).pipe(res)
  })

  // ---------- cadastro de clientes (só no próprio computador) ----------

  function exigirLocal(req) {
    if (!ehLocal(req)) throw new ErroHttp(403, 'O cadastro de clientes só pode ser feito no próprio computador do sistema.')
  }

  function lerPfx(body) {
    const pfx = typeof body?.pfx === 'string' ? Buffer.from(body.pfx, 'base64') : Buffer.alloc(0)
    if (!pfx.length) throw new ErroHttp(400, 'Escolha o arquivo do certificado (.pfx ou .p12).')
    if (typeof body.senha !== 'string' || !body.senha) throw new ErroHttp(400, 'Informe a senha do certificado.')
    return pfx
  }

  // Erros do serviço já vêm com a mensagem para o usuário.
  function comoErroHttp(fn) {
    try {
      return fn()
    } catch (e) {
      if (e instanceof ErroHttp) throw e
      throw new ErroHttp(/já cadastrado|já existe/i.test(e.message) ? 409 : /não cadastrado/.test(e.message) ? 404 : 400, e.message)
    }
  }

  const recibo = ({ cliente, certificado, avisos }) => ({
    cnpj: cliente.cnpj,
    razaoSocial: cliente.razao_social,
    apelido: cliente.apelido,
    uf: cliente.uf,
    semCertificado: !certificado,
    titular: certificado?.titular ?? null,
    cnpjCertificado: certificado?.cnpj ?? null,
    validade: certificado?.validade ?? null,
    avisos,
  })

  // Notas do cliente novo que estavam em Sem cliente cadastrado: depois da resposta, sem segurar a tela.
  function levarNotasSemCliente() {
    ctx.notasSemCliente
      ?.levar()
      .then((r) => r.clientesAfetados.length && ctx.organizador?.agendar({ conferirArquivos: true }))
      .catch((e) => logger.warn('Notas sem cliente não levadas ao cadastrar', { erro: e.message }))
  }

  app.post('/api/clientes', (req, res) => {
    exigirLocal(req)
    const b = req.body || {}
    // Sem certificado só quando a tela pede: esquecer o arquivo continua dando erro.
    const pfx = b.semCertificado === true ? null : lerPfx(b)
    const r = comoErroHttp(() => ctx.clientes.cadastrar({ cnpj: String(b.cnpj || ''), razao: String(b.razao || ''), uf: String(b.uf || ''), apelido: String(b.apelido || ''), pfx, senha: b.senha }))
    res.status(201).json(recibo(r))
    levarNotasSemCliente()
  })

  app.post('/api/clientes/:cnpj/certificado', (req, res) => {
    exigirLocal(req)
    const pfx = lerPfx(req.body)
    const r = comoErroHttp(() => ctx.clientes.trocarCertificado({ cnpj: req.params.cnpj, pfx, senha: req.body.senha }))
    res.json(recibo(r))
  })

  app.post('/api/clientes/:cnpj/editar', async (req, res) => {
    exigirLocal(req)
    if (capturaOcupada()) throw new ErroHttp(409, 'Há uma captura em andamento. Aguarde terminar para editar o cliente.')
    const b = req.body || {}
    // A geração pausa entre arquivos enquanto a pasta da empresa é movida; a captura pode ter começado na espera.
    const r = await ctx.organizador.pausarDurante(() => {
      if (capturaOcupada()) throw new ErroHttp(409, 'Há uma captura em andamento. Aguarde terminar para editar o cliente.')
      return comoErroHttp(() => ctx.clientes.editar(req.params.cnpj, { cnpj: String(b.cnpj || ''), razao: String(b.razao || ''), uf: String(b.uf || ''), apelido: String(b.apelido || '') }))
    })
    res.json({ ok: true, cnpj: r.cliente.cnpj, avisos: r.avisos, mensagem: 'Dados do cliente salvos.' })
  })

  app.post('/api/clientes/:cnpj/excluir', async (req, res) => {
    exigirLocal(req)
    if (capturaOcupada()) throw new ErroHttp(409, 'Há uma captura em andamento. Aguarde terminar para excluir o cliente.')
    const r = await ctx.organizador.pausarDurante(() => {
      if (capturaOcupada()) throw new ErroHttp(409, 'Há uma captura em andamento. Aguarde terminar para excluir o cliente.')
      return comoErroHttp(() => {
        const excluido = ctx.clientes.excluir(req.params.cnpj)
        ctx.organizador.removerCliente(excluido.cliente.id)
        return excluido
      })
    })
    res.json({ ok: true, notas: r.notas, mensagem: `${r.cliente.apelido || r.cliente.razao_social} excluído.` })
  })

  app.post('/api/clientes/:cnpj/ativo', (req, res) => {
    exigirLocal(req)
    if (typeof req.body?.ativo !== 'boolean') throw new ErroHttp(400, 'Informe se o cliente fica ativo.')
    const c = comoErroHttp(() => ctx.clientes.definirAtivo(req.params.cnpj, req.body.ativo))
    if (c.papel === 'escritorio') {
      return res.json({ ok: true, ativo: !!c.ativo, mensagem: c.ativo ? 'Escritório de volta na lista de clientes.' : 'Escritório fora da lista de clientes: as notas dele deixam de ser puxadas.' })
    }
    res.json({ ok: true, ativo: !!c.ativo, mensagem: c.ativo ? 'Cliente reativado.' : 'Cliente desativado: fica fora das próximas capturas.' })
  })

  app.post('/api/clientes/automatica', (req, res) => {
    const { modelo, ligado, cnpjs } = req.body || {}
    if (typeof ligado !== 'boolean') throw new ErroHttp(400, 'Informe se a busca automática fica ligada.')
    if (!Array.isArray(cnpjs) || !cnpjs.length || cnpjs.length > MAX_CNPJS_CAPTURA) throw new ErroHttp(400, `Informe de 1 a ${MAX_CNPJS_CAPTURA} CNPJs.`)
    const alterados = comoErroHttp(() => ctx.clientes.definirAutomaticaDeVarios(cnpjs.map(String), String(modelo || ''), ligado))
    res.json({ ok: true, alterados })
  })

  app.post('/api/clientes/:cnpj/automatica', (req, res) => {
    const { modelo, ligado } = req.body || {}
    if (typeof ligado !== 'boolean') throw new ErroHttp(400, 'Informe se a busca automática fica ligada.')
    const c = comoErroHttp(() => ctx.clientes.definirAutomatica(req.params.cnpj, String(modelo || ''), ligado))
    res.json({ ok: true, automatica: { nfe: c.auto_nfe !== 0, nfse: c.auto_nfse !== 0, cte: c.auto_cte !== 0 } })
  })

  // ---------- escritório (certificado próprio, notas de saída pelo autXML) ----------

  app.get('/api/escritorio', (req, res) => {
    const c = ctx.clientes.obterEscritorio()
    res.json(c ? {
      cnpj: c.cnpj,
      razaoSocial: c.razao_social,
      uf: c.uf,
      ativo: !!c.ativo,
      ultimaConsulta: c.ultima_consulta,
      ultimoErro: c.ultimo_erro,
      proximaConsulta: futuro(c.proxima_consulta),
      bloqueadoAte: futuro(c.bloqueado_ate),
      certValidade: c.cert_validade,
      certDias: c.cert_validade ? diasParaVencer(c.cert_validade, agora()) : null,
      saidasNoMes: sql.saidasDoMes.get(competenciaAtual()).n,
    } : null)
  })

  app.post('/api/escritorio', async (req, res) => {
    exigirLocal(req)
    const ocupada = 'Há uma captura em andamento. Aguarde terminar para cadastrar o escritório.'
    if (capturaOcupada()) throw new ErroHttp(409, ocupada)
    const b = req.body || {}
    const pfx = lerPfx(b)
    // Cliente que vira escritório pode mudar de pasta: a geração pausa, e a captura pode ter começado na espera.
    const r = await ctx.organizador.pausarDurante(async () => {
      if (capturaOcupada()) throw new ErroHttp(409, ocupada)
      const feito = comoErroHttp(() => ctx.clientes.cadastrarEscritorio({ cnpj: String(b.cnpj || ''), razao: String(b.razao || ''), uf: String(b.uf || ''), pfx, senha: b.senha }))
      await ctx.ciclo.corrigirNotasDoEscritorio()
      return feito
    })
    res.status(201).json(recibo(r))
  })

  app.post('/api/escritorio/dados', (req, res) => {
    exigirLocal(req)
    const b = req.body || {}
    const c = comoErroHttp(() => ctx.clientes.editarEscritorio({ razao: String(b.razao || ''), uf: String(b.uf || '') }))
    res.json({ ok: true, mensagem: 'Dados do escritório salvos.', razaoSocial: c.razao_social, uf: c.uf })
  })

  app.post('/api/escritorio/excluir', (req, res) => {
    exigirLocal(req)
    if (capturaOcupada()) throw new ErroHttp(409, 'Há uma captura em andamento. Aguarde terminar para excluir o escritório.')
    const c = comoErroHttp(() => ctx.clientes.excluirEscritorio())
    res.json({ ok: true, mensagem: `Escritório ${c.razao_social} excluído.` })
  })

  app.post('/api/escritorio/certificado', (req, res) => {
    exigirLocal(req)
    const pfx = lerPfx(req.body)
    const esc = ctx.clientes.obterEscritorio()
    if (!esc) throw new ErroHttp(404, 'Escritório não cadastrado.')
    const r = comoErroHttp(() => ctx.clientes.trocarCertificado({ cnpj: esc.cnpj, pfx, senha: req.body.senha }))
    res.json(recibo(r))
  })

  // ---------- certificado procurador (só no próprio computador) ----------

  // `procurador`: o primeiro (para quem só quer saber se há algum); `procuradores`: todos.
  app.get('/api/procurador', (req, res) => {
    const procuradores = ctx.clientes.listarProcuradores()
    res.json({ procurador: procuradores[0] || null, procuradores })
  })

  app.post('/api/procurador/certificado', (req, res) => {
    exigirLocal(req)
    const pfx = lerPfx(req.body)
    const r = comoErroHttp(() => ctx.clientes.adicionarProcurador({ pfx, senha: req.body.senha }))
    res.json({ procurador: r })
  })

  app.post('/api/procurador/remover', (req, res) => {
    exigirLocal(req)
    const id = Number(req.body?.id)
    if (!Number.isInteger(id) || id <= 0) throw new ErroHttp(400, 'Escolha o procurador a remover.')
    if (!ctx.clientes.removerProcurador(id)) throw new ErroHttp(404, 'Procurador não encontrado.')
    res.json({ ok: true })
  })

  // ---------- atualização do app ----------

  app.get('/api/atualizacao', (req, res) => {
    res.json(atualizacao ? atualizacao.estado() : { situacao: 'indisponivel' })
  })

  app.post('/api/atualizacao/verificar', async (req, res) => {
    res.json(atualizacao ? await atualizacao.verificar() : { situacao: 'indisponivel' })
  })

  // ---------- backup ----------

  app.get('/api/backup', (req, res) => {
    res.json(ctx.backup.estado())
  })

  app.post('/api/backup/pasta', (req, res) => {
    exigirLocal(req)
    const r = comoErroHttp(() => ctx.backup.definirPasta(String(req.body?.pasta ?? '')))
    if (r.pasta) ctx.backup.fazerBackup()
    res.json({ ok: true, mensagem: r.pasta ? 'Pasta do backup salva. O primeiro backup já começou.' : 'Backup automático desligado.', avisos: r.avisos, estado: ctx.backup.estado() })
  })

  app.post('/api/backup/agora', (req, res) => {
    if (!ctx.backup.ativo) throw new ErroHttp(409, 'Escolha a pasta do backup primeiro.')
    ctx.backup.fazerBackup({ forcar: true })
    res.status(202).json({ ok: true, mensagem: 'Backup iniciado.', estado: ctx.backup.estado() })
  })

  // ---------- pastas dos XMLs e das exportações ----------

  app.get('/api/pastas', (req, res) => {
    res.json({ ...ctx.pastas.estado(), organizacao: ctx.organizador.estado() })
  })

  // Dentro da pausa da geração: refaz a checagem da captura e, depois da troca, confere os arquivos da pasta nova
  // (sem a marca do Smart Fiscal só os XMLs são levados, e o banco ainda diz que PDFs, relatórios e ZIPs estão prontos).
  async function trocarPastaXmls(trocar, nome) {
    recusarDurante(nome)
    try {
      return await trocar()
    } finally {
      ctx.organizador.agendar({ conferirArquivos: true })
    }
  }

  function recusarDurante(nome) {
    if (ctx.pastas.movendoAgora()) throw new ErroHttp(409, 'A pasta já está sendo trocada.')
    if (capturaOcupada()) throw new ErroHttp(409, `Espere a captura terminar para mudar a pasta ${nome}.`)
  }

  const comAvisos = (mensagem, r) => [mensagem, ...(r.avisos || [])].join(' ')

  app.post('/api/pastas', async (req, res) => {
    exigirLocal(req)
    const tipo = String(req.body?.tipo || '')
    if (tipo === 'xmls') recusarDurante('dos XMLs')
    let r
    try {
      // A pasta dos XMLs é a da geração: ela pausa durante a cópia e retoma depois.
      r = tipo === 'xmls' ? await ctx.organizador.pausarDurante(() => trocarPastaXmls(() => ctx.pastas.mudar(tipo, req.body?.pasta), 'dos XMLs')) : await ctx.pastas.mudar(tipo, req.body?.pasta)
    } catch (e) {
      if (e instanceof ErroHttp) throw e
      throw new ErroHttp(400, e.message)
    }
    const mensagem = !r.mudou ? 'A pasta continua a mesma.' : r.movidos ? `Pasta trocada: ${r.movidos.toLocaleString('pt-BR')} arquivo(s) levado(s) para ${r.pasta}.` : `Pasta trocada para ${r.pasta}.`
    res.json({ ok: true, mensagem: comAvisos(mensagem, r), estado: ctx.pastas.estado() })
  })

  // A janela de pastas do Windows só existe no app instalado; fora dele a tela mostra um campo de texto.
  app.post('/api/pastas/escolher', async (req, res) => {
    exigirLocal(req)
    if (!escolherPasta) return res.json({ indisponivel: true })
    res.json({ pasta: await escolherPasta() })
  })

  const plural = (n, um, varios) => `${n.toLocaleString('pt-BR')} ${n === 1 ? um : varios}`

  app.post('/api/pastas/principal', async (req, res) => {
    exigirLocal(req)
    recusarDurante('principal')
    let r
    try {
      r = await ctx.organizador.pausarDurante(() => trocarPastaXmls(() => ctx.pastas.mudarPrincipal(req.body?.pasta), 'principal'))
    } catch (e) {
      if (e instanceof ErroHttp) throw e
      throw new ErroHttp(400, e.message)
    }
    res.json({
      ok: true,
      mensagem: r.interrompida ? `A troca foi interrompida. Nada mudou: continua em ${r.raiz}.` : comAvisos(`Pasta principal: ${r.raiz}. ${plural(r.movidos, 'arquivo levado', 'arquivos levados')}.`, r),
      estado: ctx.pastas.estado(),
    })
  })

  app.post('/api/pastas/abrir', async (req, res) => {
    exigirLocal(req)
    const estado = ctx.pastas.estado()
    const pasta = req.body?.tipo === 'principal' ? estado.principal || estado.pastas.find((p) => p.tipo === 'xmls').pasta : estado.pastas.find((p) => p.tipo === req.body?.tipo)?.pasta
    if (!pasta) throw new ErroHttp(404, 'Pasta desconhecida.')
    // A pasta de exportações padrão só nasce na primeira exportação; a escolhida não pode ser recriada se a rede caiu.
    const padraoLocal = estado.pastas.some((p) => p.tipo === 'exports' && p.ehPadrao && p.pasta === pasta)
    if (padraoLocal) fs.mkdirSync(pasta, { recursive: true })
    else {
      const existe = await fs.promises.stat(pasta).then(
        (s) => s.isDirectory(),
        () => false,
      )
      if (!existe) throw new ErroHttp(409, `A pasta ${pasta} não está acessível. Confira se o disco ou a rede estão conectados.`)
    }
    abrirNoExplorador(pasta)
    res.json({ ok: true })
  })

  app.get('/api/execucoes', (req, res) => {
    res.json(sql.execucoes.all())
  })

  app.use('/api', (req, res) => res.status(404).json({ erro: 'Rota não encontrada.' }))

  app.use(express.static(pastaPainel, { index: 'index.html', etag: false, lastModified: false }))
  app.use((req, res, next) => {
    if (req.method !== 'GET' || fs.existsSync(path.join(pastaPainel, 'index.html'))) return next()
    res.status(503).type('text/plain; charset=utf-8').send('Painel não compilado: rode npm install')
  })

  // Erros: mensagem para o usuário; detalhe interno só no log.
  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err)
    if (err.type === 'entity.parse.failed' || err.type === 'entity.too.large') return res.status(400).json({ erro: 'Corpo da requisição inválido.' })
    if (err instanceof ErroHttp) return res.status(err.status).json({ erro: err.message })
    logger.error('Erro no painel', { rota: req.path, erro: err.message })
    res.status(500).json({ erro: 'Erro interno. Veja logs/app.log.' })
  })

  return app
}

/** Sobe o painel em PAINEL_HOST:PAINEL_PORTA. */
function iniciarPainel({ ctx, agendador, estoque, atualizacao, escolherPasta, exigirPasta }) {
  const { config, logger } = ctx
  const app = criarApp({ ctx, agendador, estoque, atualizacao, escolherPasta, exigirPasta })
  return new Promise((resolve, reject) => {
    const servidor = app.listen(config.painelPorta, config.painelHost)
    servidor.once('error', (e) => {
      reject(new Error(e.code === 'EADDRINUSE' ? `A porta ${config.painelPorta} já está em uso (o servidor já está rodando?).` : e.message))
    })
    servidor.once('listening', () => {
      const { port } = servidor.address()
      const url = `http://${config.painelHost.includes(':') ? `[${config.painelHost}]` : config.painelHost}:${port}`
      logger.info('Painel no ar', { url })
      resolve({
        url,
        porta: port,
        fechar: () => new Promise((r) => {
          servidor.close(() => r())
          servidor.closeAllConnections?.()
        }),
      })
    })
  })
}

module.exports = { criarApp, iniciarPainel }
