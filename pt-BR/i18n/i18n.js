// Tradução da interface (tela) do JusttPrint.
//
// Fica por cima do código original: não altera nenhum texto no código-fonte.
// Quando o idioma escolhido não é inglês, percorre a página e troca os textos
// conhecidos pela tradução do dicionário, e continua observando a página para
// traduzir o que aparecer depois (janelas, listas, mensagens). Se o React
// reescrever um texto em inglês, o observador traduz de novo.
//
// Também põe o botão "Idioma" na barra de cima (antes do sino), feito com as
// classes de botão e de menu do próprio app, para ter a mesma aparência.
// O idioma fica guardado por navegador (localStorage + cookie).
//
// Base herdada do Printventory, adaptada.
(function () {
  'use strict';

  // A janela escondida que gera as miniaturas no servidor não precisa de tradução.
  // Ela também não tem tela, mas desenha a barra de tarefas: se conecta no meio do
  // escaneamento do arranque, recebe o "começou", perde o "terminou" e a barra anima para
  // sempre. Sem placa de vídeo (SwiftShader) isso come ~3 núcleos de CPU. A classe abaixo faz o i18n.css esconder a barra só nessa janela.
  if (new URLSearchParams(location.search).get('pv-thumbnail-worker') === '1') {
    document.documentElement.classList.add('jp-thumbnail-worker');
    return;
  }

  const STORAGE_KEY = 'justtprint-language';
  const COOKIE_NAME = 'justtprint-language';
  const LANGUAGES = [
    { code: 'en', label: 'English' },
    { code: 'pt-BR', label: 'Português' },
  ];
  const DICTIONARIES = { 'pt-BR': window.JUSTTPRINT_I18N_PT_BR };

  // Atributos com texto visível (dicas, campos vazios, leitores de tela).
  const ATTRIBUTES = ['title', 'placeholder', 'aria-label', 'alt', 'data-tooltip'];
  // Conteúdo do usuário ou código: nunca traduzir.
  const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'TEXTAREA', 'CODE', 'PRE', 'NOSCRIPT', 'KBD']);
  // Textos que o código original compara depois de escrever na tela.
  const KEEP_ORIGINAL = new Set(['Copied']);

  function readCookie() {
    try {
      const m = document.cookie.match(new RegExp('(?:^|;\\s*)' + COOKIE_NAME + '=([^;]*)'));
      return m ? decodeURIComponent(m[1]) : null;
    } catch (_) {
      return null;
    }
  }

  function readStored() {
    try {
      return localStorage.getItem(STORAGE_KEY);
    } catch (_) {
      return null;
    }
  }

  function isSupported(code) {
    return LANGUAGES.some((l) => l.code === code);
  }

  function storeLanguage(code) {
    try { localStorage.setItem(STORAGE_KEY, code); } catch (_) { /* sem armazenamento */ }
    try {
      document.cookie = COOKIE_NAME + '=' + encodeURIComponent(code) + '; path=/; max-age=315360000; SameSite=Lax';
    } catch (_) { /* sem cookies */ }
  }

  // ?lang=en ou ?lang=pt-BR na URL também escolhe (e guarda) o idioma.
  const fromUrl = new URLSearchParams(location.search).get('lang');
  if (isSupported(fromUrl)) storeLanguage(fromUrl);
  let language = [fromUrl, readStored(), readCookie()].find(isSupported) || 'en';
  let translator = null;
  const applied = new WeakMap(); // nó → último texto que nós escrevemos

  // Listas com os valores da biblioteca (tags, títulos, autores): as opções são dados do usuário
  // e nunca passam pelo tradutor (uma tag "Delete" virava "Excluir"; e numa biblioteca grande
  // são dezenas de milhares de opções, cada uma procurada no dicionário). A primeira escolha
  // ("All Tags", "No change", "None") tem valor vazio ou __none__ e continua traduzida.
  const USER_VALUE_LISTS = new Set([
    'tag-filter', 'designer-select', 'title-select',                       // filtros
    'tag-select', 'model-designer', 'model-title',                         // painel do modelo
    'multi-tag-select', 'multi-tag-remove-select', 'multi-designer', 'multi-title', // edição múltipla
  ]);

  function userValue(el) {
    return el.tagName === 'OPTION' && el.value !== '' && el.value !== '__none__' &&
      !!el.parentElement && USER_VALUE_LISTS.has(el.parentElement.id);
  }

  function skipElement(el) {
    return SKIP_TAGS.has(el.tagName) || el.isContentEditable || el.hasAttribute('data-no-i18n') || userValue(el);
  }

  function insideSkipped(node) {
    for (let el = node.nodeType === 1 ? node : node.parentElement; el; el = el.parentElement) {
      if (skipElement(el)) return true;
    }
    return false;
  }

  // O React quebra uma frase em vários nós de texto quando há uma parte variável
  // ({count} new {word} added → "31", " new ", "models", " added"). Por isso o texto
  // é traduzido por SEQUÊNCIA de nós de texto vizinhos, como uma frase só; cada nó
  // só é traduzido sozinho quando a frase inteira não está no dicionário.
  // `original` guarda o inglês dos nós que reescrevemos, para refazer a conta quando
  // o React mudar um pedaço (a contagem, por exemplo).
  const original = new WeakMap(); // nó → texto em inglês que estava lá antes de nós

  function englishOf(node) {
    return applied.get(node) === node.nodeValue ? original.get(node) : node.nodeValue;
  }

  function write(node, english, value) {
    if (node.nodeValue === value) return;
    original.set(node, english);
    applied.set(node, value);
    node.nodeValue = value;
  }

  function translateRun(nodes) {
    const english = nodes.map(englishOf);
    if (nodes.length > 1) {
      const whole = english.join('');
      if (!KEEP_ORIGINAL.has(whole.trim())) {
        const out = translator.translate(whole);
        if (out !== null) {
          nodes.forEach((n, i) => write(n, english[i], i === 0 ? out : ''));
          return;
        }
      }
    }
    nodes.forEach((n, i) => {
      const en = english[i];
      if (!en || KEEP_ORIGINAL.has(en.trim())) return;
      const out = translator.translate(en);
      // sem tradução: devolve o inglês a um nó que nós tínhamos esvaziado/trocado
      write(n, en, out !== null ? out : en);
    });
  }

  // Traduz os filhos de texto de um elemento, agrupando os vizinhos.
  function translateChildren(el) {
    if (!el || insideSkipped(el)) return;
    let run = [];
    const flush = () => { if (run.length) translateRun(run); run = []; };
    for (const child of el.childNodes) {
      if (child.nodeType === 3) run.push(child);
      else flush();
    }
    flush();
  }

  function translateAttributes(el) {
    for (const name of ATTRIBUTES) {
      const value = el.getAttribute(name);
      if (!value) continue;
      const out = translator.translate(value);
      if (out !== null && out !== value) el.setAttribute(name, out);
    }
    if (el.tagName === 'INPUT' && /^(button|submit|reset)$/i.test(el.type) && el.value) {
      const out = translator.translate(el.value);
      if (out !== null && out !== el.value) el.value = out;
    }
  }

  function translateTree(root) {
    if (root.nodeType === 3) {
      translateChildren(root.parentElement);
      return;
    }
    if (root.nodeType !== 1 && root.nodeType !== 9 && root.nodeType !== 11) return;
    if (root.nodeType === 1) {
      if (insideSkipped(root)) return;
      translateAttributes(root);
      translateChildren(root);
    }
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT, {
      acceptNode(node) {
        return skipElement(node) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT;
      },
    });
    let node;
    while ((node = walker.nextNode())) {
      translateAttributes(node);
      translateChildren(node);
    }
  }

  function onMutations(mutations) {
    const parents = new Set();
    for (const m of mutations) {
      if (m.type === 'childList') {
        for (const n of m.addedNodes) {
          if (n.nodeType === 3) parents.add(n.parentElement);
          else translateTree(n);
        }
        // nó removido do meio de uma frase: a sequência que sobrou muda
        if (m.removedNodes.length && m.target.nodeType === 1) parents.add(m.target);
      } else if (m.type === 'characterData') {
        parents.add(m.target.parentElement);
      } else if (m.type === 'attributes' && m.target.nodeType === 1) {
        if (!insideSkipped(m.target)) translateAttributes(m.target);
      }
    }
    for (const p of parents) translateChildren(p);
  }

  function wrapDialogs() {
    for (const name of ['alert', 'confirm', 'prompt']) {
      const original = window[name];
      if (typeof original !== 'function') continue;
      window[name] = function (message, ...rest) {
        return original.call(window, translator ? translator.translateMessage(String(message ?? '')) : message, ...rest);
      };
    }
  }

  function start() {
    const dict = DICTIONARIES[language];
    if (!dict || !window.JusttPrintTranslator) return;
    translator = window.JusttPrintTranslator.createTranslator(dict);
    document.documentElement.lang = language;
    wrapDialogs();
    new MutationObserver(onMutations).observe(document.documentElement, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ATTRIBUTES.concat(['value']),
    });
    translateTree(document.documentElement);
    // O <title> e o que já existir quando a página terminar de carregar.
    document.addEventListener('DOMContentLoaded', () => translateTree(document.documentElement), { once: true });
  }

  // Troca o idioma e recarrega a página (o jeito mais seguro de voltar ao inglês).
  function setLanguage(code) {
    if (!isSupported(code)) return;
    storeLanguage(code);
    if (code === language) return;
    // Tira o ?lang= da URL, senão ele escolheria o idioma antigo de novo. Sem ?lang,
    // recarrega: um replace() para o mesmo endereço com #/home NÃO recarrega a página
    // (navegação só de âncora), e a troca não acontecia.
    const url = new URL(location.href);
    if (!url.searchParams.has('lang')) return location.reload();
    url.searchParams.delete('lang');
    location.replace(url.toString());
  }

  // ---------------------------------------------------------------- Botão "Idioma"
  // Ícone de globo (o mesmo desenho do Lucide, a biblioteca de ícones do app).
  function globeIcon() {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    for (const [k, v] of Object.entries({ width: 16, height: 16, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
      'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' })) svg.setAttribute(k, v);
    for (const d of ['M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20', 'M2 12h20']) {
      const p = document.createElementNS(ns, 'path');
      p.setAttribute('d', d);
      svg.appendChild(p);
    }
    const c = document.createElementNS(ns, 'circle');
    c.setAttribute('cx', 12); c.setAttribute('cy', 12); c.setAttribute('r', 10);
    svg.insertBefore(c, svg.firstChild);
    return svg;
  }

  // Seta para baixo (Lucide chevron-down), a mesma do menu da conta. Um caractere ▾
  // aparecia como quadradinho em fontes que não o têm.
  function chevronIcon() {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    for (const [k, v] of Object.entries({ width: 14, height: 14, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
      'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true',
      class: 'jp-i18n-language__arrow' })) svg.setAttribute(k, v);
    const p = document.createElementNS(ns, 'path');
    p.setAttribute('d', 'm6 9 6 6 6-6');
    svg.appendChild(p);
    return svg;
  }

  // where: 'topbar' (barra de cima, tela larga) ou 'sidebar' (menu lateral, celular).
  // Os dois existem sempre; o i18n.css mostra um ou outro pela largura da tela.
  // Visto (Lucide check), marcando o idioma atual no menu.
  function checkIcon() {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    for (const [k, v] of Object.entries({ width: 16, height: 16, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
      'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true',
      class: 'jp-i18n-language__check' })) svg.setAttribute(k, v);
    const p = document.createElementNS(ns, 'path');
    p.setAttribute('d', 'M20 6 9 17l-5-5');
    svg.appendChild(p);
    return svg;
  }

  function buildPicker(where) {
    const anchor = document.createElement('div');
    anchor.className = 'jp-menu-anchor jp-i18n-language jp-i18n-language--' + where;
    anchor.setAttribute('data-no-i18n', '');      // o próprio botão nunca é traduzido

    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'jp-btn jp-btn--secondary jp-btn--md jp-i18n-language__button';
    button.setAttribute('aria-haspopup', 'menu');
    button.setAttribute('aria-expanded', 'false');
    button.title = language === 'en' ? 'Language / Idioma' : 'Idioma / Language';
    const text = document.createElement('span');
    text.className = 'jp-i18n-language__label';
    text.textContent = language === 'en' ? 'Language' : 'Idioma';
    button.append(globeIcon(), text, chevronIcon());

    let menu = null;
    function close() {
      if (!menu) return;
      menu.remove();
      menu = null;
      button.setAttribute('aria-expanded', 'false');
      document.removeEventListener('pointerdown', onOutside, true);
    }
    function onOutside(event) {
      if (!anchor.contains(event.target)) close();
    }
    button.addEventListener('click', () => {
      if (menu) return close();
      menu = document.createElement('div');
      menu.setAttribute('role', 'menu');
      menu.className = where === 'sidebar' ? 'jp-menu jp-menu--start' : 'jp-menu jp-menu--end';
      for (const l of LANGUAGES) {
        const item = document.createElement('button');
        item.type = 'button';
        item.setAttribute('role', 'menuitemradio');
        item.setAttribute('aria-checked', String(l.code === language));
        item.className = 'jp-menu__item';
        item.lang = l.code;
        // ícone de visto em vez do caractere ✓ (quadradinho em fontes sem ele)
        item.append(checkIcon(), document.createTextNode(l.label));
        item.addEventListener('click', () => { close(); setLanguage(l.code); });
        menu.appendChild(item);
      }
      menu.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') { close(); button.focus(); }
      });
      anchor.appendChild(menu);
      button.setAttribute('aria-expanded', 'true');
      document.addEventListener('pointerdown', onOutside, true);
      menu.querySelector('.jp-menu__item').focus();
    });
    anchor.appendChild(button);
    return anchor;
  }

  // A barra de cima e o menu lateral são do React e podem ser redesenhados: a cada
  // mudança confere (no máximo uma vez por quadro) e recoloca o botão que sumiu.
  const PLACES = [
    // [onde, como achar o pai, antes de qual filho (null = primeiro)]
    ['topbar', () => document.querySelector('.jp-topbar__actions'), (host) => host.firstChild],
    // no menu lateral: logo abaixo do logotipo, para aparecer sem rolar (no rodapé
    // ficava escondido abaixo da lista no celular)
    ['sidebar', () => document.getElementById('jp-sidebar'), (host) => host.querySelector(':scope > .jp-nav') || null],
  ];
  const pickers = {};
  let pending = false;
  function ensurePickers() {
    pending = false;
    for (const [where, findHost, findBefore] of PLACES) {
      const host = findHost();
      if (!host) continue;
      if (!pickers[where]) pickers[where] = buildPicker(where);
      const p = pickers[where];
      if (p.parentElement === host) continue;
      const before = findBefore(host);
      if (before) host.insertBefore(p, before); else host.appendChild(p);
    }
  }
  function watchPicker() {
    ensurePickers();
    new MutationObserver(() => {
      if (pending || PLACES.every(([where]) => pickers[where] && pickers[where].isConnected)) return;
      pending = true;
      requestAnimationFrame(ensurePickers);
    }).observe(document.documentElement, { childList: true, subtree: true });
  }

  window.JusttPrintI18n = {
    languages: LANGUAGES.slice(),
    getLanguage: () => language,
    setLanguage,
    translate: (text) => (translator ? translator.translateMessage(text) : text),
  };

  if (language !== 'en') start();
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', watchPicker, { once: true });
  else watchPicker();
})();
