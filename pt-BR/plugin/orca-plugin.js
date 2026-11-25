// Traduz o plugin do OrcaSlicer (orca-plugin/justtprint.py, do autor) para o português do Brasil, na montagem da imagem.
// O arquivo do autor NÃO muda no repositório: este script troca só o texto que aparece na tela, no arquivo
// que fica dentro da imagem, e o servidor (src/server/orca-plugin.js) serve esse arquivo em /api/orca/plugin.py.
// A versão (PLUGIN_VERSION) e o cabeçalho [tool.orcaslicer.plugin] ficam como estão: o servidor e o plugin
// comparam VERSÃO (nunca hash do arquivo), então a tradução não cria "versão nova" eterna.
// Cada troca é por texto EXATO (orca-plugin.txt). Se o autor mudar um trecho (texto não achado, ou achado
// um número de vezes diferente do esperado), a montagem FALHA, como num patch que não encaixa.
// Uso: node orca-plugin.js <arquivo.py> [<saida.py>]   (sem <saida.py> troca o próprio arquivo)
'use strict';
const fs = require('fs');
const path = require('path');

// Lê o dicionário: linhas "< original", "> tradução", (opcional) "x N" e "c" (a troca também muda código); ";;" é comentário.
function lerDicionario(arquivo) {
  const entradas = [];
  let atual = null;
  for (const linha of fs.readFileSync(arquivo, 'utf8').split('\n')) {
    if (linha.startsWith('< ')) { atual = { de: linha.slice(2), para: null, vezes: 1, codigo: false }; entradas.push(atual); }
    else if (linha.startsWith('> ') && atual) atual.para = linha.slice(2);
    else if (/^x \d+$/.test(linha) && atual) atual.vezes = Number(linha.slice(2));
    else if (linha === 'c' && atual) atual.codigo = true;
  }
  for (const e of entradas) if (e.para === null) throw new Error(`entrada sem tradução: ${e.de.slice(0, 60)}`);
  return entradas;
}

// Aplica as trocas numa passada só (uma tradução nunca é traduzida de novo). Devolve o texto novo;
// lança erro se algum trecho não aparece exatamente o número de vezes esperado ou se dois se sobrepõem.
function traduzir(texto, entradas) {
  const vistos = new Set();
  const achados = []; // [início, fim, entrada]
  for (const e of entradas) {
    if (vistos.has(e.de)) throw new Error(`trecho repetido no dicionário: ${e.de.slice(0, 60)}`);
    vistos.add(e.de);
    let i = -1;
    let n = 0;
    while ((i = texto.indexOf(e.de, i + 1)) !== -1) { achados.push([i, i + e.de.length, e]); n++; }
    if (n !== e.vezes) throw new Error(`plugin NÃO ENCAIXA: achei ${n}x (esperava ${e.vezes}x): ${e.de.slice(0, 80)}`);
  }
  achados.sort((a, b) => a[0] - b[0]);
  for (let k = 1; k < achados.length; k++) {
    if (achados[k][0] < achados[k - 1][1]) throw new Error(`dois trechos se sobrepõem: ${achados[k - 1][2].de.slice(0, 50)} / ${achados[k][2].de.slice(0, 50)}`);
  }
  let saida = '';
  let pos = 0;
  for (const [ini, fim, e] of achados) { saida += texto.slice(pos, ini) + e.para; pos = fim; }
  return saida + texto.slice(pos);
}

module.exports = { lerDicionario, traduzir };

if (require.main === module) {
  const [entrada, saida = entrada] = process.argv.slice(2);
  if (!entrada) { console.error('uso: node orca-plugin.js <arquivo.py> [<saida.py>]'); process.exit(2); }
  try {
    const texto = fs.readFileSync(entrada, 'utf8');
    const traduzido = traduzir(texto, lerDicionario(path.join(__dirname, 'orca-plugin.txt')));
    fs.writeFileSync(saida, traduzido);
    console.log(`  plugin do OrcaSlicer traduzido: ${saida}`);
  } catch (erro) { console.error(`  ${erro.message}`); process.exit(1); }
}
