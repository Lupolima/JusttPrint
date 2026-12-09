#!/usr/bin/env node
'use strict';

// Teste da camada pt-BR/i18n/cults.js no painel de detalhes de um modelo do Creality Cloud: o botão
// "Baixar para a biblioteca…" do autor continua visível, e o "Adicionar arquivos baixados…" nosso
// vem junto, com a nota; no Cults o botão do autor continua escondido; trocar de modelo desfaz.
//
//   CHROME_PATH=/caminho/do/chrome node pt-BR/testes/creality-botao.js
//
// Não precisa do servidor: abre uma página mínima com o painel como o React o desenha, num endereço
// falso (o Playwright responde os pedidos).

const fs = require('fs');
const path = require('path');

const I18N = path.join(__dirname, '..', 'i18n');
const RAIZ = path.join(__dirname, '..', '..');
const CHROME = process.env.CHROME_PATH || '';
const BASE = 'http://teste.invalid';
const CREALITY = 'https://www.crealitycloud.com/model-detail/exemplo-de-modelo';
const CULTS = 'https://cults3d.com/en/3d-model/home/exemplo-de-modelo';
const MAKERWORLD = 'https://makerworld.com/en/models/123-exemplo';

let falhas = 0;
function confere(nome, ok, detalhe = '') {
  if (!ok) falhas++;
  console.log(`${ok ? 'ok   ' : 'FALHA'} ${nome}${!ok && detalhe ? `: ${detalhe}` : ''}`);
}

// O painel: o 1º link é o "Abrir" do modelo; o botão e a nota do autor vêm depois.
const PAGINA = `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8">
<link rel="stylesheet" href="i18n/i18n.css">
<script>window.aberta = null; window.openMakerWorldDownload = (d, o) => { window.aberta = d.url; };</script>
</head><body>
<section id="painel"><a id="abrir" href="${CREALITY}">Open</a>
<button id="jp-site-download" class="jp-btn">Download to Library…</button>
<p class="jp-meta jp-mw__note">Saves the files you tick into the model's folder in the library; model files are ticked to start.</p>
</section>
<script src="i18n/cults.js"></script>
</body></html>`;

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
      if (url.pathname === '/api/actions/get-site-details') return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ result: { details: { url: CREALITY }, downloads: [] } }) });
      const arquivo = path.join(I18N, path.basename(url.pathname));
      if (url.pathname.startsWith('/i18n/') && fs.existsSync(arquivo)) {
        const tipo = arquivo.endsWith('.css') ? 'text/css' : 'text/javascript';
        return route.fulfill({ contentType: `${tipo}; charset=utf-8`, body: fs.readFileSync(arquivo) });
      }
      return route.fulfill({ status: 404, body: '' });
    });
    await page.goto(`${BASE}/`);
    const visivel = (sel) => page.$eval(sel, (el) => getComputedStyle(el).display !== 'none').catch(() => false);
    const nossos = () => page.$$eval('[data-jp-cults]', (els) => els.map((e) => `${e.dataset.jpCults}:${e.textContent}`));
    const trocaLink = async (href) => { await page.evaluate((h) => { document.getElementById('abrir').href = h; document.body.append(document.createElement('i')); /* o React mexe no DOM ao trocar de modelo */ }, href); await page.waitForTimeout(250); };

    // Creality Cloud: o do autor fica, o nosso vem junto, com a nota.
    await page.waitForSelector('[data-jp-cults="botao"]');
    confere('Creality: o "Baixar para a biblioteca…" do autor continua visível', await visivel('#jp-site-download'));
    confere('Creality: a nota do autor continua visível', await visivel('#jp-site-download + p.jp-mw__note'));
    const lista = await nossos();
    confere('Creality: o botão "Adicionar arquivos baixados…" vem junto', lista.includes('botao:Adicionar arquivos baixados…'), JSON.stringify(lista));
    confere('Creality: a nota nossa fala do Creality Cloud (sem login, pago, limite)', lista.some((t) => t.startsWith('nota:Se o JusttPrint não conseguir baixar (sem login no Creality Cloud, modelo pago ou limite do site)')), JSON.stringify(lista));
    confere('Creality: o botão nosso está visível', await visivel('[data-jp-cults="botao"]'));
    // O clique abre a janela do MakerWorld com os detalhes do modelo.
    await page.click('[data-jp-cults="botao"]');
    await page.waitForFunction(() => window.aberta);
    confere('Creality: o clique abre a janela com o modelo', (await page.evaluate(() => window.aberta)) === CREALITY);

    // Trocou de modelo, o React reaproveitou o painel: Cults esconde o do autor e a nota fica do Cults.
    await trocaLink(CULTS);
    confere('Cults: o botão do autor fica escondido', !(await visivel('#jp-site-download')));
    confere('Cults: a nota é a do Cults', (await nossos()).some((t) => t.startsWith('nota:O Cults não deixa')), JSON.stringify(await nossos()));
    // De volta ao Creality: o do autor volta.
    await trocaLink(CREALITY);
    confere('Creality de novo: o botão do autor volta a aparecer', await visivel('#jp-site-download'));
    confere('Creality de novo: a nota é a do Creality Cloud', (await nossos()).some((t) => t.includes('Creality Cloud')), JSON.stringify(await nossos()));
    // Outro site (MakerWorld): nada nosso.
    await trocaLink(MAKERWORLD);
    confere('MakerWorld: nada nosso no painel', (await nossos()).length === 0 && (await visivel('#jp-site-download')), JSON.stringify(await nossos()));

    // Inglês.
    await trocaLink(CREALITY);
    await page.evaluate(() => document.documentElement.setAttribute('lang', 'en'));
    await page.waitForTimeout(300);
    const en = await nossos();
    confere('Inglês: botão e nota em inglês', en.includes('botao:Add Downloaded Files…') && en.some((t) => t.startsWith('nota:If JusttPrint cannot download')), JSON.stringify(en));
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
