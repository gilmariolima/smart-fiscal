import { useEffect, useRef, useState } from 'react'
import Segmentado from '../componentes/Segmentado.jsx'
import BotaoIcone from '../componentes/BotaoIcone.jsx'
import { api } from '../api.js'
import { cnpj as formatarCnpj, data, dinheiro, hora, inteiro, plural } from '../formato.js'

// Pedaços da fila da SVRS (uma NF-e por minuto) usados na Busca por chave (entradas) e no Capturar → NF-e → Saídas.

export const SITUACOES = {
  fila: 'Na fila',
  baixada: 'Baixada',
  'ja-existia': 'Já estava no Smart Fiscal',
  'nao-envolvido': 'Certificado não é de envolvido',
  'nao-nfe': 'Não é NF-e',
  'outro-estado': 'Outro estado',
  erro: 'Erro',
}
export const PROBLEMA = new Set(['erro', 'nao-envolvido'])
export const DIRECOES = { entrada: 'NF-e · Entradas', saida: 'NF-e · Saídas' }
export const emBlocos = (chave) => chave.match(/.{1,4}/g).join(' ')
// Antes do download só há a chave: o número e o mês da emissão saem dela.
export const daChave = (ch) => `nº ${Number(ch.slice(25, 34))} · ${ch.slice(4, 6)}/20${ch.slice(2, 4)}`

export function textoDoAndamento(e, agora) {
  if (!e) return { cor: 'cinza', texto: '' }
  if (e.pausada) return { cor: 'cinza', texto: 'Pausado' }
  if (e.voltaAs) return { cor: 'ambar', texto: e.pausaPor === 'sem-resposta' ? `SVRS sem resposta: tenta de novo às ${hora(e.voltaAs)}` : `SVRS pediu pausa: volta às ${hora(e.voltaAs)}` }
  if (e.motivo) return { cor: 'ambar', texto: e.motivo }
  if (!e.pendentes && e.achandoNotas) return { cor: 'verde', texto: 'Achando notas de saída…' }
  if (!e.pendentes) return { cor: 'cinza', texto: e.total ? 'Fila concluída' : 'Fila vazia' }
  if (e.pendentesAtivos === 0) return { cor: 'cinza', texto: 'Empresas com fila pausadas' }
  if (e.rodando) return { cor: 'verde', texto: 'Baixando agora…' }
  if (e.proximaEm) return { cor: 'verde', texto: `Baixando · próxima em ${Math.max(0, Math.round((new Date(e.proximaEm) - agora) / 1000))} s` }
  return { cor: 'ambar', texto: 'Esperando' }
}

export function Andamento({ estado, agora, aoPausar, aoContinuar }) {
  const { cor, texto } = textoDoAndamento(estado, agora)
  return (
    <div className="busca-andamento">
      <span className={`busca-ponto busca-ponto-${cor}`} aria-hidden="true" />
      <span>{texto}</span>
      {(estado?.pendentes > 0 || estado?.achandoNotas || estado?.pausada) &&
        (estado.pausada ? (
          <button type="button" className="botao botao-verde" onClick={aoContinuar}>
            Continuar
          </button>
        ) : (
          <button type="button" className="botao botao-claro" onClick={aoPausar}>
            Pausar
          </button>
        ))}
    </div>
  )
}

export function Barra({ feito, total }) {
  const pct = total ? Math.round((feito / total) * 100) : 0
  return (
    <span className="busca-barra" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
      <span style={{ width: `${pct}%` }} />
    </span>
  )
}

// "145 de 148 · faltam ~3 min": o tempo é o que falta desta empresa, a uma nota por intervalo da SVRS.
export function ContaDaEmpresa({ feito, total, pendentes, parado, intervaloS }) {
  const min = Math.ceil((pendentes * (intervaloS || 60)) / 60)
  return (
    <>
      {inteiro(feito)} de {inteiro(total)}
      {pendentes > 0 && !parado && <span className="apagado"> · faltam {duracao(min)}</span>}
    </>
  )
}

export const mesRotulo = (m) => (m ? `${m.slice(5)}/${m.slice(0, 4)}` : '')
export function mesesDaJanela(j) {
  if (!j) return []
  const lista = []
  let [a, m] = j.de.split('-').map(Number)
  const [af, mf] = j.ate.split('-').map(Number)
  while (a < af || (a === af && m <= mf)) {
    lista.push(`${a}-${String(m).padStart(2, '0')}`)
    m++
    if (m > 12) {
      m = 1
      a++
    }
  }
  return lista
}
export const duracao = (min) => (min >= 60 ? `~${Math.floor(min / 60)} h${min % 60 ? ` ${min % 60} min` : ''}` : `~${Math.max(1, min)} min`)
export function intervaloDeMeses(de, ate) {
  if (de === ate) return mesRotulo(de)
  if (de.slice(0, 4) === ate.slice(0, 4)) return `${de.slice(5)} a ${mesRotulo(ate)}`
  return `${mesRotulo(de)} a ${mesRotulo(ate)}`
}

