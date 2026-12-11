'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const PDFDocument = require('pdfkit')
const { zipSync, unzipSync, strFromU8 } = require('fflate')
const { abrirBanco } = require('../src/db')
const { lerResumoDaFolha, montarTabela, criarFatorR } = require('../src/services/fatorR')

const CNPJ = '11222333000181'

// PDF com o desenho do "Resumo Geral do Mês/Período" do Fortes Pessoal (valores fictícios).
function pdfFolha({ empresa = 'EMPRESA EXEMPLO LTDA', cnpj = '11.222.333/0001-81', mes = '10/2025', ate = mes, total = ['10.000,00', '800,00', '9.000,00', '720,00', '0,00'], segundaPagina = false, titulo = 'Resumo Geral do Mês/Período' } = {}) {
  return new Promise((resolve) => {
    const doc = new PDFDocument({ size: 'A4' })
    const partes = []
    doc.on('data', (d) => partes.push(d))
    doc.on('end', () => resolve(Buffer.concat(partes)))
    const cabecalho = () => {
      doc.fontSize(9)
      doc.text(titulo, 200, 30, { lineBreak: false })
      doc.text(`Empresa: ${empresa} - CNPJ: ${cnpj}`, 30, 60, { lineBreak: false })
      doc.text(`Mês/Ano: ${mes} a ${ate}`, 30, 72, { lineBreak: false })
    }
    cabecalho()
    doc.text('Total de Proventos:', 147, 300, { lineBreak: false })
    doc.text('99.999,99', 256, 300, { lineBreak: false })
    if (segundaPagina) {
      doc.addPage()
      cabecalho()
    }
    if (total) {
      doc.text('Resumo de INSS e FGTS', 31, 400, { lineBreak: false })
      // Fora de ordem e com 1 ponto de diferença na altura, como no PDF de verdade.
      ;[[449, 3], [206, 0], [546, 4], [292, 1], [389, 2]].forEach(([x, i]) => doc.text(total[i], x, 451, { lineBreak: false }))
      doc.text('Total a Recolher', 42, 450, { lineBreak: false })
    }
    doc.end()
  })
}

const b64 = (buffer) => Buffer.from(buffer).toString('base64')

test('lê empresa, mês e a linha Total a Recolher', async () => {
  assert.deepEqual(await lerResumoDaFolha(await pdfFolha()), {
    cnpj: CNPJ, empresa: 'EMPRESA EXEMPLO LTDA', mes: '2025-10', baseInss: 1000000, inss: 80000, baseFgts: 900000, fgts: 72000,
  })
})

test('lê o total que caiu na segunda página', async () => {
  assert.equal((await lerResumoDaFolha(await pdfFolha({ segundaPagina: true }))).inss, 80000)
})

test('recusa o que não é o resumo de um mês só', async () => {
  const motivo = async (buffer) => lerResumoDaFolha(buffer).then(() => null, (e) => e.motivo)
  assert.equal(await motivo(Buffer.from('oi')), 'pdf-invalido')
  assert.equal(await motivo(await pdfFolha({ titulo: 'Folha de Pagamento' })), 'nao-e-resumo')
  assert.equal(await motivo(await pdfFolha({ ate: '12/2025' })), 'varios-meses')
  assert.equal(await motivo(await pdfFolha({ total: null })), 'sem-total')
})

test('tabela: salário de 1 mês antes, encargos de 2 meses antes', () => {
  const mes = (m, baseInss, inss, fgts) => ({ mes: m, baseInss, inss, baseFgts: 0, fgts })
  const linhas = montarTabela([mes('2025-11', 1200000, 90000, 95000), mes('2025-10', 1000000, 80000, 72000)], '2026-10')
  assert.equal(linhas.length, 12)
  assert.deepEqual(linhas[0], { mes: '2025-11', salario: 920000, encargos: null, faltaSalario: null, faltaEncargos: '2025-09' })
  assert.deepEqual(linhas[1], { mes: '2025-12', salario: 1110000, encargos: 152000, faltaSalario: null, faltaEncargos: null })
  assert.deepEqual(linhas[2], { mes: '2026-01', salario: null, encargos: 185000, faltaSalario: '2025-12', faltaEncargos: null })
  assert.equal(linhas[11].mes, '2026-10')
})

