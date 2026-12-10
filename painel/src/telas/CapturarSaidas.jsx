import { useEffect, useState } from 'react'
import Pasta from '../componentes/Pasta.jsx'
import { api } from '../api.js'
import { useApi } from '../useApi.js'
import { useSelecao } from '../useSelecao.js'
import { cnpj as formatarCnpj, inteiro, plural } from '../formato.js'
import { Andamento, Barra, BotaoPausaEmpresa, ContaDaEmpresa, EmAndamento, Notas, estadoDaEmpresa, intervaloDeMeses, mesRotulo, mesesDaJanela, situacaoDoPedido } from './filaSvrs.jsx'

// Capturar → NF-e → Saídas: as empresas que podem buscar (A1 no prazo, estado da SVRS). Marca, escolhe os meses e
// Buscar põe todas na fila; o app acha as notas de cada uma (todas as séries) e baixa uma por minuto.

export const BASE_SAIDAS = '/capturar/nfe/saidas'
const VAZIA = { total: 0, pendentes: 0, baixadas: 0, problemas: 0 }
const ATIVO = new Set(['na-espera', 'procurando'])
const primeiraMaiuscula = (s) => s.charAt(0).toUpperCase() + s.slice(1)

// Junta o que se sabe da empresa: a lista das saídas, a fila da SVRS (só as saídas) e os pedidos por período.
function montarEmpresas(saidas, estado) {
  const daFila = new Map((estado?.clientes || []).map((c) => [c.cnpj, c]))
  const periodos = saidas?.periodos || []
  return (saidas?.clientes || []).map((c) => {
    const f = daFila.get(c.cnpj)
    const d = f?.direcoes?.saida || VAZIA
    const pedidos = periodos.filter((p) => p.cnpj === c.cnpj)
    const achandoNotas = pedidos.some((p) => ATIVO.has(p.situacao))
    return { ...c, d, pedidos, achandoNotas, daVez: !!f?.daVez, pausada: !!(f?.pausada ?? c.pausada), total: d.total, pendentes: d.pendentes, problemas: d.problemas }
  })
}

// Estado na cor dele; quem está sendo procurado ou baixando agora ganha o círculo girando.
function Estado({ cor, girando, children }) {
  return (
    <span className={`saidas-estado saidas-estado-${cor}`}>
      {girando && <span className="saidas-girando" aria-hidden="true" />}
      {children}
    </span>
  )
}

function Situacao({ c, parado, intervaloS }) {
  // A busca que está rodando vale mais que a que espera atrás dela.
  const ativo = c.pedidos.find((p) => p.situacao === 'procurando') || c.pedidos.find((p) => ATIVO.has(p.situacao))
  if (c.pendentes > 0) {
    const estado = parado ? 'Pausado' : estadoDaEmpresa(c)
    const baixando = estado === 'Baixando'
    return (
      <span className="saidas-situacao">
        <Barra feito={c.total - c.pendentes} total={c.total} />
        <span className="sem-quebra">
          <Estado cor={baixando ? 'verde' : parado ? 'cinza' : 'ambar'} girando={baixando}>
            {estado}
          </Estado>{' '}
          · <ContaDaEmpresa feito={c.total - c.pendentes} total={c.total} pendentes={c.pendentes} parado={parado} intervaloS={intervaloS} />
        </span>
      </span>
    )
  }
  if (ativo) {
    if (parado) return <Estado cor="cinza">Pausado</Estado>
    // A descoberta das séries roda com o pedido ainda "na espera": quem está sendo procurado agora é a empresa.
    const procurandoAgora = c.procurando
    const texto = procurandoAgora && ativo.primeiro == null ? situacaoDoPedido({ ...ativo, situacao: 'procurando', erro: null }) : situacaoDoPedido(ativo)
    return (
      <Estado cor={procurandoAgora ? 'azul' : ativo.erro ? 'vermelho' : 'ambar'} girando={procurandoAgora}>
        {primeiraMaiuscula(texto)}
      </Estado>
    )
  }
  const comErro = c.pedidos.find((p) => p.situacao === 'erro')
  if (comErro) return <Estado cor="vermelho">{comErro.erro || 'Erro'}</Estado>
  if (c.total > 0)
    return (
      <span>
        <Estado cor="verde">Concluído</Estado> · {plural(c.d.baixadas, 'baixada', 'baixadas')}
        {c.problemas > 0 && <span className="busca-erro"> · {plural(c.problemas, 'problema', 'problemas')}</span>}
      </span>
    )
  const ultimo = c.pedidos[0]
  if (ultimo)
    return (
      <span className="apagado">
        {intervaloDeMeses(ultimo.de, ultimo.ate)}: {situacaoDoPedido(ultimo)}
        {ultimo.erro === 'nenhuma nota no período' && !c.partidas?.length && ' · se a empresa tem saídas, abra a pasta dela e informe o nº de uma nota recente'}
      </span>
    )
  return <span className="apagado">Nada buscado</span>
}