export function situacaoDoPedido(p) {
  // Erro de um pedido que segue ativo (sem conexão: tenta de novo sozinho) aparece no lugar do "esperando".
  if (p.situacao === 'na-espera') return p.erro || 'esperando a vez'
  if (p.situacao === 'procurando') {
    if (p.primeiro == null) return p.erro || (p.serie === 'auto' ? 'procurando as séries e o período…' : 'procurando o período…')
    // O trecho consultado inclui a margem de segurança: mostra a porcentagem e quantas já foram para a fila.
    const pct = Math.min(100, Math.floor(((p.proximo - p.primeiro) / (p.ultimo - p.primeiro + 1)) * 100))
    const texto = `achando notas · ${pct}% · ${plural(p.achadas, 'na fila', 'na fila')}`
    return p.erro ? `${texto} · ${p.erro}` : texto
  }
  if (p.situacao === 'concluido') return p.erro || `pronto · ${plural(p.achadas, 'nota na fila', 'notas na fila')}`
  return p.erro || 'erro'
}

export function EmAndamento({ periodos, aoMudar, aoErro, titulo = 'Em andamento', semNome = false }) {
  if (!periodos.length) return null
  async function acao(caminho, id) {
    try {
      await api.post(caminho, { id })
      aoMudar()
    } catch (e) {
      aoErro(e.message)
    }
  }
  return (
    <div className="busca-pedidos">
      <h4 className="busca-subtitulo-menor">{titulo}</h4>
      <ul className="busca-saidas-lista">
        {periodos.map((p) => (
          <li key={p.id}>
            <span>
              {semNome ? '' : `${p.nome} · `}
              {intervaloDeMeses(p.de, p.ate)}
              {p.serie !== 'auto' ? ` · série ${p.serie}` : ''}
            </span>
            <span className={p.situacao === 'erro' || (p.situacao === 'na-espera' && p.erro) ? 'busca-erro' : 'apagado'}>{situacaoDoPedido(p)}</span>
            <span className="busca-acoes">
              {p.situacao === 'erro' && <BotaoIcone icone="fa-rotate-right" dica="Tentar de novo" onClick={() => acao('/api/saidas/periodo/retomar', p.id)} />}
              <BotaoIcone icone="fa-xmark" dica="Excluir" perigo onClick={() => acao('/api/saidas/periodo/excluir', p.id)} />
            </span>
          </li>
        ))}
      </ul>
    </div>
  )
}

export function estadoDaEmpresa(c) {
  if (c.pausada) return 'Pausado'
  // Ainda vem nota: as saídas do período estão sendo achadas.
  if (!c.pendentes && c.achandoNotas) return 'Achando notas'
  if (!c.pendentes) return 'Concluído'
  return c.daVez ? 'Baixando' : 'Na fila'
}

export function BotaoPausaEmpresa({ c, aoMudar }) {
  if (!c.pendentes && !c.pausada && !c.achandoNotas) return null
  const mudar = async (pausada) => {
    try {
      await api.post('/api/busca-antiga/cliente-pausa', { cnpj: c.cnpj, pausada })
      aoMudar()
    } catch (e) {
      aoMudar(e.message)
    }
  }
  return c.pausada ? (
    <button type="button" className="botao botao-verde" onClick={() => mudar(false)}>
      Continuar
    </button>
  ) : (
    <button type="button" className="botao botao-claro" onClick={() => mudar(true)}>
      Pausar
    </button>
  )
}

export const FILTROS = [
  ['', 'Todas'],
  ['fila', 'Na fila'],
  ['baixadas', 'Baixadas'],
  ['problemas', 'Problemas'],
  ['outro-estado', 'Outro estado'],
]