test('importar guarda por empresa e mês; repetido não soma, corrigido substitui', async () => {
  const s = criarFatorR({ db: abrirBanco(':memory:') })
  const out = await pdfFolha()
  const r = await s.importar([{ nome: 'a.pdf', base64: b64(out) }, { nome: 'copia.pdf', base64: b64(out) }, { nome: 'x.txt', base64: b64('x') }])
  assert.deepEqual([r.novos, r.iguais, r.atualizados], [1, 1, 0])
  assert.deepEqual(r.ignorados, [{ nome: 'x.txt', motivo: 'nao-pdf' }])
  const r2 = await s.importar([{ nome: 'b.pdf', base64: b64(await pdfFolha({ total: ['10.500,00', '840,00', '9.000,00', '720,00', '0,00'] })) }])
  assert.deepEqual([r2.novos, r2.iguais, r2.atualizados], [0, 0, 1])
  const { ate, empresas } = s.listar()
  assert.equal(ate, '2025-11')
  assert.equal(empresas.length, 1)
  assert.equal(empresas[0].linhas[11].salario, 966000)
})

test('importar abre ZIP com pastas dentro', async () => {
  const s = criarFatorR({ db: abrirBanco(':memory:') })
  const zip = zipSync({ 'LOJA/10-25.pdf': new Uint8Array(await pdfFolha()), 'LOJA/11-25.pdf': new Uint8Array(await pdfFolha({ mes: '11/2025' })), 'LOJA/leia.txt': new Uint8Array([1]) })
  assert.equal((await s.importar([{ nome: 'loja.zip', base64: b64(zip) }])).novos, 2)
  assert.deepEqual((await s.importar([{ nome: 'ruim.zip', base64: b64('nada') }])).ignorados, [{ nome: 'ruim.zip', motivo: 'zip-invalido' }])
})

test('excluir tira a empresa', async () => {
  const s = criarFatorR({ db: abrirBanco(':memory:') })
  await s.importar([{ nome: 'a.pdf', base64: b64(await pdfFolha()) }])
  assert.equal(s.excluir(CNPJ), true)
  assert.equal(s.excluir(CNPJ), false)
  assert.deepEqual(s.listar(), { ate: null, empresas: [] })
})

test('planilha no desenho da tabela, uma aba por empresa, com nomes de aba sem repetir', async () => {
  const s = criarFatorR({ db: abrirBanco(':memory:') })
  const nome = 'COMERCIO DE ALIMENTOS MUITO GRANDE DO NORTE'
  await s.importar([
    { nome: 'a.pdf', base64: b64(await pdfFolha({ empresa: nome + ' A' })) },
    { nome: 'b.pdf', base64: b64(await pdfFolha({ empresa: nome + ' B', cnpj: '11.222.333/0002-62' })) },
  ])
  const zip = unzipSync(new Uint8Array(await s.planilha('2025-12')))
  const nomes = [...strFromU8(zip['xl/workbook.xml']).matchAll(/<sheet name="([^"]+)"/g)].map((m) => m[1])
  assert.equal(new Set(nomes).size, 2)
  assert.ok(nomes.every((n) => n.length <= 31))
  assert.doesNotMatch(strFromU8(zip['xl/workbook.xml']), /definedNames/)
  const aba = strFromU8(zip['xl/worksheets/sheet1.xml'])
  assert.match(aba, /PEGA SALARIO 12\/2024/)
  assert.match(aba, /ENCARGOS INSS \+ FGTS/)
  assert.match(aba, /<c r="C17" s="6"><v>9200<\/v>/) // nov/25 ← 10/2025
  assert.match(aba, /<c r="D18" s="6"><v>1520<\/v>/) // dez/25 ← 10/2025
  assert.match(aba, /<c r="C18" s="6"\/>/) // sem PDF: em branco
})
