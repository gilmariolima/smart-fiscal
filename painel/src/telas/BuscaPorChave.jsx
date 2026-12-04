import { useEffect, useState } from 'react'
import { Navigate, useParams } from 'react-router'
import Pagina from '../layout/Pagina.jsx'
import Pasta from '../componentes/Pasta.jsx'
import { api } from '../api.js'
import { useApi } from '../useApi.js'
import { cnpj as formatarCnpj, plural } from '../formato.js'
import { Andamento, Barra, BotaoPausaEmpresa, ContaDaEmpresa, Notas, estadoDaEmpresa } from './filaSvrs.jsx'

// Busca por chave: NF-e de entrada antigas pelas chaves coladas, baixadas pela SVRS uma por minuto.
// As NF-e de saída ficam em Capturar → NF-e → Saídas (a fila da SVRS é a mesma: pausar aqui pausa lá).

const BASE = '/busca-por-chave'
const VAZIA = { total: 0, pendentes: 0, baixadas: 0, problemas: 0 }
const entradasDe = (c) => c.direcoes?.entrada || VAZIA

// ---------- colar as chaves ----------

function NotasDeEntrada({ clientes, aoAdicionar }) {
  const [cnpj, setCnpj] = useState('')
  const [texto, setTexto] = useState('')
  const [enviando, setEnviando] = useState(false)
  async function buscar(e) {
    e.preventDefault()
    setEnviando(true)
    try {
      const r = await api.post('/api/busca-antiga', { cnpj, texto })
      setTexto('')
      aoAdicionar(resumoDaAdicao(r))
    } catch (e2) {
      aoAdicionar(null, e2.message)
    } finally {
      setEnviando(false)
    }
  }
  return (
    <form className="busca-colar" onSubmit={buscar}>
      <p className="apagado">Notas que a empresa recebeu e a captura não trouxe (mais de 90 dias). Cole as chaves de acesso.</p>
      <label className="campo">
        <span>Empresa</span>
        <select value={cnpj} onChange={(e) => setCnpj(e.target.value)} required>
          <option value="">Escolha a empresa</option>
          {clientes.map((c) => (
            <option key={c.cnpj} value={c.cnpj}>
              {c.apelido || c.razaoSocial}
            </option>
          ))}
        </select>
      </label>
      <label className="campo">
        <span>Chaves (uma por linha ou como vierem)</span>
        <textarea className="antigas-chaves" rows={4} value={texto} onChange={(e) => setTexto(e.target.value)} required spellCheck={false} />
      </label>
      <div className="antigas-acoes">
        <button type="submit" className="botao botao-azul" disabled={enviando || !cnpj || !texto.trim()}>
          {enviando ? 'Enviando…' : 'Buscar'}
        </button>
      </div>
    </form>
  )
}

function resumoDaAdicao(r) {
  const partes = [
    r.repetidas > 0 && plural(r.repetidas, 'repetida ignorada', 'repetidas ignoradas'),
    r.naoNfe > 0 && plural(r.naoNfe, 'não é NF-e', 'não são NF-e'),
    r.outroEstado > 0 && plural(r.outroEstado, 'de estado com SEFAZ própria', 'de estados com SEFAZ própria'),
  ].filter(Boolean)
  return `${plural(r.adicionadas, 'chave na fila', 'chaves na fila')}${partes.length ? ` (${partes.join(', ')})` : ''}`
}

// ---------- fila das entradas ----------

// Estado da empresa olhando só as entradas (as saídas dela aparecem no Capturar).
const soEntradas = (c) => {
  const d = entradasDe(c)
  return { ...c, total: d.total, pendentes: d.pendentes, problemas: d.problemas, achandoNotas: false }
}

