#!/usr/bin/env node
'use strict';

// Teste da camada de tradução: as opções das listas com valores da biblioteca (tags, títulos,
// autores) são dados do usuário e não passam pelo tradutor; a primeira escolha da lista
// ("All Tags", "Add a tag…") e as outras listas continuam traduzidas.
//
//   CHROME_PATH=/caminho/do/chrome node pt-BR/testes/listas-do-usuario.js
//
// Não precisa do servidor: abre uma página com os scripts de pt-BR/i18n/ num endereço falso
// (o Playwright responde os pedidos) e mexe no DOM como o React faria.

const fs = require('fs');
const path = require('path');

const I18N = path.join(__dirname, '..', 'i18n');
const RAIZ = path.join(__dirname, '..', '..');
const CHROME = process.env.CHROME_PATH || '';
const BASE = 'http://teste.invalid';
const MUITAS = 5000;

let falhas = 0;
function confere(nome, ok, detalhe = '') {
  if (!ok) falhas++;
  console.log(`${ok ? 'ok   ' : 'FALHA'} ${nome}${!ok && detalhe ? `: ${detalhe}` : ''}`);
}

// A página: listas como as do app, já na página quando a tradução começa.
const PAGINA = `<!doctype html><html><head><meta charset="utf-8">
<script src="i18n/translator.js"></script>
<script>
  // Conta as chamadas ao tradutor (o i18n.js cria o tradutor por aqui).
  window.chamadas = 0;
  const criar = window.JusttPrintTranslator.createTranslator;
  window.JusttPrintTranslator.createTranslator = (dict) => {
    const t = criar(dict);
    const traduzir = t.translate.bind(t);
    t.translate = (texto) => { window.chamadas++; return traduzir(texto); };
    return t;
  };
</script>
<script src="i18n/pt-BR.js"></script>
<script src="i18n/i18n.js"></script>
</head><body>
<select id="tag-filter"><option value="">All Tags</option><option value="Settings">Settings (3)</option><option value="Delete">Delete</option></select>
<select id="designer-select"><option value="">All Designers</option><option value="__none__">None</option><option value="Favorites">Favorites</option></select>
<select id="model-title"><option value="">None</option><option value="Printed">Printed</option></select>
<select id="printed-select"><option value="printed">Printed</option></select>
<select id="multi-tag-select"><option value="">Add a tag…</option></select>
</body></html>`;

const textos = (page, id) => page.$$eval(`select#${id} option`, (os) => os.map((o) => o.textContent));

async function main() {
  if (!CHROME) throw new Error('Chrome não encontrado: defina CHROME_PATH');
  const { chromium } = require(path.join(RAIZ, 'node_modules', '@playwright/test'));
  const browser = await chromium.launch({ executablePath: CHROME });
  try {
    const page = await browser.newPage();
    const erros = [];
    page.on('pageerror', (e) => erros.push(e.message));
    await page.route(`${BASE}/**`, (route) => {
      const url = new URL(route.request().url());
      if (url.pathname === '/') return route.fulfill({ contentType: 'text/html; charset=utf-8', body: PAGINA });
      const arquivo = path.join(I18N, path.basename(url.pathname));
      if (url.pathname.startsWith('/i18n/') && fs.existsSync(arquivo)) return route.fulfill({ contentType: 'text/javascript; charset=utf-8', body: fs.readFileSync(arquivo) });
      return route.fulfill({ status: 404, body: '' });
    });
    await page.goto(`${BASE}/?lang=pt-BR`);
    await page.waitForFunction(() => document.documentElement.lang === 'pt-BR');
    await page.waitForTimeout(300);

    // Já na página quando a tradução começa.
    confere('a primeira escolha da lista de tags é traduzida', (await textos(page, 'tag-filter'))[0] === 'Todas as tags', JSON.stringify(await textos(page, 'tag-filter')));
    confere(
      'as tags da lista de filtro ficam como estão',
      JSON.stringify((await textos(page, 'tag-filter')).slice(1)) === JSON.stringify(['Settings (3)', 'Delete']),
      JSON.stringify(await textos(page, 'tag-filter'))
    );
    confere('"None" da lista de autores (valor __none__) é traduzido', (await textos(page, 'designer-select'))[1] === 'Nenhum', JSON.stringify(await textos(page, 'designer-select')));
    confere('um autor com nome de palavra do dicionário fica como está', (await textos(page, 'designer-select'))[2] === 'Favorites', JSON.stringify(await textos(page, 'designer-select')));
    confere(
      'um título com nome de palavra do dicionário fica como está; a primeira escolha é traduzida',
      JSON.stringify(await textos(page, 'model-title')) === JSON.stringify(['Nenhum', 'Printed']),
      JSON.stringify(await textos(page, 'model-title'))
    );
    confere('as outras listas continuam traduzidas', (await textos(page, 'printed-select'))[0] === 'Impresso', JSON.stringify(await textos(page, 'printed-select')));

    // Acrescentadas depois (o React desenhando a lista ao abrir): nenhuma passa pelo tradutor.
    const antes = await page.evaluate(() => window.chamadas);
    await page.evaluate((n) => {
      const lista = document.getElementById('multi-tag-select');
      const frag = document.createDocumentFragment();
      for (let i = 0; i < n; i++) {
        const o = document.createElement('option');
        o.value = o.textContent = i === 0 ? 'Delete' : `tag ${i} of the library`;
        frag.appendChild(o);
      }
      lista.appendChild(frag);
    }, MUITAS);
    await page.waitForTimeout(300);
    const depois = await page.evaluate(() => window.chamadas);
    console.log(`  ${MUITAS} opções acrescentadas: ${depois - antes} chamadas ao tradutor`);
    confere('as opções acrescentadas não passam pelo tradutor', depois - antes === 0, `${depois - antes} chamadas`);
    confere('uma tag acrescentada com nome de palavra do dicionário fica como está', (await textos(page, 'multi-tag-select'))[1] === 'Delete');
    confere('a primeira escolha da lista de acrescentar tag é traduzida', (await textos(page, 'multi-tag-select'))[0] === 'Adicionar uma tag…');

    // O React troca o texto de uma opção (characterData): continua sem tradução.
    await page.evaluate(() => {
      document.querySelector('#tag-filter option[value="Delete"]').firstChild.nodeValue = 'Settings';
    });
    await page.waitForTimeout(300);
    confere('um texto trocado numa opção de tag fica como está', (await textos(page, 'tag-filter'))[2] === 'Settings', JSON.stringify(await textos(page, 'tag-filter')));
    confere('a página não teve erros', erros.length === 0, erros.join(' | '));
  } finally {
    await browser.close();
  }
}

main()
  .then(() => {
    console.log(falhas ? `\n${falhas} falharam` : '\nTudo certo');
    process.exit(falhas ? 1 : 0);
  })
  .catch((e) => {
    console.error(`\nFALHA ${e.message}`);
    process.exit(1);
  });
