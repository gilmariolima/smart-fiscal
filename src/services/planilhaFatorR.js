'use strict'

// Planilha do Fator R no desenho da tabela do escritório: uma aba por empresa, cabeçalho na linha 5,
// 12 meses da linha 7 à 18, colunas Salário e Encargos. A coluna E (INSS CPP do DAS) é preenchida à mão.

const { montarXlsx, serieExcel, escapar, nomeDeAba } = require('./planilha')

const mesBarra = (mes) => `${mes.slice(5)}/${mes.slice(0, 4)}`

function mesAntes(mes, n) {
  const d = new Date(Date.UTC(+mes.slice(0, 4), +mes.slice(5) - 1 - n, 1))
  return d.toISOString().slice(0, 7)
}

// Estilos de planilha.js: 4 = texto no amarelo, 5 = mês no amarelo, 6 = reais.
const texto = (ref, t) => `<c r="${ref}" s="4" t="inlineStr"><is><t>${escapar(t)}</t></is></c>`
const numero = (ref, v, s) => `<c r="${ref}" s="${s}"><v>${v}</v></c>`
const reais = (ref, v) => (v === null ? `<c r="${ref}" s="6"/>` : numero(ref, v / 100, 6))

function aba(linhas) {
  const primeiro = linhas[0].mes
  const rows = [
    `<row r="5">${texto('C5', `PEGA SALARIO ${mesBarra(mesAntes(primeiro, 1))}`)}${texto('D5', `PEGA O VALOR DOS ENCARGOS DE ${mesBarra(mesAntes(primeiro, 2))}`)}${texto('E5', `INSS CPP PEGA DO DAS DE ${mesBarra(mesAntes(primeiro, 1))}`)}</row>`,
    `<row r="6">${texto('B6', 'MÊS/ANO')}${texto('C6', 'SALARIO')}${texto('D6', 'ENCARGOS INSS + FGTS')}</row>`,
    ...linhas.map((l, i) => {
      const n = i + 7
      return `<row r="${n}">${numero(`A${n}`, i + 1, 4)}${numero(`B${n}`, serieExcel(`${l.mes}-01`), 5)}${reais(`C${n}`, l.salario)}${reais(`D${n}`, l.encargos)}</row>`
    }),
  ]
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
    + '<cols><col min="3" max="3" width="25" customWidth="1"/><col min="4" max="5" width="42" customWidth="1"/></cols>'
    + `<sheetData>${rows.join('')}</sheetData></worksheet>`
}

// O Excel recusa duas abas com o mesmo nome (sem diferenciar maiúsculas).
function nomesSemRepetir(nomes) {
  const usados = new Set()
  return nomes.map((nome, i) => {
    const base = nomeDeAba(nome.replace(/'/g, ''), i)
    let final = base
    for (let n = 2; usados.has(final.toLowerCase()); n++) final = `${base.slice(0, 31 - ` (${n})`.length)} (${n})`
    usados.add(final.toLowerCase())
    return final
  })
}

/** @param {{ empresa: string, linhas: object[] }[]} empresas */
function montarPlanilhaFatorR(empresas) {
  const nomes = nomesSemRepetir(empresas.map((e) => e.empresa))
  return montarXlsx(empresas.map((e, i) => ({ nome: nomes[i], xml: aba(e.linhas) })))
}

module.exports = { montarPlanilhaFatorR }
