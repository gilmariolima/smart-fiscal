import { useCallback, useEffect, useRef, useState } from 'react'
import Pagina from '../layout/Pagina.jsx'
import { api } from '../api.js'
import { bytesBase64 } from '../arquivoBase64.js'
import { cnpj, dinheiro, mesAno, plural } from '../formato.js'

const POR_ENVIO = 20

const MOTIVOS = {
  'nao-pdf': 'não é PDF nem ZIP',
  'pdf-invalido': 'PDF ilegível',
  'nao-e-resumo': 'não é o "Resumo Geral do Mês/Período" do Fortes',
  'varios-meses': 'tem mais de um mês: gere um PDF por mês',
  'sem-total': 'não achei a linha "Total a Recolher"',
  'zip-invalido': 'ZIP corrompido',
  'zip-sem-pdf': 'ZIP sem PDF',
  'zip-grande-demais': 'ZIP grande demais: envie o resto em outra vez',
}

function Resultado({ r }) {
  return (
    <div className="cartao importar-resultado" role="status">
      <p>
        {plural(r.novos, 'mês novo', 'meses novos')}
        {r.atualizados > 0 && `, ${plural(r.atualizados, 'corrigido', 'corrigidos')}`}
        {r.iguais > 0 && `, ${plural(r.iguais, 'já estava', 'já estavam')} aqui`}
      </p>
      {r.ignorados.length > 0 && (
        <ul className="importar-ignoradas">
          {r.ignorados.map((i, n) => (
            <li key={n}>
              <span className="importar-nome">{i.nome}</span> — {MOTIVOS[i.motivo] || i.motivo}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

const Valor = ({ centavos, falta }) =>
  centavos === null ? <span className="secundario">falta {mesAno(falta)}</span> : dinheiro(centavos / 100)

export default function FatorR() {
  const entrada = useRef(null)
  const [dados, setDados] = useState(null)
  const [ate, setAte] = useState('')
  const [escolhida, setEscolhida] = useState('')
  const [enviando, setEnviando] = useState(false)
  const [arrastando, setArrastando] = useState(false)
  const [erro, setErro] = useState('')
  const [resultado, setResultado] = useState(null)

  const carregar = useCallback(
    () => api.get(`/api/fator-r${ate ? `?ate=${ate}` : ''}`).then(setDados, (e) => setErro(e.message)),
    [ate],
  )
  useEffect(() => {
    carregar()
  }, [carregar])

  async function enviar(lista) {
    const arquivos = [...lista]
    if (!arquivos.length || enviando) return
    setErro('')
    setResultado(null)
    setEnviando(true)
    const soma = { novos: 0, iguais: 0, atualizados: 0, ignorados: [] }
    try {
      for (let i = 0; i < arquivos.length; i += POR_ENVIO) {
        const parte = await Promise.all(arquivos.slice(i, i + POR_ENVIO).map(async (a) => ({ nome: a.name, base64: await bytesBase64(a) })))
        const r = await api.post('/api/fator-r/importar', { arquivos: parte })
        for (const c of ['novos', 'iguais', 'atualizados']) soma[c] += r[c]
        soma.ignorados.push(...r.ignorados)
      }
      setResultado(soma)
    } catch (e) {
      setErro(e.message)
    } finally {
      setEnviando(false)
      if (entrada.current) entrada.current.value = ''
      carregar()
    }
  }

  async function baixar() {
    try {
      await api.baixar('/api/fator-r/planilha', { ate: dados.ate })
    } catch (e) {
      setErro(e.message)
    }
  }

  const empresas = dados?.empresas || []
  const empresa = empresas.find((e) => e.cnpj === escolhida) || empresas[0]

  async function excluir() {
    if (!window.confirm(`Excluir a folha de ${empresa.empresa} do Fator R? Para voltar, será preciso enviar os PDFs de novo.`)) return
    try {
      await api.post('/api/fator-r/excluir', { cnpj: empresa.cnpj })
      setEscolhida('')
      setResultado(null)
      await carregar()
    } catch (e) {
      setErro(e.message)
    }
  }

  return (
    <Pagina
      titulo="Fator R"
      subtitulo="Folha dos últimos 12 meses pelos PDFs do Fortes Pessoal"
      erro={erro}
      aoFecharErro={() => setErro('')}
      acoes={
        empresas.length > 0 && (
          <button type="button" className="botao botao-verde" onClick={baixar}>
            <i className="fa-solid fa-file-excel" aria-hidden="true" /> Baixar Excel
          </button>
        )
      }
    >
      <p className="importar-texto">Solte aqui os PDFs "Resumo Geral do Mês/Período", um por mês, de uma ou mais empresas.</p>
      <button
        type="button"
        className={`cartao importar-area${arrastando ? ' importar-area-ativa' : ''}`}
        disabled={enviando}
        onClick={() => entrada.current?.click()}
        onDragOver={(e) => {
          e.preventDefault()
          setArrastando(true)
        }}
        onDragLeave={() => setArrastando(false)}
        onDrop={(e) => {
          e.preventDefault()
          setArrastando(false)
          enviar(e.dataTransfer.files)
        }}
      >
        <i className="fa-solid fa-file-arrow-up" aria-hidden="true" />
        <span>{enviando ? 'Lendo os PDFs…' : 'Arraste PDFs ou um ZIP aqui, ou clique para escolher'}</span>
      </button>
      <input ref={entrada} type="file" multiple accept=".pdf,.zip" hidden onChange={(e) => enviar(e.target.files)} />
      {resultado && <Resultado r={resultado} />}

      {empresa && (
        <>
          <div className="fator-r-filtros">
            <label>
              <span className="rot">Empresa</span>
              <select className="entrada" value={empresa.cnpj} onChange={(e) => setEscolhida(e.target.value)}>
                {empresas.map((e) => (
                  <option key={e.cnpj} value={e.cnpj}>
                    {e.empresa} ({cnpj(e.cnpj)}) — {e.faltam.length ? `falta ${plural(e.faltam.length, 'mês', 'meses')}` : 'completa'}
                  </option>
                ))}
              </select>
            </label>
            <label>
              <span className="rot">Último mês</span>
              <input className="entrada" type="month" value={dados.ate} onChange={(e) => e.target.value && setAte(e.target.value)} />
            </label>
            <button type="button" className="botao botao-claro" onClick={excluir}>
              Excluir empresa
            </button>
          </div>
          <div className="tabela-moldura">
            <table className="tabela">
              <thead>
                <tr>
                  <th scope="col">Mês/Ano</th>
                  <th scope="col" className="num">Salário</th>
                  <th scope="col" className="num">Encargos INSS + FGTS</th>
                </tr>
              </thead>
              <tbody>
                {empresa.linhas.map((l) => (
                  <tr key={l.mes}>
                    <td>{mesAno(l.mes)}</td>
                    <td className="num">
                      <Valor centavos={l.salario} falta={l.faltaSalario} />
                    </td>
                    <td className="num">
                      <Valor centavos={l.encargos} falta={l.faltaEncargos} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </Pagina>
  )
}