export function Notas({ cnpj, direcao, pausada, d, recarregarEstado }) {
  const [filtro, setFiltro] = useState('')
  const [linhas, setLinhas] = useState([])
  const [maisDe, setMaisDe] = useState(0)
  const [acabou, setAcabou] = useState(false)
  const [marcadas, setMarcadas] = useState(() => new Set())
  const [erro, setErro] = useState('')

  // Troca de filtro ou de pasta muda a geração: a resposta de um pedido antigo é descartada.
  const geracao = useRef(0)
  const mostradas = useRef(0)
  async function carregar(de = 0, quantas = 200) {
    const minha = geracao.current
    try {
      const r = await api.get(`/api/busca-antiga?cnpj=${cnpj}&direcao=${direcao}${filtro ? `&situacao=${filtro}` : ''}&de=${de}&limite=${quantas}`)
      if (minha !== geracao.current) return
      setErro('')
      setLinhas((atual) => {
        const vistas = new Set(atual.map((l) => l.id))
        const nova = de ? [...atual, ...r.linhas.filter((l) => !vistas.has(l.id))] : r.linhas
        mostradas.current = nova.length
        return nova
      })
      setAcabou(r.linhas.length < quantas)
      setMaisDe(de + r.linhas.length)
    } catch (e) {
      if (minha === geracao.current) setErro(e.message)
    }
  }
  // Recarrega com o filtro e, enquanto houver fila, a cada 5 s (sem sair do lugar na lista).
  useEffect(() => {
    geracao.current++
    carregar(0)
  }, [cnpj, direcao, filtro]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!d.pendentes) return undefined
    const t = setInterval(() => carregar(0, Math.max(200, mostradas.current)), 5000)
    return () => clearInterval(t)
  }, [d.pendentes, cnpj, direcao, filtro]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!pausada) setMarcadas(new Set())
  }, [pausada])

  async function acao(caminho, corpo) {
    setErro('')
    try {
      await api.post(caminho, corpo)
      setMarcadas(new Set())
      await carregar(0, Math.max(200, mostradas.current))
      recarregarEstado()
    } catch (e) {
      setErro(e.message)
    }
  }
  const alternar = (id) =>
    setMarcadas((m) => {
      const n = new Set(m)
      if (n.has(id)) n.delete(id)
      else n.add(id)
      return n
    })
  const contagem = { '': d.total, fila: d.pendentes, baixadas: d.baixadas, problemas: d.problemas, 'outro-estado': d.outroEstado || 0 }

  return (
    <>
      <div className="busca-filtros">
        <Segmentado
          rotulo="Filtrar por situação"
          valor={filtro}
          onChange={setFiltro}
          opcoes={FILTROS.map(([v, r]) => ({ valor: v, rotulo: contagem[v] != null ? `${r} ${inteiro(contagem[v])}` : r }))}
        />
        {pausada && (
          <button type="button" className="botao botao-claro" disabled={!marcadas.size} onClick={() => acao('/api/busca-antiga/excluir', { ids: [...marcadas] })}>
            Excluir marcadas{marcadas.size ? ` (${marcadas.size})` : ''}
          </button>
        )}
      </div>
      {erro && <div className="faixa faixa-erro" role="alert">{erro}</div>}
      {!linhas.length ? (
        <p className="apagado">Nenhuma nota aqui.</p>
      ) : (
        <ul className={`busca-lista${pausada ? ' busca-lista-marcar' : ''}`}>
          {linhas.map((l) => (
            <li key={l.id}>
              {pausada && <input type="checkbox" aria-label={`Marcar a chave ${l.chave}`} checked={marcadas.has(l.id)} onChange={() => alternar(l.id)} />}
              <div className="busca-nota">
                <div className="busca-nota-linha1">
                  {l.numero ? (
                    <span>
                      nº {l.numero} · {data(l.data_emissao)} · {dinheiro(l.valor_total)}
                      {l.outra_nome && ` · ${direcao === 'saida' ? 'para' : 'de'} ${l.outra_nome}`}
                    </span>
                  ) : (
                    <span>
                      {daChave(l.chave)}
                      {direcao === 'entrada' && ` · de ${formatarCnpj(l.chave.slice(6, 20))}`}
                    </span>
                  )}
                </div>
                <div className="busca-nota-chave mono">{emBlocos(l.chave)}</div>
              </div>
              <span className={`busca-situacao antigas-${l.situacao}`} title={l.mensagem || undefined}>
                {SITUACOES[l.situacao] || l.situacao}
                {l.mensagem && PROBLEMA.has(l.situacao) && <small>{l.situacao === 'nao-envolvido' ? 'o certificado não é de quem participou da nota' : l.mensagem}</small>}
                {l.situacao === 'outro-estado' && <small>peça o XML ao fornecedor ou ao cliente</small>}
              </span>
              <span className="busca-acoes">
                {l.nota_id && <BotaoIcone icone="fa-file-lines" dica="Abrir nota" to={`/notas/${cnpj}/nota/${l.nota_id}`} />}
                {PROBLEMA.has(l.situacao) && <BotaoIcone icone="fa-rotate-right" dica="Tentar de novo" onClick={() => acao('/api/busca-antiga/tentar-de-novo', { ids: [l.id] })} />}
                <BotaoIcone icone="fa-xmark" dica="Excluir da fila" perigo onClick={() => acao('/api/busca-antiga/excluir', { ids: [l.id] })} />
              </span>
            </li>
          ))}
        </ul>
      )}
      {!acabou && linhas.length > 0 && (
        <div className="antigas-acoes">
          <button type="button" className="botao botao-claro" onClick={() => carregar(maisDe)}>
            Mostrar mais
          </button>
        </div>
      )}
    </>
  )
}
