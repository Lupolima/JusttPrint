// Etiquetas "Novo" e "Sem organizar" também nos cartões de pasta ("Pastas como modelos").
//
// O cartão de pasta do autor (src/web/grid/GroupCard.tsx) não mostra essas etiquetas, só o
// cartão de modelo comum. Aqui elas aparecem também nos cartões de pasta. Regras, as mesmas do
// cartão comum aplicadas aos arquivos da pasta: "Novo" quando algum arquivo da pasta é novo
// (isNew, como o filtro "Somente modelos novos"); "Sem organizar" quando a pasta fica dentro da
// pasta Upload (src/web/upload/inbox.ts isUnorganized). A lista dos novos vem do servidor numa
// chamada só (get-models-filtered com isNew), relida a cada minuto e depois de cada mudança.
// O cartão de pasta se identifica por data-group-key="folder:<caminho em minúsculas>".
// Desde a 9.6.1 as etiquetas ficam na linha de etiquetas embaixo do título (.jp-model-card__badges,
// ao lado de "PASTA"), com as classes jp-badge do autor, como no cartão comum. Antes ficavam numa
// caixa .jp-model-card__flags sobre a foto, cujo estilo o autor apagou na 9.6.1 (o texto ficou solto).
// Desde a 9.7.2, como no cartão comum: o tipo ("PASTA") primeiro, depois as etiquetas, e "Sem
// organizar" é o ícone FolderInput do autor (o nome vai na dica), o que deixa a linha curta.
// Fica fora do código do autor, como a tradução: o index.html só ganha uma linha <script>.
(function () {
  'use strict';

  // A janela escondida das miniaturas não tem grade.
  if (new URLSearchParams(location.search).get('pv-thumbnail-worker') === '1') return;

  const pt = () => document.documentElement.lang === 'pt-BR';
  let novos = [];                       // caminhos dos arquivos novos, em minúsculas
  let upload = '';                      // a pasta Upload, em minúsculas, sem barra no fim

  // Mesma chamada que o app faz (src/web/api.ts): POST /api/actions/<nome> { args }.
  async function acao(nome, ...args) {
    const r = await fetch('/api/actions/' + encodeURIComponent(nome), {
      method: 'POST', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ args }),
    });
    const texto = (await r.text()).trim();              // respostas longas começam com espaços
    return (texto ? JSON.parse(texto) : {}).result;
  }

  async function ler() {
    try {
      const [lista, pasta] = await Promise.all([acao('get-models-filtered', { isNew: 'new', limit: 5000 }), acao('get-setting', 'uploadFolder')]);
      novos = (lista || []).map((m) => String(m.filePath || '').split('::')[0].toLowerCase());
      upload = String(pasta || '').replace(/[\\/]+$/, '').toLowerCase();
    } catch (_) {
      return;                                           // sem resposta: fica como estava
    }
    aplicar();
  }

  function etiqueta(classe, texto, dica) {
    const s = document.createElement('span');
    s.className = 'jp-badge ' + classe + ' jp-model-card__flag';
    s.setAttribute('data-jp-pasta-etiqueta', '');              // nossa: é o que o script tira e repõe
    s.setAttribute('data-no-i18n', '');                         // o texto já vem no idioma certo
    s.textContent = texto;
    s.title = dica;
    return s;
  }

  // "Sem organizar" como o autor desenha desde a 9.7.2: só o ícone (lucide FolderInput, os mesmos
  // 3 traços do pacote dele, 12 px), o nome no aria-label e a explicação na dica.
  function icone(classe, nome, dica) {
    const s = etiqueta(classe + ' jp-model-card__flag--icon', '', dica);
    s.setAttribute('aria-label', nome);
    s.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
      + '<path d="M2 9V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H20a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-1"/>'
      + '<path d="M2 13h10"/><path d="m9 16 3-3-3-3"/></svg>';
    return s;
  }

  function aplicar() {
    const p = pt();
    for (const cartao of document.querySelectorAll('[data-group-kind="folder"]')) {
      // Só no cartão de grade (o que tem foto), como antes.
      if (!cartao.querySelector('.parent-model-group-thumbnail')) continue;
      const linha = cartao.querySelector('.jp-model-card__badges');
      if (!linha) continue;
      const pasta = (cartao.dataset.groupKey || '').replace(/^folder:/, '').replace(/[\\/]+$/, '');
      const novo = !!pasta && novos.some((f) => f.startsWith(pasta + '/'));
      const semOrganizar = !!upload && !!pasta && (pasta === upload || pasta.startsWith(upload + '/'));
      const nossas = linha.querySelectorAll(':scope > [data-jp-pasta-etiqueta]');
      const estado = `${novo ? 'n' : ''}${semOrganizar ? 'u' : ''}-${p ? 'pt' : 'en'}`;
      // Já certo: não mexe. Sem isto o observador abaixo veria a própria mudança e entraria em laço.
      // Conta também as etiquetas: se o React redesenhou a linha, o atributo some com elas.
      if (linha.dataset.jpPastaEstado === estado && nossas.length === (novo ? 1 : 0) + (semOrganizar ? 1 : 0)) continue;
      nossas.forEach((e) => e.remove());
      linha.dataset.jpPastaEstado = estado;
      // Logo depois de "PASTA" (o 1º da linha), antes da Subcategoria: a ordem do cartão comum do
      // autor desde a 9.7.2 (tipo, estado, Subcategoria). A linha é de uma só altura com overflow:
      // hidden; quem é cortada num cartão estreito é a Subcategoria, como no cartão comum.
      const tipo = linha.querySelector(':scope > .jp-badge:not([data-jp-pasta-etiqueta])');
      const novas = [
        ...(novo ? [etiqueta('new-status', p ? 'Novo' : 'New', p ? 'Pasta com arquivo novo: some quando você editar os arquivos' : 'Folder with a new file: clears once you edit its files')] : []),
        ...(semOrganizar ? [icone('unorganized-status', p ? 'Sem organizar' : 'Not organized', p ? 'Sem organizar: esperando na pasta Upload; o Organizar a leva para a categoria dela' : 'Not organized: waiting in the Upload folder; Organize moves it to its category')] : []),
      ];
      if (tipo) tipo.after(...novas);
      else linha.prepend(...novas);
    }
  }

  // A grade é redesenhada pelo React (rolagem, filtros): pôr as etiquetas de novo quando os cartões mudam.
  new MutationObserver(aplicar).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['lang'] });
  // Ações da página que mudam dados (src/web/api.ts LIBRARY_CHANGED): reler logo depois.
  window.addEventListener('jp:library-changed', () => setTimeout(ler, 800));
  setInterval(() => { if (document.querySelector('[data-group-kind="folder"]')) ler(); }, 60 * 1000);
  ler();
})();