function Empresas({ clientes, aoMudar, intervaloS, pausadaGeral }) {
  if (!clientes.length) return <p className="apagado">Nenhuma chave na fila.</p>
  // Quem ainda tem nota para baixar fica em cima; as concluídas descem (a ordem do nome vem do servidor).
  const ordem = [...clientes].sort((a, b) => (b.pendentes > 0) - (a.pendentes > 0))
  return (
    <div className="tabela-moldura">
      <table className="tabela busca-empresas">
        <tbody>
          {ordem.map((c) => (
            <tr key={c.cnpj}>
              <td>
                <Pasta para={`${BASE}/${c.cnpj}`}>{c.nome}</Pasta>
              </td>
              <td className="busca-col-barra">
                <Barra feito={c.total - c.pendentes} total={c.total} />
              </td>
              <td className="sem-quebra busca-col-conta">
                <ContaDaEmpresa feito={c.total - c.pendentes} total={c.total} pendentes={c.pendentes} parado={c.pausada || pausadaGeral} intervaloS={intervaloS} />
                {c.problemas > 0 && <span className="busca-erro"> · {plural(c.problemas, 'problema', 'problemas')}</span>}
              </td>
              <td className={`sem-quebra busca-col-estado busca-estado-${estadoDaEmpresa(c).toLowerCase().replace(/\s/g, '-')}`}>{estadoDaEmpresa(c)}</td>
              <td className="busca-col-acao">
                <BotaoPausaEmpresa c={c} aoMudar={aoMudar} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

// ---------- tela ----------

export default function BuscaPorChave() {
  const { cnpj, direcao } = useParams()
  const clientes = useApi('/api/clientes')
  // Só o estado (o resumo por empresa): a lista de notas é carregada dentro da pasta.
  const fila = useApi('/api/busca-antiga?de=999999999')
  const [erro, setErro] = useState('')
  const [aviso, setAviso] = useState('')
  const [agora, setAgora] = useState(() => new Date())
  const estado = fila.dados?.estado
  const pendentes = estado?.pendentes || 0
  const achandoNotas = !!estado?.achandoNotas
  const { recarregar } = fila

  // Atualiza enquanto há nota para baixar ou saídas sendo achadas (a fila e o relógio são os mesmos).
  useEffect(() => {
    if (!pendentes && !achandoNotas) return undefined
    const lista = setInterval(recarregar, 5000)
    const relogio = setInterval(() => setAgora(new Date()), 1000)
    return () => {
      clearInterval(lista)
      clearInterval(relogio)
    }
  }, [pendentes, achandoNotas, recarregar])

  // Endereço antigo da pasta de saídas: agora mora no Capturar.
  if (direcao === 'saida') return <Navigate to={`/capturar/nfe/saidas/${cnpj}`} replace />

  function aoAdicionar(texto, mensagemDeErro) {
    if (mensagemDeErro) return setErro(mensagemDeErro)
    setErro('')
    setAviso(texto)
    recarregar()
  }
  const aoMudarEmpresa = (mensagemDeErro) => (mensagemDeErro ? setErro(mensagemDeErro) : recarregar())
  const acaoGeral = async (caminho) => {
    try {
      await api.post(`/api/busca-antiga/${caminho}`, {})
      recarregar()
    } catch (e) {
      setErro(e.message)
    }
  }

  const comCertificado = (clientes.dados?.clientes || []).filter((c) => c.temCertificado && !c.escritorio)
  const empresas = (estado?.clientes || []).filter((c) => entradasDe(c).total > 0).map(soEntradas)
  const empresa = cnpj ? empresas.find((c) => c.cnpj === cnpj) : null
  const parado = !!(empresa?.pausada || estado?.pausada)
  const trilha = cnpj ? [{ rotulo: 'Fila de downloads', para: BASE }, { rotulo: empresa?.nome || formatarCnpj(cnpj) }] : undefined

  return (
    <Pagina
      titulo="Busca por chave"
      subtitulo="NF-e de entrada pela SVRS, uma por minuto"
      acoes={<Andamento estado={estado} agora={agora} aoPausar={() => acaoGeral('pausar')} aoContinuar={() => acaoGeral('continuar')} />}
      trilha={trilha}
      erro={erro || fila.erro}
      aoFecharErro={() => setErro('')}
      aviso={aviso}
    >
      {!cnpj && (
        <>
          <section className="cartao busca-adicionar">
            <NotasDeEntrada clientes={comCertificado} aoAdicionar={aoAdicionar} />
          </section>
          <h2 className="busca-titulo">Fila de downloads</h2>
          <Empresas clientes={empresas} aoMudar={aoMudarEmpresa} intervaloS={estado?.intervaloS} pausadaGeral={!!estado?.pausada} />
        </>
      )}
      {cnpj && (
        <div className="busca-pasta">
          {empresa ? (
            <>
              <div className="busca-empresa-topo">
                <span>
                  {estadoDaEmpresa(empresa)} · <ContaDaEmpresa feito={empresa.total - empresa.pendentes} total={empresa.total} pendentes={empresa.pendentes} parado={parado} intervaloS={estado?.intervaloS} />
                </span>
                <BotaoPausaEmpresa c={empresa} aoMudar={aoMudarEmpresa} />
              </div>
              <Notas cnpj={cnpj} direcao="entrada" pausada={parado} d={entradasDe(empresa)} recarregarEstado={recarregar} />
            </>
          ) : (
            <p className="apagado">Nenhuma chave de entrada desta empresa na fila.</p>
          )}
        </div>
      )}
    </Pagina>
  )
}
