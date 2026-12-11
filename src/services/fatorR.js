'use strict'

// Fator R: lê o PDF "Resumo Geral do Mês/Período" do Fortes Pessoal (linha "Total a Recolher") e monta a
// tabela de 12 meses da empresa. Valores em centavos.
//   Salário do mês M          = folha de M-1: base do INSS - INSS
//   Encargos INSS + FGTS de M = folha de M-2: INSS + FGTS

const { unzipSync } = require('fflate')
const { montarPlanilhaFatorR } = require('./planilhaFatorR')

const LIMITE_PDF = 10 * 1024 * 1024
const LIMITE_ZIP = 200 * 1024 * 1024

class ErroFolha extends Error {
  constructor(motivo) {
    super(motivo)
    this.motivo = motivo
  }
}

const centavos = (texto) => Math.round(Number(texto.replace(/\./g, '').replace(',', '.')) * 100)

/** 'AAAA-MM' + n meses. */
function somarMeses(mes, n) {
  const [a, m] = mes.split('-').map(Number)
  const total = a * 12 + m - 1 + n
  return `${Math.floor(total / 12)}-${String((total % 12) + 1).padStart(2, '0')}`
}

// Textos da página agrupados por linha (a altura varia até 2 pontos dentro da mesma linha), da esquerda para a direita.
async function linhasDoPdf(bytes) {
  let pdf
  try {
    const { getDocumentProxy } = await import('unpdf')
    pdf = await getDocumentProxy(new Uint8Array(bytes), { verbosity: 0 })
  } catch {
    throw new ErroFolha('pdf-invalido')
  }
  try {
    const linhas = []
    for (let p = 1; p <= pdf.numPages; p++) {
      const { items } = await (await pdf.getPage(p)).getTextContent()
      const daPagina = []
      const textos = items.filter((i) => i.str?.trim()).map((i) => ({ x: i.transform[4], y: i.transform[5], texto: i.str.trim() }))
      for (const t of textos.sort((a, b) => b.y - a.y)) {
        const ultima = daPagina.at(-1)
        if (ultima && ultima.y - t.y <= 2) ultima.itens.push(t)
        else daPagina.push({ y: t.y, itens: [t] })
      }
      for (const l of daPagina) linhas.push(l.itens.sort((a, b) => a.x - b.x).map((i) => i.texto).join(' '))
    }
    return linhas
  } finally {
    await pdf.destroy?.()
  }
}

/** @returns {Promise<{cnpj, empresa, mes, baseInss, inss, baseFgts, fgts}>} Recusa com ErroFolha(motivo). */
async function lerResumoDaFolha(bytes) {
  const linhas = await linhasDoPdf(bytes)
  const texto = linhas.join('\n')
  if (!/Resumo Geral do M[êe]s/i.test(texto)) throw new ErroFolha('nao-e-resumo')
  const empresa = /Empresa:\s*(.+?)\s*-\s*CNPJ:\s*(\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2})/.exec(texto)
  const periodo = /M[êe]s\/Ano:\s*(\d{2})\/(\d{4})\s*a\s*(\d{2})\/(\d{4})/.exec(texto)
  if (!empresa || !periodo) throw new ErroFolha('nao-e-resumo')
  const [, m1, a1, m2, a2] = periodo
  if (m1 !== m2 || a1 !== a2) throw new ErroFolha('varios-meses')
  const totais = linhas.filter((l) => /^Total a Recolher\b/i.test(l))
  // Base INSS, INSS, base FGTS, FGTS e contribuição social: outra quantidade é outro layout.
  const valores = totais.length === 1 ? totais[0].match(/\d{1,3}(?:\.\d{3})*,\d{2}/g) || [] : []
  if (valores.length !== 5) throw new ErroFolha('sem-total')
  const [baseInss, inss, baseFgts, fgts] = valores.map(centavos)
  return { cnpj: empresa[2].replace(/\D/g, ''), empresa: empresa[1].replace(/\s+/g, ' '), mes: `${a1}-${m1}`, baseInss, inss, baseFgts, fgts }
}

/** As 12 linhas que terminam em `ate` (AAAA-MM). Mês sem PDF: valor null e o mês que falta. */
function montarTabela(folhas, ate) {
  const porMes = new Map(folhas.map((f) => [f.mes, f]))
  return Array.from({ length: 12 }, (_, i) => {
    const mes = somarMeses(ate, i - 11)
    const doSalario = porMes.get(somarMeses(mes, -1))
    const dosEncargos = porMes.get(somarMeses(mes, -2))
    return {
      mes,
      salario: doSalario ? doSalario.baseInss - doSalario.inss : null,
      encargos: dosEncargos ? dosEncargos.inss + dosEncargos.fgts : null,
      faltaSalario: doSalario ? null : somarMeses(mes, -1),
      faltaEncargos: dosEncargos ? null : somarMeses(mes, -2),
    }
  })
}

