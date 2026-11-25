// Ajudante do teste test_orca_plugin_ptbr.py: o que o Python não faz sozinho (rodar o tradutor e ler o JavaScript da página).
// Comandos:
//   traduzir <entrada.py> <saida.py> [--sem-codigo]   traduz; com --sem-codigo deixa de fora as trocas marcadas "c"
//   pagina <arquivo.py> [<script.js>]                 imprime em JSON o que o teste compara da página do plugin; com <script.js> grava também o script avulso
'use strict';
const fs = require('fs');
const path = require('path');
const raiz = path.join(__dirname, '..', '..');
const { lerDicionario, traduzir } = require(path.join(raiz, 'pt-BR', 'plugin', 'orca-plugin.js'));
const acorn = require(path.join(raiz, 'node_modules', 'acorn'));
const dicionario = path.join(raiz, 'pt-BR', 'plugin', 'orca-plugin.txt');

// A página do plugin (HTML + script) é a string PAGE do arquivo .py.
function pagina(texto) {
  const ini = texto.indexOf('PAGE = r"""') + 'PAGE = r"""'.length;
  return texto.slice(ini, texto.indexOf('\n"""\n', ini));
}

// Árvore do JavaScript com todo texto de string apagado: sobra só a estrutura (nomes, operadores, chamadas).
function esqueleto(js) {
  const arvore = acorn.parse(js, { ecmaVersion: 2022 });
  return JSON.stringify(arvore, (chave, valor) => {
    if (chave === 'start' || chave === 'end') return undefined; // posições mudam com o tamanho do texto
    if (chave === 'raw') return undefined; // o texto cru da string
    if (chave === 'cooked') return typeof valor === 'string' ? '' : valor;
    if (chave === 'value' && typeof valor === 'string') return '';
    return valor;
  });
}

// Todo texto de string do JavaScript (aspas e modelos `...`), para o teste procurar inglês que sobrou.
function literais(js) {
  const saida = [];
  (function andar(no) {
    if (!no || typeof no.type !== 'string') return;
    if (no.type === 'Literal' && typeof no.value === 'string') saida.push(no.value);
    if (no.type === 'TemplateElement') saida.push(no.value.cooked);
    for (const chave of Object.keys(no)) {
      const v = no[chave];
      if (Array.isArray(v)) v.forEach(andar);
      else if (v && typeof v.type === 'string') andar(v);
    }
  })(acorn.parse(js, { ecmaVersion: 2022 }));
  return saida;
}

// As strings do script que são código, não tela: lados de ===/!==, nomes de campo, tudo que vai dentro de send({...}) e
// change({...}), argumentos de $('id'), closest/querySelector/matches/classList, o nível do toast(texto, 'error') e o que
// vai para className. Traduzir qualquer uma quebra o plugin sem erro nenhum, então elas têm de ser idênticas.
function protegidos(js) {
  const saida = [];
  const textos = (no) => { // todas as strings dentro de um trecho
    (function andar(n) {
      if (!n || typeof n.type !== 'string') return;
      if (n.type === 'Literal' && typeof n.value === 'string') saida.push(n.value);
      if (n.type === 'TemplateElement') saida.push(n.value.cooked);
      for (const chave of Object.keys(n)) {
        const v = n[chave];
        if (Array.isArray(v)) v.forEach(andar);
        else if (v && typeof v.type === 'string') andar(v);
      }
    })(no);
  };
  const nomeDe = (c) => (c.type === 'Identifier' ? c.name : c.type === 'MemberExpression' && c.property.type === 'Identifier' ? c.property.name : '');
  (function andar(no) {
    if (!no || typeof no.type !== 'string') return;
    if (no.type === 'BinaryExpression' && ['===', '!==', '==', '!='].includes(no.operator)) textos(no.left), textos(no.right);
    if (no.type === 'Property' && no.key.type === 'Literal') saida.push(String(no.key.value));
    if (no.type === 'Property' && no.key.type === 'Identifier') saida.push(`chave:${no.key.name}`);
    if (no.type === 'CallExpression') {
      const nome = nomeDe(no.callee);
      if (['send', 'change'].includes(nome)) no.arguments.forEach(textos);
      if (['$', 'closest', 'querySelector', 'querySelectorAll', 'matches', 'toggle', 'add', 'remove', 'contains', 'getAttribute', 'getElementById'].includes(nome)) no.arguments.forEach(textos);
      if (nome === 'toast' && no.arguments[1]) textos(no.arguments[1]);
    }
    if (no.type === 'AssignmentExpression' && nomeDe(no.left) === 'className') textos(no.right);
    for (const chave of Object.keys(no)) {
      const v = no[chave];
      if (Array.isArray(v)) v.forEach(andar);
      else if (v && typeof v.type === 'string') andar(v);
    }
  })(acorn.parse(js, { ecmaVersion: 2022 }));
  return saida.sort();
}

const [comando, a, b, opcao] = process.argv.slice(2);
if (comando === 'traduzir') {
  let entradas = lerDicionario(dicionario);
  if (opcao === '--sem-codigo') entradas = entradas.filter((e) => !e.codigo);
  fs.writeFileSync(b, traduzir(fs.readFileSync(a, 'utf8'), entradas));
} else if (comando === 'pagina') {
  const html = pagina(fs.readFileSync(a, 'utf8'));
  const js = html.slice(html.indexOf('<script>') + 8, html.indexOf('</script>'));
  const corpo = html.slice(html.indexOf('<body>'), html.indexOf('<script>'));
  // Marcação que não pode mudar: as etiquetas e os atributos que não são texto de tela (title e placeholder são).
  const etiquetas = (html.match(/<\/?[a-zA-Z][a-zA-Z0-9]*/g) || []).sort();
  const atributos = [...html.matchAll(/([a-zA-Z][a-zA-Z-]*)="([^"]*)"/g)].filter((m) => m[1] !== 'title' && m[1] !== 'placeholder').map((m) => `${m[1]}="${m[2]}"`).sort();
  // Texto de tela: o que está entre etiquetas no corpo, title/placeholder e as strings do script.
  const textos = [
    ...[...corpo.matchAll(/>([^<>]+)</g)].map((m) => m[1]),
    ...[...html.matchAll(/(?:title|placeholder)="([^"]*)"/g)].map((m) => m[1]),
    ...literais(js)
  ];
  console.log(JSON.stringify({ esqueleto: esqueleto(js), protegidos: protegidos(js), etiquetas, atributos, textos }));
  if (b) fs.writeFileSync(b, js); // o script avulso, para o teste rodar `node --check`
}
