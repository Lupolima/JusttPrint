// Cults no painel de detalhes: "Adicionar arquivos baixados…" no lugar do download.
//
// O suporte do servidor do fork a links do Cults e a troca na interface compilada
// (pt-BR/interface/cults.js) fazem o JusttPrint entender links do Cults: o modelo entra com
// nome, autor, licença e capa, e o painel mostra descrição, tags e a lista de arquivos. Mas o Cults
// não dá link de download (nem dos modelos gratuitos), então o "Baixar para a biblioteca…" do autor
// falharia. Este script o troca, só nos modelos do Cults, por "Adicionar arquivos baixados…", que
// abre a janela do MakerWorld do próprio autor (window.openMakerWorldDownload) com os detalhes do
// Cults: ela já põe os arquivos na pasta do modelo, junto com as fotos e os vídeos, e junta o modelo
// online a eles (o servidor do fork aceita o Cults ali). Nessa janela, a classe `jp-cults`
// esconde o "Baixar 3MF" e as frases que falam do MakerWorld (i18n.css), e este script acrescenta
// as do Cults. As frases do autor ficam intactas por baixo: o React não reescreve texto que não
// mudou, então trocar o texto deixaria "Cults" na próxima vez que a janela abrisse para o MakerWorld.
// Em um servidor sem esse suporte nenhum painel é do Cults, e este script não faz nada.
(function () {
  'use strict';

  // A janela escondida das miniaturas não tem tela.
  if (new URLSearchParams(location.search).get('pv-thumbnail-worker') === '1') return;

  const pt = () => document.documentElement.lang === 'pt-BR';
  const txt = {
    botao: () => (pt() ? 'Adicionar arquivos baixados…' : 'Add Downloaded Files…'),
    notaPainel: () => (pt()
      ? 'O Cults não deixa o JusttPrint baixar os arquivos, nem os gratuitos. Baixe no Cults e adicione aqui: vão para a pasta do modelo, com as fotos e os vídeos do Cults.'
      : 'Cults does not let JusttPrint download the files, not even free ones. Download them on Cults and add them here: they go into the model\'s folder, with its Cults pictures and videos.'),
    titulo: () => (pt() ? 'Adicionar arquivos do Cults' : 'Add Files from Cults'),
    notaJanela: () => (pt()
      ? 'Baixe os arquivos no Cults e adicione-os aqui. Eles vão para uma pasta com o nome do modelo, junto com as fotos e os vídeos do Cults, e o modelo online passa a ser esses arquivos, com as tags, as notas e o link do Cults.'
      : 'Download the files on Cults and add them here. They go into a folder named after the model, with its Cults pictures and videos, and the online model becomes these files, with its tags, notes and Cults link.'),
    abrir: () => (pt() ? 'Abrir no Cults' : 'Open on Cults'),
    erro: (e) => (pt() ? `Não foi possível abrir a janela: ${e}` : `Could not open the dialog: ${e}`),
  };
  // Página de modelo do Cults (a mesma regra do servidor, src/core/link-import.js SITES.cults).
  const CULTS = /^https:\/\/(?:www\.)?cults3d\.com\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?(?=[^/]*3d)(?=[^/]*mod)[^/]+\/[^/]+\/[a-z0-9-]+\/?$/i;

  // Mesma chamada que o app faz (src/web/api.ts): POST /api/actions/<nome> { args }.
  async function acao(nome, ...args) {
    const r = await fetch('/api/actions/' + encodeURIComponent(nome), {
      method: 'POST', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ args }),
    });
    const texto = (await r.text()).trim();
    const dados = texto ? JSON.parse(texto) : {};
    if (!r.ok || dados.error !== undefined) throw new Error(dados.error || 'HTTP ' + r.status);
    return dados.result;
  }

  // O modelo do Cults que o painel mostra, ou null. O 1º link do painel é o "Abrir" do modelo
  // (details.url); um link do Cults na descrição de um modelo de outro site não conta.
  const linkCults = (secao) => {
    const a = secao.querySelector('a[href]');
    return a && CULTS.test(a.href) ? a.href : null;
  };

  // --- Painel de detalhes: o botão do autor escondido, o nosso no lugar ---
  function painel() {
    // O React reaproveita o painel ao trocar de modelo: o que era do Cults pode não ser mais.
    for (const secao of document.querySelectorAll('section.jp-cults-painel')) {
      if (secao.querySelector('#jp-site-download') && linkCults(secao)) continue;
      secao.classList.remove('jp-cults-painel');
      for (const el of secao.querySelectorAll('[data-jp-cults]')) el.remove();
    }
    for (const baixar of document.querySelectorAll('#jp-site-download')) {
      const secao = baixar.closest('section');
      if (!secao || !linkCults(secao)) continue;
      secao.classList.add('jp-cults-painel');
      if (secao.querySelector('[data-jp-cults="botao"]')) continue;
      const nota = baixar.nextElementSibling;
      const botao = document.createElement('button');
      botao.type = 'button';
      botao.className = baixar.className;
      botao.dataset.jpCults = 'botao';
      botao.setAttribute('data-no-i18n', '');
      botao.textContent = txt.botao();
      const explica = document.createElement('p');
      explica.className = 'jp-meta jp-mw__note';
      explica.dataset.jpCults = 'nota';
      explica.setAttribute('data-no-i18n', '');
      explica.textContent = txt.notaPainel();
      (nota && nota.tagName === 'P' ? nota : baixar).after(botao, explica);
      botao.addEventListener('click', async () => {
        botao.disabled = true;
        try {
          // Lido na hora: o mesmo painel (e este botão) pode estar mostrando outro modelo agora.
          const url = linkCults(secao);
          if (!url) throw new Error('sem link do Cults');
          const r = await acao('get-site-details', url);
          if (!r || !r.details) throw new Error((r && r.error) || 'sem detalhes');
          window.openMakerWorldDownload(r.details, { downloads: r.downloads || [] });
        } catch (e) {
          alert(txt.erro(e.message || e));
        } finally {
          botao.disabled = false;
        }
      });
    }
  }

  // --- A janela do MakerWorld aberta para o Cults ---
  // De quem ela é vem dela mesma, não de um sinal guardado: o link "Baixar no MakerWorld" do autor
  // aponta para a página do modelo (details.url), a do Cults quando aberta pelo nosso botão.
  function janela() {
    const dialogo = document.querySelector('dialog.jp-mw-download');
    if (!dialogo) return;
    const doAutor = [...dialogo.querySelectorAll('#jp-mw-download-manual a[href]')].find((a) => !a.closest('[data-jp-cults]'));
    const url = dialogo.open && doAutor && CULTS.test(doAutor.href) ? doAutor.href : null;
    dialogo.classList.toggle('jp-cults', !!url);
    // Outro modelo (ou o MakerWorld): o que é nosso sai, e volta refeito se for do Cults.
    for (const el of dialogo.querySelectorAll('[data-jp-cults="nota"]')) if (!url || el.querySelector('a').href !== url) el.remove();
    if (!url) {
      for (const el of dialogo.querySelectorAll('[data-jp-cults]')) el.remove();
      return;
    }
    const cabecalho = dialogo.querySelector('header');
    if (cabecalho && !cabecalho.querySelector('[data-jp-cults]')) {
      const h = document.createElement('h2');
      h.className = 'jp-panel-title';
      h.dataset.jpCults = 'titulo';
      h.setAttribute('data-no-i18n', '');
      h.textContent = txt.titulo();
      cabecalho.prepend(h);
    }
    const manual = dialogo.querySelector('#jp-mw-download-manual');
    if (manual && !manual.querySelector('[data-jp-cults]')) {
      const p = document.createElement('p');
      p.className = 'jp-meta';
      p.dataset.jpCults = 'nota';
      p.setAttribute('data-no-i18n', '');
      p.append(txt.notaJanela() + ' ');
      const a = document.createElement('a');
      a.href = url;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.textContent = txt.abrir();
      p.append(a);
      manual.prepend(p);
    }
  }

  // Trocou o idioma: os nossos elementos são refeitos no idioma novo.
  let idioma = document.documentElement.lang;
  let marcado = false;
  new MutationObserver(() => {
    if (marcado) return;
    marcado = true;
    setTimeout(() => {
      marcado = false;
      if (document.documentElement.lang !== idioma) {
        idioma = document.documentElement.lang;
        for (const el of document.querySelectorAll('[data-jp-cults]')) el.remove();
      }
      painel();
      janela();
    }, 50);
  }).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['open', 'lang'] });
})();
