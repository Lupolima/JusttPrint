// Botão "Exemplos de pesquisa", ao lado da caixa de busca.
//
// Abre uma lista das buscas que a caixa entende. Clicar numa delas só ESCREVE na caixa (não
// pesquisa) e seleciona a parte que costuma mudar ("7" em adicionado:7d), para a pessoa
// ajustar e dar Enter. Se a caixa já tiver texto, o exemplo entra no fim, para combinar.
// As palavras marcadas como nossas (colecao:, adicionado:, online:, tag:nenhuma) só funcionam
// no servidor do fork (o do autor não as conhece).
// Fica fora do código do autor, como a tradução: o index.html só ganha uma linha <script>.
(function () {
  'use strict';

  // A janela escondida das miniaturas não tem tela.
  if (new URLSearchParams(location.search).get('pv-thumbnail-worker') === '1') return;

  const pt = () => document.documentElement.lang === 'pt-BR';

  // [busca, o que selecionar nela (ou ''), descrição em português, em inglês]
  const GRUPOS = [
    ['Quando entrou', 'When added', [
      ['adicionado:7d', '7', 'Nos últimos 7 dias (h = horas, d = dias, sem = semanas)', 'In the last 7 days (h hours, d days, sem weeks)'],
      ['adicionado:hoje', '', 'Hoje', 'Today'],
      ['is:new', '', 'Marcados como novos', 'Marked as new'],
    ]],
    ['Coleções', 'Collections', [
      ['colecao:nenhuma', '', 'Em nenhuma coleção', 'In no collection'],
      ['-colecao:nenhuma', '', 'Em alguma coleção', 'In some collection'],
    ]],
    ['Arquivo', 'File', [
      ['online:sim', '', 'Só o link, sem arquivo baixado', 'Only the link, no file downloaded'],
      ['online:nao', '', 'Com arquivo baixado', 'With a downloaded file'],
      ['type:stl', 'stl', 'Tipo de arquivo (stl, 3mf, obj…)', 'File type (stl, 3mf, obj…)'],
      ['name:scratcher', 'scratcher', 'No nome do arquivo', 'In the file name'],
      ['folder:Back', 'Back', 'Na pasta (parte do caminho)', 'In the folder (part of the path)'],
    ]],
    ['Tags e detalhes', 'Tags and details', [
      ['tag:robot', 'robot', 'Com a tag', 'With the tag'],
      ['-tag:broken', 'broken', 'Sem a tag', 'Without the tag'],
      ['tag:nenhuma', '', 'Sem nenhuma tag', 'With no tag'],
      ['creator:Gannon', 'Gannon', 'Do designer', 'By the designer'],
      ['category:Toys', 'Toys', 'Da categoria (nome em inglês)', 'In the category (English name)'],
    ]],
    ['Impressão e nota', 'Printing and rating', [
      ['is:unprinted', '', 'Ainda não impressos', 'Not printed yet'],
      ['is:printed', '', 'Já impressos', 'Printed'],
      ['is:favorite', '', 'Favoritos', 'Favorites'],
      ['rating:4+', '4', 'Nota 4 ou mais', 'Rated 4 or more'],
    ]],
    ['Combinando', 'Combining', [
      ['colecao:nenhuma adicionado:7d', '7', 'Da semana e sem coleção (espaço = E)', 'This week and in no collection (space = AND)'],
      ['(category:Toys OR category:Art)', '', 'Um OU outro', 'One OR the other'],
    ]],
  ];

  // Mesma chamada que o app faz (src/web/api.ts): POST /api/actions/<nome> { args }.
  async function acao(nome, ...args) {
    const r = await fetch('/api/actions/' + encodeURIComponent(nome), {
      method: 'POST', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ args }),
    });
    const texto = (await r.text()).trim();              // respostas longas começam com espaços
    const dados = texto ? JSON.parse(texto) : {};
    if (!r.ok || dados.error !== undefined) throw new Error(dados.error || 'HTTP ' + r.status);
    return dados.result;
  }
  // Igual ao botão da coleção (colecao-pastas.js): nome com parênteses ou aspas vai pelo número.
  const termo = (c) => 'colecao:' + (/^[\p{L}\p{N}\s_-]+$/u.test(c.name) ? c.name.trim().replace(/\s+/g, '-') : c.id);

  // Escreve na caixa sem pesquisar. Ela é do React: o valor entra pelo "setter" nativo + evento
  // input (é o que o onChange dela escuta), e a seleção vem depois do React redesenhar.
  function escrever(busca, selecionar) {
    const caixa = document.querySelector('.jp-topbar__search input');
    if (!caixa) return;
    const antes = caixa.value.trim();
    const valor = antes ? antes + ' ' + busca : busca;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(caixa, valor);
    caixa.dispatchEvent(new Event('input', { bubbles: true }));
    caixa.focus();
    requestAnimationFrame(() => {
      const inicio = selecionar ? valor.lastIndexOf(selecionar) : -1;
      if (inicio >= 0) caixa.setSelectionRange(inicio, inicio + selecionar.length);
      else caixa.setSelectionRange(valor.length, valor.length);
    });
  }

  // Ícone (Lucide list-filter), do mesmo tamanho do ✨ e da câmera.
  function icone() {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    for (const [k, v] of Object.entries({ width: 18, height: 18, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
      'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' })) svg.setAttribute(k, v);
    for (const d of ['M3 6h18', 'M7 12h10', 'M10 18h4']) {
      const p = document.createElementNS(ns, 'path');
      p.setAttribute('d', d);
      svg.appendChild(p);
    }
    return svg;
  }

  function item(busca, selecionar, descricao, fechar) {
    const b = document.createElement('button');
    b.type = 'button';
    b.setAttribute('role', 'menuitem');
    b.className = 'jp-menu__item jp-exemplos__item';
    const codigo = document.createElement('code');
    codigo.textContent = busca;
    const texto = document.createElement('span');
    texto.textContent = descricao;
    b.append(codigo, texto);
    b.addEventListener('click', () => { fechar(); escrever(busca, selecionar); });
    return b;
  }

  function montar() {
    const ancora = document.createElement('span');
    ancora.className = 'jp-menu-anchor jp-exemplos';
    ancora.setAttribute('data-no-i18n', '');            // os textos já vêm no idioma certo
    const botao = document.createElement('button');
    botao.type = 'button';
    botao.id = 'jp-exemplos-busca';
    botao.className = 'jp-icon-btn jp-icon-btn--md';
    botao.setAttribute('aria-haspopup', 'menu');
    botao.setAttribute('aria-expanded', 'false');
    botao.appendChild(icone());

    let menu = null;
    function fechar() {
      if (!menu) return;
      menu.remove();
      menu = null;
      botao.setAttribute('aria-expanded', 'false');
      document.removeEventListener('pointerdown', fora, true);
      document.removeEventListener('keydown', esc, true);
    }
    // Esc fecha a lista onde quer que esteja o foco (no botão, depois do clique).
    function esc(event) {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      fechar();
      botao.focus();
    }
    function fora(event) {
      if (!ancora.contains(event.target)) fechar();
    }
    botao.addEventListener('click', async () => {
      if (menu) return fechar();
      menu = document.createElement('div');
      menu.setAttribute('role', 'menu');
      menu.className = 'jp-menu jp-menu--start jp-exemplos__menu';
      const titulo = (t) => { const h = document.createElement('div'); h.className = 'jp-exemplos__grupo'; h.textContent = t; menu.appendChild(h); };
      const aviso = document.createElement('div');
      aviso.className = 'jp-exemplos__aviso';
      aviso.textContent = pt() ? 'Clique para escrever na busca; ajuste e dê Enter.' : 'Click to write it in the search box; adjust and press Enter.';
      menu.appendChild(aviso);
      for (const [gpt, gen, itens] of GRUPOS) {
        titulo(pt() ? gpt : gen);
        for (const [busca, sel, dpt, den] of itens) menu.appendChild(item(busca, sel, pt() ? dpt : den, fechar));
        // As coleções de verdade, logo depois dos exemplos de coleção.
        if (gen === 'Collections') {
          const lugar = document.createElement('div');
          menu.appendChild(lugar);
          acao('get-collections').then((lista) => {
            for (const c of (Array.isArray(lista) ? lista : []).filter((c) => !c.smart)) {
              lugar.appendChild(item(termo(c), '', (pt() ? 'Da coleção ' : 'In the collection ') + c.name, fechar));
            }
          }, () => {});
        }
      }
      ancora.appendChild(menu);
      botao.setAttribute('aria-expanded', 'true');
      document.addEventListener('pointerdown', fora, true);
      document.addEventListener('keydown', esc, true);
    });
    ancora.appendChild(botao);
    return ancora;
  }

  // A barra de cima é do React e pode ser redesenhada: a cada mudança na página confere (no
  // máximo uma vez por quadro) se o botão ainda está logo depois da caixa de busca.
  let ancora = null;
  let pendente = false;
  function conferir() {
    pendente = false;
    const caixa = document.querySelector('.jp-topbar .jp-topbar__search');
    if (!caixa) return;
    if (!ancora) ancora = montar();
    if (caixa.nextElementSibling !== ancora) caixa.after(ancora);
    const nome = pt() ? 'Exemplos de pesquisa' : 'Search examples';
    const b = ancora.querySelector('#jp-exemplos-busca');
    // Só escreve quando muda (escrever também é uma mudança na página e chamaria isto de novo).
    if (b.title !== nome) b.title = nome;
    if (b.getAttribute('aria-label') !== nome) b.setAttribute('aria-label', nome);
  }
  new MutationObserver(() => {
    if (pendente) return;
    pendente = true;
    requestAnimationFrame(conferir);
  }).observe(document.documentElement, { childList: true, subtree: true });
})();