// PDFs dos arquivos soltos na tela, abrindo os ZIPs.
function separarPdfs(arquivos, ignorados) {
  const pdfs = []
  for (const { nome, base64 } of arquivos) {
    const bytes = Buffer.from(base64, 'base64')
    if (/\.pdf$/i.test(nome)) pdfs.push({ nome, bytes })
    else if (!/\.zip$/i.test(nome)) ignorados.push({ nome, motivo: 'nao-pdf' })
    else {
      try {
        let total = 0
        const dentro = unzipSync(new Uint8Array(bytes), {
          filter: (f) => {
            if (!/\.pdf$/i.test(f.name) || f.originalSize > LIMITE_PDF) return false
            total += f.originalSize
            return total <= LIMITE_ZIP
          },
        })
        for (const [n, conteudo] of Object.entries(dentro)) pdfs.push({ nome: n, bytes: Buffer.from(conteudo) })
        if (!Object.keys(dentro).length) ignorados.push({ nome, motivo: 'zip-sem-pdf' })
        else if (total > LIMITE_ZIP) ignorados.push({ nome, motivo: 'zip-grande-demais' })
      } catch {
        ignorados.push({ nome, motivo: 'zip-invalido' })
      }
    }
  }
  return pdfs
}

function criarFatorR({ db }) {
  const sql = {
    ler: db.prepare('SELECT base_inss baseInss, inss, base_fgts baseFgts, fgts FROM folha_meses WHERE cnpj = ? AND mes = ?'),
    gravar: db.prepare(`INSERT OR REPLACE INTO folha_meses (cnpj, mes, empresa, base_inss, inss, base_fgts, fgts)
      VALUES (@cnpj, @mes, @empresa, @baseInss, @inss, @baseFgts, @fgts)`),
    todas: db.prepare('SELECT cnpj, mes, empresa, base_inss baseInss, inss, base_fgts baseFgts, fgts FROM folha_meses ORDER BY cnpj, mes'),
    excluir: db.prepare('DELETE FROM folha_meses WHERE cnpj = ?'),
  }

  /** @param {{ nome: string, base64: string }[]} arquivos */
  async function importar(arquivos) {
    const r = { novos: 0, iguais: 0, atualizados: 0, ignorados: [] }
    for (const { nome, bytes } of separarPdfs(arquivos, r.ignorados)) {
      let folha
      try {
        folha = await lerResumoDaFolha(bytes)
      } catch (e) {
        r.ignorados.push({ nome, motivo: e.motivo || 'pdf-invalido' })
        continue
      }
      const antes = sql.ler.get(folha.cnpj, folha.mes)
      if (!antes) r.novos++
      else if (['baseInss', 'inss', 'baseFgts', 'fgts'].every((c) => antes[c] === folha[c])) r.iguais++
      else r.atualizados++
      sql.gravar.run(folha)
    }
    return r
  }

  /** Sem `ate`, termina no mês seguinte ao da folha mais nova (a que preenche o último salário). */
  function listar(ate) {
    const porEmpresa = new Map()
    let maisNovo = null
    for (const f of sql.todas.all()) {
      if (!porEmpresa.has(f.cnpj)) porEmpresa.set(f.cnpj, [])
      porEmpresa.get(f.cnpj).push(f)
      if (!maisNovo || f.mes > maisNovo) maisNovo = f.mes
    }
    if (!maisNovo) return { ate: ate || null, empresas: [] }
    const fim = ate || somarMeses(maisNovo, 1)
    const empresas = [...porEmpresa].map(([cnpj, folhas]) => {
      const linhas = montarTabela(folhas, fim)
      const faltam = [...new Set(linhas.flatMap((l) => [l.faltaSalario, l.faltaEncargos]).filter(Boolean))].sort()
      return { cnpj, empresa: folhas.at(-1).empresa, linhas, faltam } // nome do PDF mais novo
    })
    return { ate: fim, empresas: empresas.sort((a, b) => a.empresa.localeCompare(b.empresa, 'pt-BR')) }
  }

  return {
    importar,
    listar,
    excluir: (cnpj) => sql.excluir.run(cnpj).changes > 0,
    /** Excel com uma aba por empresa; null sem nenhuma folha. */
    async planilha(ate) {
      const { empresas } = listar(ate)
      return empresas.length ? montarPlanilhaFatorR(empresas) : null
    },
  }
}

module.exports = { lerResumoDaFolha, montarTabela, criarFatorR, somarMeses }
