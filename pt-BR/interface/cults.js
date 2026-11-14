// Põe o Cults na interface COMPILADA do JusttPrint, na montagem da imagem.
// O suporte do servidor do fork a links do Cults faz o servidor entender links do Cults, mas a página
// decide sozinha quais modelos têm o painel de detalhes do site: uma lista fixa de expressões
// (makerworld.ts MODEL_LINKS) e os nomes dos sites (SITE_LABELS), compilados no app-<hash>.js.
// Sem o Cults nessa lista, um modelo do Cults não mostra descrição, fotos nem arquivos.
//
// O que faz:
//   1. acrescenta o Cults às duas listas, por troca EXATA de texto. Se o autor mudar esse trecho
//      (texto não achado, ou achado mais de uma vez), a montagem FALHA, como num patch que não encaixa;
//   2. dá NOMES NOVOS a todos os .js com impressão digital (app-, engine-, three-… com sufixo) e
//      troca as referências entre eles. Motivo: o servidor manda o navegador guardar esses
//      arquivos por 1 ANO sem perguntar (compress.js, "immutable"), então o app-<hash>.js alterado
//      com o mesmo nome nunca chegaria a um navegador que já abriu o JusttPrint. E não dá para
//      renomear só o app: os outros pedaços o importam pelo nome, e um pedaço velho guardado
//      carregaria o app velho junto (o app duas vezes na página). O servidor acha o app novo
//      sozinho (http.js builtScript: o app-*.js mais novo) e põe o nome dele na página.
// Uso (no Dockerfile): node cults.js /app/web-build
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const pasta = process.argv[2];
const falha = (msg) => { console.error(`  interface do Cults NÃO ENCAIXA: ${msg}`); process.exit(1); };

// Os .js com impressão digital do Vite (mesma regra do compress.js FINGERPRINTED).
const comDigital = fs.readdirSync(pasta).filter((n) => /-[A-Za-z0-9_-]{8,}\.js$/.test(n));
const apps = comDigital.filter((n) => /^app-[A-Za-z0-9_-]+\.js$/.test(n));
if (apps.length !== 1) falha(`esperava 1 app-*.js em ${pasta}, achei ${apps.length}`);
const arqApp = path.join(pasta, apps[0]);
let app = fs.readFileSync(arqApp, 'utf8');

// As duas trocas. A expressão do Cults segue a do servidor (src/core/link-import.js SITES.cults):
// /en/3d-model/<categoria>/<nome>, com "3d" e "mod" na 2ª parte em qualquer idioma (/pt/modelo-3d/…).
const trocas = [
  [
    '[`thingiverse`,/^(?:https?:\\/\\/)?(?:www\\.)?thingiverse\\.com\\/thing:\\d+/i]]',
    '[`thingiverse`,/^(?:https?:\\/\\/)?(?:www\\.)?thingiverse\\.com\\/thing:\\d+/i],[`cults`,/^(?:https?:\\/\\/)?(?:www\\.)?cults3d\\.com\\/(?:[a-z]{2}(?:-[a-z]{2})?\\/)?(?=[^/]*3d)(?=[^/]*mod)[^/]+\\/[^/]+\\/[a-z0-9-]+/i]]'
  ],
  ['thingiverse:`Thingiverse`}', 'thingiverse:`Thingiverse`,cults:`Cults`}']
];
let trocadas = 0;
for (const [de, para] of trocas) {
  const vezes = app.split(de).length - 1;
  if (vezes === 1) { app = app.replace(de, () => para); trocadas++; }
  else if (!app.includes(para)) falha(`trecho achado ${vezes}x: ${de.slice(0, 60)}…`);
}
// As duas já estavam (o autor pôs o Cults igual, ou rodou duas vezes): nada a renomear.
if (!trocadas) { console.log('  já aplicado: interface do Cults'); process.exit(0); }

// Nomes novos: o sufixo vem do conteúdo do app alterado (mudou a troca, mudam os nomes).
const sufixo = crypto.createHash('sha256').update(app).digest('hex').slice(0, 8);
const novoNome = new Map(comDigital.map((n) => [n, n.replace(/\.js$/, `-${sufixo}.js`)]));
fs.writeFileSync(arqApp, app);

// Troca as referências em TODOS os .js da pasta (inclusive os sem impressão digital, como o
// share-viewer.js) e só depois renomeia.
for (const nome of fs.readdirSync(pasta).filter((n) => n.endsWith('.js'))) {
  const arq = path.join(pasta, nome);
  let texto = fs.readFileSync(arq, 'utf8');
  const antes = texto;
  for (const [velho, novo] of novoNome) texto = texto.split(velho).join(novo);
  if (texto !== antes) fs.writeFileSync(arq, texto);
}
for (const [velho, novo] of novoNome) fs.renameSync(path.join(pasta, velho), path.join(pasta, novo));

// Conferência: nenhum nome velho sobrou em lugar nenhum da pasta.
for (const nome of fs.readdirSync(pasta).filter((n) => n.endsWith('.js'))) {
  const texto = fs.readFileSync(path.join(pasta, nome), 'utf8');
  for (const velho of novoNome.keys()) if (texto.includes(velho)) falha(`${nome} ainda cita ${velho}`);
}
console.log(`aplicado: interface do Cults (${novoNome.size} arquivos .js com o sufixo -${sufixo})`);
