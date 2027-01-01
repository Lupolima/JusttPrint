// Botão "Ver na biblioteca como pasta" na página de uma coleção.
//
// A página da coleção mostra cada arquivo como um cartão solto; a biblioteca agrupa por pasta
// ("Pastas como modelos"). O botão abre a biblioteca só com os modelos da coleção, pela busca
// colecao:<nome>, que o servidor do fork entende (a busca por coleção não existe no servidor do autor).
// Em um servidor sem ela, a busca não acharia nada.
//
// O que faz, na ordem: limpa os filtros da biblioteca (a busca se SOMA aos que estiverem
// ligados), faz a busca pela caixa de cima (como se a pessoa digitasse e desse Enter) e liga
// "Pastas como modelos" se estiver desligado (a escolha fica salva, como no botão da biblioteca).
// Fica fora do código do autor, como a tradução: o index.html só ganha uma linha <script>.
(function () {
  'use strict';

  // A janela escondida das miniaturas não tem tela.
  if (new URLSearchParams(location.search).get('pv-thumbnail-worker') === '1') return;

  const pt = () => document.documentElement.lang === 'pt-BR';
  const txt = {
    botao: () => (pt() ? 'Ver na biblioteca como pasta' : 'View in library as folders'),
    dica: () => (pt()
      ? 'Abre a biblioteca só com os modelos desta coleção, agrupados por pasta ("Pastas como modelos").'
      : 'Opens the library with only this collection\'s models, grouped by folder ("Folders as models").'),
  };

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
  const espera = (ms) => new Promise((r) => setTimeout(r, ms));
  async function ate(achar, ms) {
    for (const fim = Date.now() + ms; Date.now() < fim; await espera(100)) {
      const achado = achar();
      if (achado) return achado;
    }
    return null;
  }

  // A busca corta em espaço e parênteses: nome só com letras, números, espaço, "-" e "_" vai
  // pelo nome (com "-" no lugar dos espaços, que o servidor ignora); outro vai pelo número.
  const termo = (c) => 'colecao:' + (/^[\p{L}\p{N}\s_-]+$/u.test(c.name) ? c.name.trim().replace(/\s+/g, '-') : c.id);

  async function abrir(colecao) {
    window.clearAllLibraryFilters?.();
    // A caixa de busca é do React: o valor entra pelo "setter" nativo + evento input (é o que o
    // onChange dela escuta); o Enter vem depois do React guardar o texto.
    const caixa = document.querySelector('.jp-topbar__search input');
    if (!caixa) return;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(caixa, termo(colecao));
    caixa.dispatchEvent(new Event('input', { bubbles: true }));
    await espera(50);
    caixa.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    const pastas = await ate(() => document.getElementById('jp-folders-toggle'), 8000);
    if (pastas && pastas.getAttribute('aria-pressed') !== 'true') pastas.click();
  }

  let botao = null;
  let mostrado = null;          // "id|título" da coleção para a qual o botão foi montado
  let colecao = null;

  function montar() {
    const b = document.createElement('button');
    b.type = 'button';
    b.id = 'jp-colecao-pastas';
    b.className = 'jp-btn jp-btn--secondary jp-btn--md';
    b.setAttribute('data-no-i18n', '');                 // o texto já vem no idioma certo
    b.addEventListener('click', () => colecao && void abrir(colecao));
    return b;
  }

  // Só escreve quando muda: escrever no botão também é uma mudança na página, e o vigia
  // abaixo seria chamado de novo a cada quadro (CPU alta).
  function atualizar() {
    if (!botao) return;
    const oculto = !colecao || colecao.smart;   // a inteligente já tem "Mostrar na biblioteca"
    if (botao.hidden !== oculto) botao.hidden = oculto;
    if (botao.textContent !== txt.botao()) botao.textContent = txt.botao();
    if (botao.title !== txt.dica()) botao.title = txt.dica();
  }

  let pendente = false;
  async function conferir() {
    pendente = false;
    const rota = location.hash.match(/^#\/collections\/([^/?]+)/);
    const titulo = rota && document.getElementById('jp-collection-title');
    const cabecalho = titulo && titulo.closest('header');
    if (!cabecalho || !titulo || !titulo.textContent.trim()) {
      if (botao && !botao.hidden) botao.hidden = true;
      return;
    }
    if (!botao) botao = montar();
    // Logo antes das ferramentas (Compartilhar, Renomear...), ou no fim do cabeçalho sem elas.
    const ferramentas = cabecalho.querySelector('.jp-collections__tools');
    const lugar = ferramentas ? ferramentas.parentNode : cabecalho;
    if (botao.parentNode !== lugar || botao.nextElementSibling !== ferramentas) lugar.insertBefore(botao, ferramentas);
    const id = Number(decodeURIComponent(rota[1]));
    const chave = id + '|' + titulo.textContent.trim();  // o título muda ao renomear: busca de novo
    if (chave === mostrado) return atualizar();
    mostrado = chave;
    colecao = null;
    atualizar();
    try {
      const detalhe = await acao('get-collection', id);
      if (mostrado === chave && detalhe) colecao = { id, name: detalhe.name, smart: !!detalhe.smart };
    } catch (_) {
      colecao = null;
    }
    atualizar();
  }

  new MutationObserver(() => {
    if (pendente) return;
    pendente = true;
    requestAnimationFrame(conferir);
  }).observe(document.documentElement, { childList: true, subtree: true, characterData: true });
  addEventListener('hashchange', () => requestAnimationFrame(conferir));
})();