function resumoDoPedido(r, de, ate) {
  const meses = intervaloDeMeses(de, ate)
  const fora = r.recusadas.map((x) => `${x.nome || formatarCnpj(x.cnpj)} (${x.motivo.replace(/\.$/, '').toLowerCase()})`)
  const naFila = r.naFila ? `${plural(r.naFila, 'empresa na fila', 'empresas na fila')} para ${meses}.` : ''
  return [naFila, fora.length ? `Ficaram de fora: ${fora.join('; ')}.` : ''].filter(Boolean).join(' ')
}

function Lista({ empresas, janela, estado, aoMudar, aoErro }) {
  const selecao = useSelecao('captura-nfe-saidas')
  const meses = mesesDaJanela(janela)
  const [de, setDe] = useState('')
  const [ate, setAte] = useState('')
  const [busca, setBusca] = useState('')
  const [enviando, setEnviando] = useState(false)
  const deEfetivo = de || meses[meses.length - 1] || ''
  const ateEfetivo = ate && ate >= deEfetivo ? ate : deEfetivo

  const termo = busca.trim().toLowerCase()
  const digitos = termo.replace(/\D/g, '')
  const visiveis = empresas.filter((c) => !termo || c.nome.toLowerCase().includes(termo) || (digitos && c.cnpj.includes(digitos)))
  const marcadas = empresas.filter((c) => selecao.ids.has(c.cnpj))

  async function buscar() {
    setEnviando(true)
    try {
      const r = await api.post('/api/saidas/periodos', { cnpjs: marcadas.map((c) => c.cnpj), de: deEfetivo, ate: ateEfetivo })
      if (r.naFila) selecao.limpar()
      aoMudar(resumoDoPedido(r, deEfetivo, ateEfetivo))
    } catch (e) {
      aoErro(e.message)
    } finally {
      setEnviando(false)
    }
  }

  return (
    <>
      <div className="barra-notas">
        <div className="grupo-botoes">
          <button type="button" className="botao botao-claro" onClick={selecao.limpar} disabled={!marcadas.length}>
            Desmarcar todos
          </button>
          <button type="button" className="botao botao-claro" onClick={() => selecao.marcar(visiveis.map((c) => c.cnpj))} disabled={!visiveis.length}>
            Marcar todos
          </button>
        </div>
        <div className="saidas-meses">
          <label className="campo">
            <span>De</span>
            <select value={deEfetivo} onChange={(e) => setDe(e.target.value)}>
              {meses.map((m) => (
                <option key={m} value={m}>
                  {mesRotulo(m)}
                </option>
              ))}
            </select>
          </label>
          <label className="campo">
            <span>Até</span>
            <select value={ateEfetivo} onChange={(e) => setAte(e.target.value)}>
              {meses
                .filter((m) => m >= deEfetivo)
                .map((m) => (
                  <option key={m} value={m}>
                    {mesRotulo(m)}
                  </option>
                ))}
            </select>
          </label>
        </div>
        <button type="button" className="botao botao-verde" onClick={buscar} disabled={!marcadas.length || enviando || !deEfetivo} title="Só os últimos 6 meses, em todas as séries de cada empresa">
          {enviando ? 'Pondo na fila…' : `⟳ Buscar saídas (${inteiro(marcadas.length)})`}
        </button>
      </div>
      <div className="busca">
        <label htmlFor="busca-saidas">Buscar empresa</label>
        <input id="busca-saidas" type="search" value={busca} onChange={(e) => setBusca(e.target.value)} placeholder="Nome ou CNPJ" autoComplete="off" />
      </div>
      {!visiveis.length ? (
        <p className="vazio">Nenhuma empresa encontrada para essa busca.</p>
      ) : (
        <div className="tabela-moldura">
          <table className="tabela tabela-clientes tabela-captura">
            <thead>
              <tr>
                <th scope="col" className="marcar">
                  <span className="so-leitor">Buscar</span>
                </th>
                <th scope="col">Empresa</th>
                <th scope="col" className="col-cnpj">CNPJ</th>
                <th scope="col">NF-e de saída</th>
                <th scope="col" className="busca-col-acao">
                  <span className="so-leitor">Pausar</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {visiveis.map((c) => {
                const marcado = selecao.ids.has(c.cnpj)
                return (
                  <tr key={c.cnpj} className={marcado ? 'selecionada' : undefined}>
                    <td className="marcar">
                      <input type="checkbox" aria-label={`Buscar saídas de ${c.nome}`} checked={marcado} onChange={() => selecao.alternar(c.cnpj)} />
                    </td>
                    <td className="nome-cliente">
                      <Pasta para={`${BASE_SAIDAS}/${c.cnpj}`}>{c.nome}</Pasta>
                    </td>
                    <td className="mono sem-quebra">{formatarCnpj(c.cnpj)}</td>
                    <td>
                      <Situacao c={c} parado={c.pausada || !!estado?.pausada} intervaloS={estado?.intervaloS} />
                    </td>
                    <td className="busca-col-acao">
                      <BotaoPausaEmpresa c={c} aoMudar={(m) => (m ? aoErro(m) : aoMudar())} />
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
      <p className="rodape-tabela">Aparecem as empresas com certificado A1 no prazo de estado atendido pela SVRS (como o CE). As outras não têm como buscar as saídas por aqui.</p>
    </>
  )
}

// Empresa antiga: os primeiros números da série já não existem na SEFAZ e o app não acha a série sozinho. O nº de uma
// nota recente (do DANFE, do sistema da empresa ou do SPED) vira o ponto de partida da busca.
function PartidaDaEmpresa({ c, aoMudar, aoErro }) {
  const [serie, setSerie] = useState('1')
  const [numero, setNumero] = useState('')
  const [enviando, setEnviando] = useState(false)
  async function guardar(e) {
    e.preventDefault()
    setEnviando(true)
    try {
      await api.post('/api/saidas/partida', { cnpj: c.cnpj, serie, numero })
      setNumero('')
      aoMudar()
    } catch (erro) {
      aoErro(erro.message)
    } finally {
      setEnviando(false)
    }
  }
  return (
    <form className="saidas-partida" onSubmit={guardar}>
      <div className="saidas-meses">
        <label className="campo">
          <span>Série</span>
          <input value={serie} onChange={(e) => setSerie(e.target.value.replace(/\D/g, '').slice(0, 3))} inputMode="numeric" size={4} />
        </label>
        <label className="campo">
          <span>Nº de uma nota recente</span>
          <input value={numero} onChange={(e) => setNumero(e.target.value.replace(/\D/g, '').slice(0, 9))} inputMode="numeric" size={12} placeholder="Ex.: 15100" />
        </label>
        <button type="submit" className="botao botao-claro" disabled={!serie || !numero || enviando}>
          {enviando ? 'Guardando…' : 'Guardar'}
        </button>
      </div>
      <p className="apagado">
        {c.partidas?.length
          ? `A busca começa de: ${c.partidas.map((p) => `série ${p.serie}, nº ${inteiro(p.numero)}`).join('; ')}.`
          : 'Use quando a busca disser "nenhuma nota no período" e a empresa tiver NF-e de saída: empresa antiga não tem mais as primeiras notas na SEFAZ.'}
      </p>
    </form>
  )
}

function Empresa({ c, estado, aoMudar, aoErro, recarregar }) {
  const parado = c.pausada || !!estado?.pausada
  return (
    <div className="busca-pasta">
      <div className="busca-empresa-topo">
        <span>
          <Situacao c={c} parado={parado} intervaloS={estado?.intervaloS} />
        </span>
        <BotaoPausaEmpresa c={c} aoMudar={(m) => (m ? aoErro(m) : aoMudar())} />
      </div>
      <EmAndamento periodos={c.pedidos} aoMudar={aoMudar} aoErro={aoErro} titulo="Buscas por período" semNome />
      <PartidaDaEmpresa c={c} aoMudar={aoMudar} aoErro={aoErro} />
      {c.total > 0 ? <Notas cnpj={c.cnpj} direcao="saida" pausada={parado} d={c.d} recarregarEstado={recarregar} /> : <p className="apagado">Nenhuma NF-e de saída desta empresa na fila.</p>}
    </div>
  )
}

/** Conteúdo da aba Saídas. `cnpj` abre a pasta da empresa. Devolve também a trilha para a página. */
export default function CapturarSaidas({ cnpj, aoTrilha }) {
  const saidas = useApi('/api/saidas')
  const fila = useApi('/api/busca-antiga?de=999999999')
  const [erro, setErro] = useState('')
  const [aviso, setAviso] = useState('')
  const [agora, setAgora] = useState(() => new Date())
  const estado = fila.dados?.estado
  const empresas = montarEmpresas(saidas.dados, estado)
  const empresa = cnpj ? empresas.find((c) => c.cnpj === cnpj) : null
  const recarregarSaidas = saidas.recarregar
  const recarregarFila = fila.recarregar

  // Atualiza enquanto há nota para baixar, empresa sendo procurada ou pedido esperando a vez.
  const vivo = !!(estado?.pendentes || estado?.achandoNotas || saidas.dados?.rodando || (saidas.dados?.periodos || []).some((p) => ATIVO.has(p.situacao)))
  useEffect(() => {
    if (!vivo) return undefined
    const t = setInterval(() => {
      recarregarSaidas()
      recarregarFila()
    }, 5000)
    const relogio = setInterval(() => setAgora(new Date()), 1000)
    return () => {
      clearInterval(t)
      clearInterval(relogio)
    }
  }, [vivo, recarregarSaidas, recarregarFila])

  const nomeDaEmpresa = empresa?.nome || (cnpj ? formatarCnpj(cnpj) : null)
  useEffect(() => {
    aoTrilha(cnpj ? [{ rotulo: 'NF-e de saída', para: BASE_SAIDAS }, { rotulo: nomeDaEmpresa }] : undefined)
  }, [cnpj, nomeDaEmpresa, aoTrilha])

  const recarregar = () => {
    recarregarSaidas()
    recarregarFila()
  }
  const aoMudar = (texto) => {
    setErro('')
    if (texto) setAviso(texto)
    recarregar()
  }
  const acaoGeral = async (caminho) => {
    try {
      await api.post(`/api/busca-antiga/${caminho}`, {})
      recarregarFila()
    } catch (e) {
      setErro(e.message)
    }
  }

  let conteudo
  if (!saidas.dados) conteudo = !saidas.erro && <p className="vazio">Carregando…</p>
  else if (cnpj) conteudo = empresa ? <Empresa c={empresa} estado={estado} aoMudar={aoMudar} aoErro={setErro} recarregar={recarregarFila} /> : <p className="apagado">Esta empresa não pode buscar NF-e de saída: precisa de A1 no prazo e de estado atendido pela SVRS.</p>
  else if (!empresas.length) conteudo = <p className="vazio">Nenhuma empresa com certificado A1 no prazo de estado atendido pela SVRS.</p>
  else conteudo = <Lista empresas={empresas} janela={saidas.dados.janela} estado={estado} aoMudar={aoMudar} aoErro={setErro} />

  return (
    <section className="lista-captura" aria-label="NF-e de saída">
      {(erro || saidas.erro || fila.erro) && (
        <div className="faixa faixa-erro" role="alert">
          {erro || saidas.erro || fila.erro}
        </div>
      )}
      {aviso && !cnpj && (
        <div className="faixa faixa-ok" role="status">
          {aviso}
        </div>
      )}
      {/* Só aparece com a fila inteira pausada (pela Busca por chave): sem isso não haveria como continuar daqui. */}
      {estado?.pausada && (
        <div className="saidas-topo">
          <Andamento estado={estado} agora={agora} aoPausar={() => acaoGeral('pausar')} aoContinuar={() => acaoGeral('continuar')} />
        </div>
      )}
      {conteudo}
    </section>
  )
}
