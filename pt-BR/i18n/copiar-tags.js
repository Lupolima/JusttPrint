// Botão "Copiar tags para a pasta" no painel de detalhes do JusttPrint.
//
// Para pastas com várias versões do mesmo projeto (tamanhos, perfis): gera-se as tags de UM
// arquivo (pela IA ou à mão) e este botão as copia para os outros arquivos da mesma pasta.
// Só ACRESCENTA tags; nunca apaga nenhuma. Copia também "AI Tagged", para a IA pular os
// irmãos numa próxima rodada (com "Permitir nova marcação" desligado).
//
// Usa só ações que o próprio app usa (nada de banco por fora):
//   get-folder-models  os arquivos da pasta (a mesma da página da pasta)
//   get-model          o registro de cada modelo, com as tags
//   update-models-batch salva todos numa transação (o mesmo caminho de "tags do grupo")
//
// Fica fora do código do autor, como a tradução: o index.html só ganha uma linha <script>.
(function () {
  'use strict';

  // A janela escondida das miniaturas não tem tela.
  if (new URLSearchParams(location.search).get('pv-thumbnail-worker') === '1') return;

  const pt = () => document.documentElement.lang === 'pt-BR';
  const txt = {
    botao: (n) => (pt() ? `Copiar tags para a pasta (${n} ${n === 1 ? 'arquivo' : 'arquivos'})` : `Copy tags to the folder (${n} ${n === 1 ? 'file' : 'files'})`),
    dica: () => (pt()
      ? 'Acrescenta as tags deste arquivo aos outros arquivos da mesma pasta. Nenhuma tag é apagada.'
      : 'Adds this file\'s tags to the other files in the same folder. No tag is removed.'),
    semTags: () => (pt() ? 'Este arquivo ainda não tem tags para copiar.' : 'This file has no tags to copy yet.'),
    confirma: (tags, n) => (pt()
      ? `Acrescentar estas ${tags.length} tags aos outros ${n} arquivos da pasta?\n\n${tags.join(', ')}\n\nNenhuma tag deles é apagada.`
      : `Add these ${tags.length} tags to the other ${n} files in the folder?\n\n${tags.join(', ')}\n\nNone of their tags is removed.`),
    feito: (m) => (pt() ? `Tags acrescentadas em ${m} ${m === 1 ? 'arquivo' : 'arquivos'}.` : `Tags added to ${m} ${m === 1 ? 'file' : 'files'}.`),
    nada: () => (pt() ? 'Os outros arquivos já tinham todas essas tags.' : 'The other files already had all these tags.'),
    erro: (e) => (pt() ? `Não foi possível copiar as tags: ${e}` : `Could not copy the tags: ${e}`),
    copiando: () => (pt() ? 'Copiando…' : 'Copying…'),
  };

  // Mesma chamada que o app faz (src/web/api.ts): POST /api/actions/<nome> { args }.
  async function acao(nome, ...args) {
    const r = await fetch('/api/actions/' + encodeURIComponent(nome), {
      method: 'POST', credentials: 'same-origin',
      // Fotos guardadas em arquivo vêm como endereço, não a galeria inteira em base64 (src/server/picture-urls.js).
      headers: { 'Content-Type': 'application/json', 'X-JusttPrint-Pictures': 'url' }, body: JSON.stringify({ args }),
    });
    const texto = (await r.text()).trim();              // respostas longas começam com espaços
    const dados = texto ? JSON.parse(texto) : {};
    if (!r.ok || dados.error !== undefined) throw new Error(dados.error || 'HTTP ' + r.status);
    return dados.result;
  }

  // As tags vêm como nomes ou como { name } (o app aceita os dois).
  const nomes = (tags) => (Array.isArray(tags) ? tags : [])
    .map((t) => (typeof t === 'string' ? t : t && t.name))
    .filter((t) => typeof t === 'string' && t.trim());

  // O modelo mostrado e a linha "Tags" visível onde o botão entra (logo depois dela).
  // Dois lugares: o painel de detalhes à direita (o caminho fica em #path-tree-container,
  // como em currentModelPath() de library/details.ts) e a página do modelo (#/model/<caminho>),
  // que abre no lugar do painel quando a barra de detalhes está escondida.
  // A linha de tags é a .jp-prop com rótulo "Tags" (igual em pt e en); a antiga
  // #details-tags-slot fica num bloco escondido na interface nova, por isso não serve.
  function linhaDeTags(dentro) {
    return [...(dentro ? dentro.querySelectorAll('.jp-prop') : [])]
      .find((e) => e.offsetParent && e.querySelector('.jp-prop__label')?.textContent.trim() === 'Tags') || null;
  }
  function alvo() {
    let caminho = null, linha = null;
    const rota = location.hash.match(/^#\/model\/(.+)$/);
    if (rota) {
      caminho = decodeURIComponent(rota[1]);
      linha = linhaDeTags(document.querySelector('.jp-page'));
    } else {
      const painel = document.getElementById('model-details');
      if (painel && !painel.classList.contains('hidden')) {
        caminho = document.getElementById('path-tree-container')?.getAttribute('data-file-path') || null;
        linha = linhaDeTags(painel);
      }
    }
    // Só arquivo de verdade: modelo online (url::) e item de ZIP (::) não têm "pasta" para copiar.
    if (!caminho || caminho.includes('::') || !linha) return null;
    return { caminho, linha };
  }
  const caminhoAtual = () => alvo()?.caminho || null;

  let botao = null;
  let caminhoMostrado = null;
  let irmaos = [];

  function montar() {
    const caixa = document.createElement('div');
    caixa.id = 'jp-copiar-tags';
    caixa.setAttribute('data-no-i18n', '');             // o texto já vem no idioma certo
    caixa.style.margin = '8px 0';
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'jp-btn jp-btn--secondary jp-btn--md';
    b.addEventListener('click', copiar);
    caixa.appendChild(b);
    return caixa;
  }

  async function copiar() {
    const origem = caminhoAtual();
    if (!origem || !irmaos.length) return;
    const b = botao.querySelector('button');
    try {
      const modelo = await acao('get-model', origem);
      const tags = nomes(modelo && modelo.tags);
      if (!tags.length) return alert(txt.semTags());
      if (!confirm(txt.confirma(tags, irmaos.length))) return;
      b.disabled = true;
      b.textContent = txt.copiando();
      const registros = (await Promise.all(irmaos.map((p) => acao('get-model', p).catch(() => null)))).filter(Boolean);
      const mudados = [];
      for (const m of registros) {
        const atuais = nomes(m.tags);
        const tem = new Set(atuais.map((t) => t.toLowerCase()));
        const novas = tags.filter((t) => !tem.has(t.toLowerCase()));
        if (novas.length) mudados.push({ ...m, tags: [...atuais, ...novas] });
      }
      if (!mudados.length) return alert(txt.nada());
      const ok = await acao('update-models-batch', mudados);
      if (ok === false) throw new Error('update-models-batch');
      alert(txt.feito(mudados.length));
    } catch (e) {
      alert(txt.erro(e.message || e));
    } finally {
      b.disabled = false;
      atualizarRotulo();
    }
  }

  // Só escreve quando muda: escrever no botão também é uma mudança na página, e o vigia
  // abaixo seria chamado de novo a cada quadro (CPU alta).
  function atualizarRotulo() {
    if (!botao) return;
    const b = botao.querySelector('button');
    const texto = txt.botao(irmaos.length), dica = txt.dica(), oculto = irmaos.length === 0;
    if (!b.disabled && b.textContent !== texto) b.textContent = texto;
    if (b.title !== dica) b.title = dica;
    if (botao.hidden !== oculto) botao.hidden = oculto;
  }

  // O painel é do React e troca de modelo sem recarregar: a cada mudança na página confere
  // (no máximo uma vez por quadro) se o modelo mostrado mudou, e recoloca o botão no fim da
  // área de tags se o React o tirou de lá.
  let pendente = false;
  async function conferir() {
    pendente = false;
    const a = alvo();
    if (!a) {
      if (botao && !botao.hidden) botao.hidden = true;
      caminhoMostrado = null;
      return;
    }
    if (!botao) botao = montar();
    if (botao.previousElementSibling !== a.linha) a.linha.after(botao);
    if (a.caminho === caminhoMostrado) { atualizarRotulo(); return; }
    const caminho = a.caminho;
    caminhoMostrado = caminho;
    irmaos = [];
    atualizarRotulo();
    try {
      const lista = await acao('get-folder-models', caminho);
      if (caminhoAtual() !== caminho) return;            // o usuário já clicou em outro
      irmaos = (Array.isArray(lista) ? lista : []).map((m) => m.filePath).filter((p) => p && p !== caminho);
    } catch (_) {
      irmaos = [];
    }
    atualizarRotulo();
  }

  new MutationObserver(() => {
    if (pendente) return;
    pendente = true;
    requestAnimationFrame(conferir);
  }).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-file-path', 'class'] });
  addEventListener('hashchange', () => requestAnimationFrame(conferir));
})();
