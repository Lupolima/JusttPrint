// Quadro "Fila de backup", na página própria "Fila" do menu lateral.
//
// A fila de backup do MakerWorld roda DENTRO do servidor (módulo src/server/fila-backup do fork).
// Esta página conversa com ele pelas ações da API:
//   fila-estado        (qualquer conta)   o painel, a situação, as configurações, a próxima rodada
//   fila-rodar-agora   (editor ou admin)  começa uma rodada já, mesmo desligada ou fora do horário
//   fila-parar         (admin)            a rodada para depois do modelo em andamento
//   fila-salvar-config (admin)            ligada, intervalo, "só neste horário", o fuso do navegador e
//                                         organizar (colocar os modelos na coleção com o nome do MakerWorld)
//   fila-salvar-listas (admin)            coleções da fila e links a não completar
// e desenha: a situação e o motivo de ter parado, o bloco "Configurações da fila", as "Listas",
// quantos modelos faltam por coleção, o último baixado e a próxima rodada. Textos novos só em
// português (a página é nossa).
//
// Servidor sem o módulo (a ação fila-estado responde 404): a página usa o modo "arquivo" e lembra
// disso até ser recarregada. Lê /fila/estado.js (um arquivo gravado por uma fila externa), desenha
// o mesmo painel, o botão chama a ação fila-rodar-agora e o bloco de Configurações não aparece.
// Sem esse modo, a página quebraria num servidor que ainda não tem a fila embutida.
//
// Onde aparece (no Início a lista era longa e ficava embaixo de todos os widgets): um item "Fila" no menu lateral, logo depois de "Início", abre o endereço #/fila. O
// roteador do autor (shell/routes.ts) mostra o Início para endereço que ele não conhece, então
// #/fila é o Início com a classe jp-fila-pagina no <body>: o CSS abaixo esconde tudo do Início
// menos este quadro. O Início normal (#/ ou #/home) não mostra mais o quadro.
// Fica fora do código do autor, como a tradução: o index.html só ganha uma linha <script>.
(function () {
  'use strict';

  // A janela escondida das miniaturas não tem tela.
  if (new URLSearchParams(location.search).get('pv-thumbnail-worker') === '1') return;

  const pt = () => document.documentElement.lang === 'pt-BR';
  const ID = 'jp-fila-backup';
  const ID_MENU = 'jp-fila-nav';        // o <li> do item "Fila" no menu lateral
  const MINUTO = 60 * 1000;
  // Estamos na página da fila? (#/fila, aceitando a barra no fim)
  const naFila = () => /^#\/fila\/?$/.test(location.hash);
  let estado = null;                    // o último estado.js lido (null = ainda não ou não existe)
  let lidoEm = 0;
  let pedidoEm = 0;                     // quando o botão "Rodar fila agora" foi clicado nesta página
  let erroPedido = '';                  // o servidor recusou o pedido (ex.: servidor sem a ação fila-rodar-agora)
  // ---- fila embutida no servidor ----
  let modo = '';                        // '' = ainda não se sabe; 'modulo' = a ação fila-estado existe; 'arquivo' = servidor sem o módulo (/fila/estado.js)
  let fila = null;                      // a última resposta da ação fila-estado (só no modo 'modulo')
  let papel = null;                     // papel da conta logada (/api/auth/status): 'admin', 'editor' ou 'viewer'; null = ainda não lido
  let rasc = null;                      // Configurações mexidas e ainda não salvas (sobrevivem ao redesenho do quadro)
  let rascListas = null;                // { colecoes, ignorar }: o texto das Listas mexido e ainda não salvo
  let listasAbertas = false;            // a seção Listas está aberta (ela é redesenhada junto com o quadro)
  let avisoConfig = null;               // { tipo: 'ok' | 'erro', texto } ao lado dos botões das Configurações
  let avisoListas = null;               // idem, ao lado do Salvar listas
  let relerEm = 0;                      // temporizador da releitura rápida (rodada em andamento, ou servidor ainda sem resposta)
  let falhas = 0;                       // leituras do estado que falharam em seguida (servidor fora, sessão vencida)
  let ultimaBoa = 0;                    // quando a última leitura do estado deu certo (ms)
  let apertado = 0;                     // quando o botão do mouse (ou o dedo) apertou dentro do quadro (ms); 0 = solto
  let pendente = false;                 // um redesenho foi adiado (alguém digitando ou clicando) e ainda falta fazer
  const VIVAS = ['conferindo', 'baixando'];   // situações que só existem com rodada em andamento
  const INTERVALOS = [[30, '30 min'], [60, '1 h'], [120, '2 h'], [240, '4 h'], [360, '6 h']];   // os que o servidor aceita
  const FUSO = (() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || null; } catch (_) { return null; } })();   // fuso deste navegador, enviado em todo Salvar

  // Uma ação da API. Devolve o resultado; em erro lança com a mensagem do servidor e o status.
  async function acao(nome, ...args) {
    const r = await fetch('/api/actions/' + nome, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ args }) });
    let corpo = null;
    try { corpo = JSON.parse(await r.text()); } catch (_) { /* resposta sem JSON */ }
    if (!r.ok) throw Object.assign(new Error((corpo && corpo.error) || 'HTTP ' + r.status), { status: r.status });
    return corpo ? corpo.result : null;
  }

  // O papel da conta logada: o estado da fila não diz, e o editor pode usar o Rodar agora mesmo
  // sem poder mudar as configurações. Lido uma vez; se a leitura falhar, vale o podeMudar.
  async function lerPapel() {
    try {
      const r = await fetch('/api/auth/status', { credentials: 'same-origin', cache: 'no-store' });
      const s = r.ok ? await r.json() : null;
      papel = (s && s.user && s.user.role) || '';
    } catch (_) {
      papel = '';
    }
  }

  // O quadro da fila: { situacao, quando, inicio, colecoes: [{titulo, link, total, faltam, coberta_por?, organizados?, erro?}],
  // minhas: [{titulo, id, total, faltam, so_stl}] (as coleções do próprio JusttPrint),
  // links: {total, faltam, sem_colecao?} | null, baixados, ultimo: {link, nome, quando} | null, link }.
  // No modo 'modulo' o mesmo quadro vem em fila.painel (null enquanto a fila nunca rodou).
  async function ler() {
    // Marca já a tentativa: enquanto esta leitura não volta, o vigia do fim do arquivo (que relê
    // quando ainda não há estado) não dispara outra a cada mudança da página.
    lidoEm = Date.now();
    if (modo !== 'arquivo') {
      try {
        const resposta = await acao('fila-estado');
        if (!resposta) throw new Error('resposta vazia');
        if (papel === null) await lerPapel();
        fila = resposta;
        modo = 'modulo';
        estado = fila.painel || null;
        falhas = 0;
        ultimaBoa = Date.now();
      } catch (err) {
        // 404 = imagem sem o módulo: daqui até recarregar, o arquivo. Outro erro (servidor
        // reiniciando, rede, sessão vencida): fica o que já estava na tela, a falha é contada (a
        // tela avisa, ver desenhar e conteudo) e a próxima leitura tenta de novo.
        if (err.status === 404) modo = 'arquivo';
        else falhas++;
      }
    }
    if (modo === 'arquivo') {
      try {
        const r = await fetch('/fila/estado.js?t=' + Date.now(), { cache: 'no-store' });
        estado = r.ok ? JSON.parse(await r.text()) : null;
      } catch (_) {
        estado = null;
      }
    }
    lidoEm = Date.now();
    desenhar();
    // Com rodada em andamento a tela acompanha de perto, e sem nenhuma resposta ainda (servidor
    // subindo) tenta de novo logo; o resto do tempo, de minuto em minuto.
    clearTimeout(relerEm);
    const pressa = modo === '' ? 8000 : modo === 'modulo' && fila.rodando ? 5000 : 0;
    if (pressa) relerEm = setTimeout(() => { if (naFila()) ler(); }, pressa);
  }

  const hora = (s) => new Date(s * 1000).toLocaleTimeString(pt() ? 'pt-BR' : 'en', { hour: '2-digit', minute: '2-digit' });
  // Só no modo 'arquivo': a fila externa roda de hora em hora, no minuto 30; a próxima conferência é
  // estimada assim (é só uma estimativa; a fila embutida usa fila.proxima).
  function proxima() {
    const d = new Date();
    if (d.getMinutes() >= 30) d.setHours(d.getHours() + 1);
    d.setMinutes(30, 0, 0);
    return hora(d.getTime() / 1000);
  }

  function situacaoTexto(e) {
    const p = pt();
    // (só com a fila externa: a embutida só some junto com o site)
    const velho = modo !== 'modulo' && Date.now() / 1000 - e.quando > 2 * 3600;
    if (velho) return ['⚠️', p ? `Sem notícias da fila desde ${hora(e.quando)}: ela devia rodar de hora em hora. Confira se a fila externa está rodando.` : `No news from the queue since ${hora(e.quando)}: it should run every hour. Check that the external queue is running.`];
    switch (e.situacao) {
      case 'baixando': return ['⬇️', p ? 'Baixando, um modelo a cada 90 segundos.' : 'Downloading, one model every 90 seconds.'];
      case 'limite': return ['⏸️', p ? `Parou no limite diário de downloads da Bambu. Tenta de novo às ${proxima()}.` : `Stopped at Bambu's daily download limit. Tries again at ${proxima()}.`];
      case 'verificacao': return ['🧩', p ? 'Parou: a Bambu pediu a verificação de robô. Resolva no MakerWorld, logado na mesma conta.' : 'Stopped: Bambu asked for the robot check. Solve it on MakerWorld, signed in to the same account.'];
      case 'fim': {
        const stl = soStl(e).length;
        if (stl) return ['✅', p ? `Tudo o que a fila consegue baixar foi baixado. ${stl === 1 ? '1 modelo só tem STL' : stl + ' modelos só têm STL'}: baixe à mão (lista abaixo). Próxima conferência às ${proxima()}.` : `Everything the queue can download is downloaded. ${stl} STL-only model${stl === 1 ? '' : 's'}: download by hand (list below). Next check at ${proxima()}.`];
        return ['✅', p ? `Tudo baixado. Próxima conferência às ${proxima()}.` : `Everything downloaded. Next check at ${proxima()}.`];
      }
      default: return ['🔎', p ? 'Conferindo as coleções…' : 'Checking the collections…'];
    }
  }

  // "hoje às 14:30" / "amanhã às 22:00" / "em 16/11 às 08:00" (ms), no relógio deste navegador.
  function quandoTexto(ms) {
    const d = new Date(ms);
    const dias = Math.round((new Date(d.getFullYear(), d.getMonth(), d.getDate()) - new Date(new Date().setHours(0, 0, 0, 0))) / 86400000);
    const dia = dias === 0 ? 'hoje' : dias === 1 ? 'amanhã' : 'em ' + d.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' });
    return `${dia} às ${hora(ms / 1000)}`;
  }

  // A situação da rodada no modo 'modulo'. Com rodada em andamento vale a do painel (a linha do
  // estado ainda é a da rodada anterior até a nova ter notícia); sem rodada, uma situação "viva"
  // que sobrou (cópia do banco restaurada) conta como interrompida.
  function situacaoAtual(e) {
    if (fila.rodando) return VIVAS.includes(e.situacao) ? e.situacao : 'conferindo';
    const s = e.situacao || fila.situacao || '';
    return VIVAS.includes(s) ? 'interrompida' : s;
  }

  // O texto do topo no modo 'modulo'. A hora da volta sai de fila.proxima (a fila embutida
  // tem horário próprio, não o de hora em hora (minuto 30) do modo arquivo).
  function situacaoModulo(e) {
    const f = fila;
    const volta = (verbo) => (f.proxima ? ` ${verbo} ${quandoTexto(f.proxima)}.` : f.config.ligada ? '' : ' A fila está desligada: só volta pelo Rodar agora.');
    const sit = situacaoAtual(e);
    switch (sit) {
      case '': return ['💤', 'A fila ainda não rodou neste servidor.'];
      case 'limite':
        if (!f.contas) return ['⏸️', 'Nenhuma conta do MakerWorld com login: entre em Configurações → Integrações.'];
        if (f.motivo === 'login') return ['⏸️', 'Parou: todas as contas do MakerWorld estão sem login. Entre de novo em Configurações → Integrações.'];
        return ['⏸️', 'Parou no limite diário de downloads da Bambu.' + volta('Tenta de novo')];
      case 'fim': {
        const stl = soStl(e).length;
        // Coleções da lista que o MakerWorld não listou: a rodada pulou e seguiu; na tabela elas ficam em vermelho, com o motivo.
        if (f.motivo === 'colecoes') {
          const n = (e.colecoes || []).filter((c) => c.erro).length;
          const quantas = n === 1 ? '1 coleção da lista não pôde ser lida' : `${n || 'algumas'} coleções da lista não puderam ser lidas`;
          const stlTexto = stl ? ` ${stl === 1 ? '1 modelo só tem STL' : stl + ' modelos só têm STL'}: baixe à mão (lista abaixo).` : '';
          return ['⚠️', `Terminou, mas ${quantas} (em vermelho abaixo, com o motivo); as outras foram conferidas.` + stlTexto + volta('Próxima conferência')];
        }
        if (stl) return ['✅', `Tudo o que a fila consegue baixar foi baixado. ${stl === 1 ? '1 modelo só tem STL' : stl + ' modelos só têm STL'}: baixe à mão (lista abaixo).` + volta('Próxima conferência')];
        return ['✅', 'Tudo baixado.' + volta('Próxima conferência')];
      }
      case 'parada':
        if (f.motivo === 'janela') return ['⏸️', 'Parou: o horário da fila terminou.' + volta('Volta')];
        if (f.motivo === 'pedido') return ['⏸️', 'Parou: alguém clicou em Parar rodada.' + volta('Próxima rodada')];
        return ['⏸️', 'Parou: o servidor foi desligado.' + volta('Próxima rodada')];
      case 'erro':
        // Download que passou do tempo: a mensagem do servidor já diz tudo (e não há hora de volta).
        if (f.pendurado) return ['⏳', 'Parou: ' + (f.mensagem || 'um download passou do tempo') + '.'];
        // Erro de rede do servidor: o texto técnico fica, com a tradução ao lado.
        return ['⚠️', `Parou por um erro: ${f.mensagem || 'sem mensagem'}${/getaddrinfo|EAI_AGAIN|ENOTFOUND|ECONNREFUSED|ETIMEDOUT/.test(f.mensagem || '') ? ' (o servidor não conseguiu falar com o MakerWorld)' : ''}.` + volta('Tenta de novo')];
      case 'interrompida': return ['⚠️', 'A última rodada foi interrompida quando o servidor reiniciou. A próxima continua de onde parou.'];
      default: return situacaoTexto({ ...e, situacao: sit });   // baixando, verificacao, conferindo: os textos de sempre
    }
  }

  // Os modelos só com STL (sem perfil de impressão): a fila não baixa, a pessoa baixa no navegador.
  const soStl = (e) => [...new Set([...(e.colecoes || []).flatMap((c) => c.so_stl || []), ...(e.minhas || []).flatMap((c) => c.so_stl || []), ...((e.links && e.links.so_stl) || [])])];

  function el(tag, attrs, ...filhos) {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (k === 'class') n.className = v;
      else n.setAttribute(k, v);
    }
    for (const f of filhos) if (f != null) n.append(f);
    return n;
  }

  function conteudo(e) {
    const p = pt();
    const [icone, texto] = modo === 'modulo' ? situacaoModulo(e) : situacaoTexto(e);
    const corpo = el('div', { class: 'jp-fila__corpo' });
    // Leituras falhando em seguida: o que está na tela é a última resposta boa, e pode ser velha.
    if (modo === 'modulo' && falhas >= 2) corpo.append(el('p', { class: 'jp-fila__sem-resposta' }, `⚠️ Sem resposta do servidor desde ${hora(ultimaBoa / 1000)}. O que aparece abaixo pode estar desatualizado.`));
    corpo.append(el('p', { class: 'jp-fila__situacao' }, `${icone} ${texto}`));
    // Verificação de robô: a conta ativa (a do aviso do Telegram) e o link logo abaixo da frase,
    // antes das configurações; separados dela, o link ficava sozinho no meio da página.
    if ((modo === 'modulo' ? situacaoAtual(e) : e.situacao) === 'verificacao' && e.link) {
      const conta = (modo === 'modulo' ? fila.conta : e.conta) || '';   // no modo 'modulo' a conta vem no estado, não no painel
      if (conta) corpo.append(el('p', {}, p ? '👤 Conta ativa: ' : '👤 Active account: ', el('strong', {}, conta)));
      corpo.append(el('p', {}, el('a', { href: e.link, target: '_blank', rel: 'noopener', class: 'jp-link' }, p ? 'Abrir o modelo no MakerWorld' : 'Open the model on MakerWorld')));
    }
    // no topo: a lista de coleções é longa
    if (modo === 'modulo') {
      corpo.append(blocoConfig(e));
      if (fila.podeMudar && fila.listas) corpo.append(blocoListas());
    } else corpo.append(botaoRodar(e));
    const numero = (c) => (c.faltam ? (p ? `faltam ${c.faltam} de ${c.total}` : `${c.faltam} of ${c.total} left`) : (p ? `completa (${c.total})` : `complete (${c.total})`)) + stlTexto(c);
    // As suas coleções do JusttPrint primeiro (por nome, com link para a página delas); as coleções
    // da fila (as da lista de coleções) só quando nenhuma das suas já tem os mesmos modelos.
    // Linha que ainda não terminou fica vermelha (nome e número), para achar no meio da lista.
    const classeLinha = (c) => (c.faltam || c.erro ? { class: 'jp-fila__falta' } : {});
    const linhas = (e.minhas || []).map((c) =>
      el('tr', classeLinha(c),
        el('td', {}, el('a', { href: '#/collections/' + encodeURIComponent(c.id), class: 'jp-link' }, c.titulo)),
        el('td', { class: 'jp-fila__num' }, numero(c))));
    // organizados: quantos a rodada colocou na coleção com o mesmo nome (opção das Configurações)
    const organizadosTexto = (c) => (c.organizados ? (p ? ` · +${c.organizados} na coleção` : ` · +${c.organizados} in the collection`) : '');
    for (const c of (e.colecoes || []).filter((c) => !(e.minhas && c.coberta_por))) {
      linhas.push(el('tr', classeLinha(c),
        el('td', {}, el('a', { href: c.link, target: '_blank', rel: 'noopener', class: 'jp-link' }, c.titulo)),
        // erro: o site não listou a coleção nesta rodada. A mensagem vem do servidor em inglês e o quadro
        // fica fora da tradução automática (data-no-i18n): traduzida aqui pelo dicionário da camada.
        el('td', { class: 'jp-fila__num' }, c.erro ? el('span', { class: 'jp-fila__erro' }, p && window.JusttPrintI18n ? window.JusttPrintI18n.translate(c.erro) : c.erro) : numero(c) + organizadosTexto(c))));
    }
    // Só link e fora de qualquer coleção sua (sem a contagem nova: todos os só link, como antes).
    const semColecao = e.links && (e.minhas ? e.links.sem_colecao : e.links.faltam);
    if (semColecao) {
      linhas.push(el('tr', classeLinha({ faltam: semColecao }),
        el('td', {}, p ? 'Só como link, fora das coleções' : 'Link-only, in no collection'),
        el('td', { class: 'jp-fila__num' }, p ? `faltam ${semColecao}` : `${semColecao} left`)));
    }
    if (linhas.length) corpo.append(el('table', { class: 'jp-fila__tabela' }, el('tbody', {}, ...linhas)));
    const stl = soStl(e);
    if (stl.length) {
      corpo.append(el('p', { class: 'jp-meta' }, p
        ? 'Só com STL (sem perfil de impressão): o MakerWorld só entrega pelo navegador. Baixe os arquivos no MakerWorld e, na página do modelo aqui, use "Baixar para a biblioteca…" → "Adicionar arquivos baixados…".'
        : 'STL only (no print profile): MakerWorld only hands these to a browser. Download the files on MakerWorld, then on the model\'s page here use "Download to Library…" → "Add Downloaded Files…".'));
      const lista = el('ul', { class: 'jp-fila__stl' });
      for (const link of stl) lista.append(el('li', {}, el('a', { href: link.replace('makerworld.com/en/', 'makerworld.com/pt/'), target: '_blank', rel: 'noopener', class: 'jp-link' }, link.replace(/^https:\/\/makerworld\.com\/(en|pt)\//, 'makerworld.com/'))));
      corpo.append(lista);
    }
    if (!e.inicio) return corpo;                        // fila embutida que ainda não rodou: não há rodada para contar
    const rodape = [];
    rodape.push(p ? `Última rodada: ${hora(e.inicio)}` : `Last run: ${hora(e.inicio)}`);
    rodape.push(p ? `baixados nela: ${e.baixados || 0}` : `downloaded in it: ${e.baixados || 0}`);
    if (e.ultimo) rodape.push((p ? 'último: ' : 'latest: ') + `${e.ultimo.nome} (${hora(e.ultimo.quando)})`);
    corpo.append(el('p', { class: 'jp-meta' }, rodape.join(' · ')));
    return corpo;
  }

  // ---- Bloco "Configurações da fila" (modo 'modulo') --------------------------------------------
  // O que a linha "Próxima rodada" diz.
  function proximaTexto(e) {
    const f = fila;
    if (f.rodando) {
      const partes = [];
      // o início da rodada só está no painel depois da 1ª notícia dela (antes, é o da anterior)
      if (VIVAS.includes(e.situacao) && e.inicio) partes.push(`começou às ${hora(e.inicio)}`);
      if (f.emAndamento) partes.push(`modelo em andamento desde ${hora(f.emAndamento.desde)}`);
      return 'rodando agora' + (partes.length ? ` (${partes.join('; ')})` : '');
    }
    if (f.pendurado) return 'parada: um download passou do tempo e a fila só volta quando ele terminar ou o servidor reiniciar';
    if (!f.config.ligada) return 'desligada (só roda pelo Rodar agora)';
    if (!f.proxima) return 'sem horário dentro do período escolhido';
    return quandoTexto(f.proxima);
  }

  // Dois nomes de fuso marcam a mesma hora agora? (o mesmo fuso tem nomes diferentes de um
  // navegador para outro; comparar os nomes daria aviso falso)
  function mesmoFuso(a, b) {
    const relogio = (fuso) => new Date().toLocaleString('en', { timeZone: fuso });
    try { return relogio(a) === relogio(b); } catch (_) { return a === b; }
  }

  // Um aviso ao lado dos botões ("Salvo." ou o erro).
  const aviso = (a, classe) => (a ? el('span', { class: 'jp-fila__msg ' + classe, 'data-tipo': a.tipo, role: 'status' }, a.texto) : null);

  // Um aviso de sucesso ("Salvo.", "Pedido enviado…") some sozinho em 10 s; o de erro fica.
  // ainda(a) diz se o aviso continua sendo o mesmo; limpar() o apaga.
  function apagarDepois(a, ainda, limpar) {
    if (a && a.tipo === 'ok') setTimeout(() => { if (ainda(a)) { limpar(); desenhar(); } }, 10000);
  }
  const apagarConfig = () => apagarDepois(avisoConfig, (a) => avisoConfig === a, () => { avisoConfig = null; });
  const apagarListas = () => apagarDepois(avisoListas, (a) => avisoListas === a, () => { avisoListas = null; });
  // O lembrete de rascunho ao lado do Salvar: sem ele, o que foi mexido e não salvo parece a
  // configuração de verdade (ex.: desmarcar Ligada, esquecer o Salvar e achar que desligou).
  const naoSalvo = (classe, mostra) => { const n = el('span', { class: 'jp-fila__msg jp-fila__nao-salvo ' + classe, 'data-tipo': 'erro' }, 'Há mudanças não salvas.'); n.hidden = !mostra; return n; };

  // Manda uma ação que responde como o fila-estado e mostra o resultado ao lado do botão.
  async function salvar(nome, dados, botao, certo) {
    botao.disabled = true;
    try {
      fila = await acao(nome, dados);
      estado = fila.painel || null;
      return { tipo: 'ok', texto: certo };
    } catch (err) {
      return { tipo: 'erro', texto: err.message };
    }
  }

  function blocoConfig(e) {
    const f = fila;
    const pode = !!f.podeMudar;
    // Rodar agora é do editor para cima: quem é admin o servidor diz (podeMudar); o editor só se
    // conhece pelo papel da conta logada.
    const podeRodar = pode || papel === 'editor';
    const j = f.config.janela;
    const salvo = { ligada: !!f.config.ligada, intervaloMin: f.config.intervaloMin, soHorario: !!j, inicio: j ? j.inicio : '22:00', fim: j ? j.fim : '06:00', organizar: !!f.config.organizar };
    const c = rasc || salvo;
    // Igual ao que está salvo? (sem "só neste horário", as horas não contam)
    const igual = (v) => v.ligada === salvo.ligada && v.organizar === salvo.organizar && v.intervaloMin === salvo.intervaloMin && v.soHorario === salvo.soHorario && (!v.soHorario || (v.inicio === salvo.inicio && v.fim === salvo.fim));
    const lembrete = naoSalvo('jp-fila__nao-salvo-config', !!rasc);

    const ligada = el('input', { type: 'checkbox', id: 'jp-fila-ligada' });
    ligada.checked = c.ligada;
    const intervalo = el('select', { id: 'jp-fila-intervalo' }, ...INTERVALOS.map(([min, nome]) => el('option', { value: String(min) }, nome)));
    intervalo.value = String(c.intervaloMin);
    const soHorario = el('input', { type: 'checkbox', id: 'jp-fila-so-horario' });
    soHorario.checked = c.soHorario;
    const inicio = el('input', { type: 'time', id: 'jp-fila-inicio', 'aria-label': 'Início do horário' });
    inicio.value = c.inicio;
    const fim = el('input', { type: 'time', id: 'jp-fila-fim', 'aria-label': 'Fim do horário' });
    fim.value = c.fim;
    const organizar = el('input', { type: 'checkbox', id: 'jp-fila-organizar' });
    organizar.checked = !!c.organizar;
    const campos = [ligada, intervalo, soHorario, inicio, fim, organizar];
    const travar = () => { for (const campo of campos) campo.disabled = !pode; if (!soHorario.checked) inicio.disabled = fim.disabled = true; };
    travar();
    // O que está na tela vira rascunho: o quadro é redesenhado a cada leitura e não pode apagar
    // o que a pessoa mexeu e ainda não salvou.
    const mexeu = () => {
      const v = { ligada: ligada.checked, intervaloMin: Number(intervalo.value), soHorario: soHorario.checked, inicio: inicio.value, fim: fim.value, organizar: organizar.checked };
      rasc = igual(v) ? null : v;                       // voltou ao que está salvo: não há o que salvar
      lembrete.hidden = !rasc;                          // na hora, sem redesenhar (o cursor fica onde está)
      avisoConfig = null;                               // o "Salvo." de antes não vale para o que mudou agora
      travar();
    };
    for (const campo of campos) campo.addEventListener('change', mexeu);
    for (const campo of [inicio, fim]) campo.addEventListener('input', mexeu);

    const bloco = el('section', { class: 'jp-fila__config' }, el('h3', { class: 'jp-fila__subtitulo' }, 'Configurações da fila'));
    bloco.append(el('div', { class: 'jp-fila__campo' },
      el('label', {}, ligada, ' Ligada'),
      el('span', { class: 'jp-meta' }, 'Desligada: só roda quando você clicar em Rodar agora. Desligar não para a rodada em andamento: use Parar rodada.')));
    bloco.append(el('div', { class: 'jp-fila__campo' }, el('label', {}, 'Rodar a cada ', intervalo)));
    const fusoTexto = !FUSO ? 'Sem o fuso deste aparelho, o horário vale em UTC.' : FUSO === 'America/Sao_Paulo' ? 'Horário de Brasília.' : `Horário deste aparelho (${FUSO}).`;
    const outroFuso = j && f.config.fuso && FUSO && !mesmoFuso(f.config.fuso, FUSO) ? ` O horário salvo está no fuso ${f.config.fuso}; ao salvar, passa a valer o deste aparelho.` : '';
    bloco.append(el('div', { class: 'jp-fila__campo' },
      el('label', {}, soHorario, ' Só neste horário'),
      el('span', { class: 'jp-fila__horas' }, 'das ', inicio, ' às ', fim),
      el('span', { class: 'jp-meta jp-fila__fuso' }, fusoTexto + outroFuso)));
    bloco.append(el('div', { class: 'jp-fila__campo' },
      el('label', { class: 'jp-fila__longo' }, organizar, ' Colocar os modelos na coleção com o mesmo nome do MakerWorld'),
      el('span', { class: 'jp-meta' }, 'Depois de cada coleção da fila, os modelos que a fila acabou de baixar e que não estão em nenhuma coleção entram na coleção com o mesmo nome, criada se não existir. Os modelos que já tinham arquivo, ou que já estão em alguma coleção, não mudam.')));
    bloco.append(el('p', { class: 'jp-fila__proxima' }, el('strong', {}, 'Próxima rodada: '), proximaTexto(e)));

    const acoes = el('p', { class: 'jp-fila__acoes' });
    if (podeRodar) {
      const rodar = el('button', { type: 'button', class: 'jp-fila__botao jp-fila__rodar' }, 'Rodar agora');
      rodar.disabled = f.rodando || f.pendurado;
      if (f.rodando) rodar.title = 'A fila já está rodando.';
      else if (f.pendurado) rodar.title = 'Um download passou do tempo: a fila só volta quando ele terminar ou o servidor reiniciar.';
      else rodar.title = 'Começa uma rodada já, mesmo com a fila desligada ou fora do horário.';
      rodar.addEventListener('click', async () => {
        rodar.disabled = true;
        avisoConfig = null;
        try {
          const r = (await acao('fila-rodar-agora')) || {};
          if (r.jaRodando) avisoConfig = { tipo: 'erro', texto: 'A fila já está rodando.' };
          else if (r.pendurado) avisoConfig = { tipo: 'erro', texto: 'Um download passou do tempo: a fila só volta quando ele terminar ou o servidor reiniciar.' };
          else if (r.desligando) avisoConfig = { tipo: 'erro', texto: 'O servidor está desligando: tente de novo quando ele voltar.' };
        } catch (err) {
          avisoConfig = { tipo: 'erro', texto: 'Não foi possível pedir: ' + err.message };
        }
        await ler();
      });
      acoes.append(rodar, ' ');
    }
    if (pode && f.rodando) {
      const parar = el('button', { type: 'button', class: 'jp-fila__botao jp-fila__parar', title: 'Para depois do modelo em andamento.' }, 'Parar rodada');
      parar.addEventListener('click', async () => {
        parar.disabled = true;
        try {
          const r = (await acao('fila-parar')) || {};
          avisoConfig = r.semRodada ? { tipo: 'erro', texto: 'Não há rodada em andamento.' } : { tipo: 'ok', texto: 'Pedido enviado: a rodada para depois do modelo em andamento.' };
          apagarConfig();
        } catch (err) {
          avisoConfig = { tipo: 'erro', texto: 'Não foi possível parar: ' + err.message };
        }
        await ler();
      });
      acoes.append(parar, ' ');
    }
    if (pode) {
      const botao = el('button', { type: 'button', class: 'jp-fila__botao jp-fila__salvar' }, 'Salvar');
      botao.addEventListener('click', async () => {
        const v = { ligada: ligada.checked, intervaloMin: Number(intervalo.value), soHorario: soHorario.checked, inicio: inicio.value, fim: fim.value, organizar: organizar.checked };
        // As recusas do servidor que dá para ver daqui, com as mesmas frases dele.
        if (v.soHorario && (!v.inicio || !v.fim)) avisoConfig = { tipo: 'erro', texto: 'O horário precisa estar no formato HH:MM (de 00:00 a 23:59).' };
        else if (v.soHorario && v.inicio === v.fim) avisoConfig = { tipo: 'erro', texto: 'O início e o fim do horário não podem ser iguais.' };
        else {
          avisoConfig = await salvar('fila-salvar-config', { ligada: v.ligada, intervaloMin: v.intervaloMin, janela: v.soHorario ? { inicio: v.inicio, fim: v.fim } : null, fuso: FUSO, organizar: v.organizar }, botao, 'Salvo.');
          if (avisoConfig.tipo === 'ok') rasc = null;
          apagarConfig();
        }
        if (avisoConfig.tipo === 'erro') rasc = v;      // o que não foi salvo continua na tela
        desenhar(true);
      });
      acoes.append(botao, ' ', lembrete, ' ');
    }
    if (avisoConfig) acoes.append(aviso(avisoConfig, 'jp-fila__aviso'));
    if (acoes.childNodes.length) bloco.append(acoes);
    if (!pode) bloco.append(el('p', { class: 'jp-meta' }, 'Só um administrador muda as configurações da fila.'));
    return bloco;
  }

  // ---- Listas (modo 'modulo', só admin) ---------------------------------------------------------
  // Uma linha da lista de coleções serve? Mesma regra do servidor (parseListLink, parte do
  // MakerWorld): coleção (makerworld.com/en/collections/123) ou designer (makerworld.com/en/@nome).
  // Importa conferir aqui: um link que o servidor não reconhece derruba a rodada inteira.
  // Depois do link pode vir "-> Nome": a coleção da biblioteca que recebe os modelos (parseCollectionLine).
  function linkDeLista(linha) {
    const seta = /^(\S+?)\s*->\s*(.*\S)\s*$/.exec(linha);
    if (seta && seta[2].length > 120) return false;     // MAX_NAME das coleções (src/core/collections.js)
    // Sobrou espaço ou seta: "link ->" sem nome ou seta escrita de outro jeito. O servidor ignoraria o destino calado.
    if (/\s|->|→/.test((seta ? seta[1] : linha).trim())) return false;
    let t = (seta ? seta[1] : linha).trim().replace(/[)\]>.,;'"]+$/, '');
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(t)) t = 'https://' + t;
    let u;
    try { u = new URL(t); } catch (_) { return false; }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
    if (!/^(?:www\.)?makerworld\.com$/.test(u.hostname.toLowerCase())) return false;
    const caminho = u.pathname.replace(/\/+$/, '');
    const idioma = '(?:/[a-z]{2}(?:-[a-z]{2})?)?';
    return new RegExp(`^${idioma}/collections/\\d+`, 'i').test(caminho) || new RegExp(`^${idioma}/@[A-Za-z0-9_.-]{1,64}(?:/[^/]*)?$`, 'i').test(caminho);
  }
  // Linhas que contam: sem as vazias e sem as que começam com # (comentário), como o servidor faz.
  const linhasDe = (texto) => texto.split('\n').map((l, i) => ({ texto: l.trim(), n: i + 1 })).filter((l) => l.texto && !l.texto.startsWith('#'));

  function blocoListas() {
    const l = fila.listas;
    const salvo = {
      colecoes: l.colecoes.join('\n'),
      ignorar: l.ignorar.map((i) => i.link + (i.comentario ? '  ' + i.comentario : '')).join('\n')
    };
    const t = rascListas || salvo;
    const lembrete = naoSalvo('jp-fila__nao-salvo-listas', !!rascListas);
    const colecoes = el('textarea', { id: 'jp-fila-colecoes', rows: '6', spellcheck: 'false', wrap: 'off' });
    colecoes.value = t.colecoes;
    const ignorar = el('textarea', { id: 'jp-fila-ignorar', rows: '4', spellcheck: 'false', wrap: 'off' });
    ignorar.value = t.ignorar;
    const mexeu = () => {
      rascListas = colecoes.value === salvo.colecoes && ignorar.value === salvo.ignorar ? null : { colecoes: colecoes.value, ignorar: ignorar.value };
      lembrete.hidden = !rascListas;                    // na hora, sem redesenhar (o cursor fica onde está)
      avisoListas = null;
    };
    colecoes.addEventListener('input', mexeu);
    ignorar.addEventListener('input', mexeu);

    const botao = el('button', { type: 'button', class: 'jp-fila__botao jp-fila__salvar-listas' }, 'Salvar listas');
    botao.addEventListener('click', async () => {
      const errada = linhasDe(colecoes.value).find((linha) => !linkDeLista(linha.texto));
      if (errada) {
        avisoListas = { tipo: 'erro', texto: `Linha ${errada.n} das coleções não é um link de coleção nem de designer do MakerWorld (com ou sem "-> Nome da coleção", até 120 letras): ${errada.texto}` };
        rascListas = { colecoes: colecoes.value, ignorar: ignorar.value };
      } else {
        const dados = {
          colecoes: linhasDe(colecoes.value).map((linha) => linha.texto),
          // 1º pedaço da linha = o link; o resto = comentário
          ignorar: linhasDe(ignorar.value).map((linha) => { const m = /^(\S+)\s*(.*)$/.exec(linha.texto); return { link: m[1], comentario: m[2] }; })
        };
        avisoListas = await salvar('fila-salvar-listas', dados, botao, 'Listas salvas. Valem a partir da próxima rodada.');
        rascListas = avisoListas.tipo === 'ok' ? null : { colecoes: colecoes.value, ignorar: ignorar.value };
        apagarListas();
      }
      desenhar(true);
    });

    const stl = l.soStl || [];
    const bloco = el('details', { class: 'jp-fila__listas' },
      el('summary', {}, 'Listas'),
      el('label', { for: 'jp-fila-colecoes' }, 'Coleções da fila (uma por linha, na ordem; linhas que começam com # são ignoradas e não são guardadas). Para juntar numa coleção sua, ponha o nome depois do link: link -> Nome da coleção (vale com "Colocar os modelos na coleção" ligado)'), colecoes,
      el('label', { for: 'jp-fila-ignorar' }, 'Não completar (um link por linha; o resto da linha é comentário)'), ignorar,
      el('p', { class: 'jp-fila__acoes' }, botao, ' ', lembrete, ' ', aviso(avisoListas, 'jp-fila__aviso-listas')),
      // Só a contagem: os links que ainda faltam baixar à mão já aparecem na lista abaixo das coleções.
      el('p', { class: 'jp-meta' }, stl.length ? `Só STL: ${stl.length} anotados (a fila não tenta baixar de novo; os que ainda faltam aparecem abaixo das coleções).` : 'Só STL: nenhum (a fila anota sozinha os modelos sem perfil de impressão).'));
    bloco.open = listasAbertas;
    bloco.addEventListener('toggle', () => { listasAbertas = bloco.open; });
    return bloco;
  }

  // (Só no modo 'arquivo', servidor sem o módulo; na fila embutida o botão fica no bloco de Configurações.)
  // Botão "Rodar fila agora": a ação fila-rodar-agora deixa um arquivo de pedido
  // e a fila externa roda. Apagado com a fila ativa (ela só escreve de
  // tempos em tempos: 15 min sem notícia = parou) e até a rodada pedida começar. A trava .fila.lock
  // garante que nunca rodam duas.
  function botaoRodar(e) {
    const p = pt();
    const ativa = ['baixando', 'conferindo'].includes(e.situacao) && Date.now() / 1000 - e.quando < 15 * 60;
    const aguardando = Date.now() - pedidoEm < 2 * MINUTO && (e.inicio + 1) * 1000 < pedidoEm; // inicio vem em segundos inteiros
    const botao = el('button', { type: 'button', class: 'jp-fila__rodar' },
      aguardando ? (p ? 'Pedido enviado, começando…' : 'Requested, starting…') : (p ? 'Rodar fila agora' : 'Run queue now'));
    botao.disabled = ativa || aguardando;
    if (ativa) botao.title = p ? 'A fila já está rodando.' : 'The queue is already running.';
    botao.addEventListener('click', async () => {
      botao.disabled = true;
      erroPedido = '';
      try {
        const r = await fetch('/api/actions/fila-rodar-agora', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: '{"args":[]}' });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        pedidoEm = Date.now();
        setTimeout(ler, 8000);
        setTimeout(ler, 30000);
      } catch (err) {
        erroPedido = (p ? 'Não foi possível pedir: ' : 'Could not request: ') + err.message;
      }
      desenhar();
    });
    const linha = el('p', { class: 'jp-fila__acoes' }, botao);
    if (erroPedido) linha.append(' ', el('span', { class: 'jp-meta' }, erroPedido));
    return linha;
  }

  function stlTexto(linha) {
    const n = (linha && linha.so_stl && linha.so_stl.length) || 0;
    return n ? (pt() ? ` · ${n} só STL` : ` · ${n} STL only`) : '';
  }

  // forcar = redesenhar mesmo com a pessoa num campo do quadro (depois de um clique em Salvar).
  function desenhar(forcar) {
    const home = document.querySelector('.jp-home');
    const atual = document.getElementById(ID);
    const pagina = !!home && naFila();
    // A classe esconde o resto do Início (CSS abaixo) e apaga o destaque do item "Início" no menu.
    // (o script roda no <head>: no começo da página o <body> ainda não existe)
    if (document.body) document.body.classList.toggle('jp-fila-pagina', pagina);
    marcarMenu();
    // Fora da página da fila (inclusive no Início normal) o quadro não aparece.
    // Saiu da página da fila: o que foi mexido e não salvo é descartado (voltar mostra o que vale).
    if (!naFila()) { rasc = rascListas = avisoConfig = avisoListas = null; pendente = false; }
    if (!pagina) { if (atual) atual.remove(); return; }
    // Quem está digitando (hora, lista, caixa de escolha aberta) não perde o cursor por causa de
    // uma releitura, e um clique começado não é engolido pela troca do quadro: o desenho novo fica
    // pendente e é feito quando o campo perde o foco ou o botão do mouse solta (vigias no fim). As
    // caixas de marcar não seguram nada: com elas a tela continua acompanhando a fila.
    const foco = document.activeElement;
    const noQuadro = !!(atual && foco && atual.contains(foco));
    const digitando = noQuadro && (foco.tagName === 'TEXTAREA' || foco.tagName === 'SELECT' || (foco.tagName === 'INPUT' && foco.type === 'time'));
    if (forcar !== true && atual && (digitando || (apertado && Date.now() - apertado < 3000))) { pendente = true; return; }   // (um aperto sem soltura conhecida vale 3 s)
    pendente = false;
    const idFoco = noQuadro ? foco.id : '';             // a caixa de marcar com foco continua com ele no quadro novo
    const titulo = pt() ? 'Fila de backup do MakerWorld' : 'MakerWorld backup queue';
    // Sem o estado.js (fila nunca rodou, pasta não existe, ou a 1ª leitura ainda não voltou), a
    // página não fica em branco: o quadro diz que não há dados.
    // Sem modo ainda = a ação fila-estado não respondeu (nem 404): servidor subindo ou fora.
    const corpo = modo === 'modulo' ? conteudo(estado || {}) : estado ? conteudo(estado)
      : modo === '' ? el('div', { class: 'jp-fila__corpo' }, el('p', { class: 'jp-meta jp-fila__sem-resposta' }, falhas ? 'Sem resposta do servidor. Tentando de novo em instantes.' : 'Lendo a fila…'))
      : el('div', { class: 'jp-fila__corpo' }, el('p', { class: 'jp-meta' }, pt() ? 'Ainda sem notícias da fila (o arquivo de estado dela não foi encontrado).' : 'No news from the queue yet (its state file was not found).'));
    const quadro = el('section', { id: ID, class: 'jp-card jp-home__panel jp-fila', 'data-no-i18n': '', 'data-idioma': pt() ? 'pt' : 'en', 'data-quando': String(estado ? estado.quando : 0) },
      el('header', { class: 'jp-card__header' }, el('h2', { class: 'jp-panel-title' }, titulo)),
      corpo);
    if (atual) atual.remove();
    home.prepend(quadro);               // no topo da página (o resto do Início fica escondido)
    if (idFoco) { const mesmo = document.getElementById(idFoco); if (mesmo) mesmo.focus(); }
  }

  // ---- Item "Fila" no menu lateral ------------------------------------------------------------
  // O menu é do React (shell/Sidebar.tsx). O item é um <li> nosso com as mesmas classes dos dele
  // (jp-nav__item / jp-nav__row / jp-nav__label), então pega o mesmo visual, inclusive o menu
  // recolhido só com ícones (o title vira a dica). Fica logo depois do 1º item, que é o Início
  // (shell/nav.ts). Se o React redesenhar a lista e o item sumir ou sair do lugar, o vigia
  // (MutationObserver no fim) o põe de volta.
  // Ícone: "cloud-download" do Lucide, o mesmo pacote de ícones do autor, em SVG direto.
  const ICONE = '<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 13v8l-4-4"/><path d="m12 21 4-4"/><path d="M4.393 15.269A7 7 0 1 1 15.71 8h1.79a4.5 4.5 0 0 1 2.436 8.284"/></svg>';

  function menu() {
    const lista = document.querySelector('#jp-sidebar ul.jp-nav__list');
    if (!lista) return;
    // O Início = o 1º item que não é o nosso (sem ele, a lista ainda não foi desenhada).
    const inicio = [...lista.children].find((li) => li.id !== ID_MENU);
    if (!inicio) return;
    let item = document.getElementById(ID_MENU);
    // Já está no lugar certo (logo depois do Início) e no idioma certo: nada a fazer. Esta saída
    // rápida importa: o vigia chama menu() a cada mudança da página.
    if (item && item.previousElementSibling === inicio && item.dataset.idioma === (pt() ? 'pt' : 'en')) return;
    if (item) item.remove();
    // "Fila de backup": a Fila do autor (a de impressão) fica no mesmo menu.
    const texto = pt() ? 'Fila de backup' : 'Backup queue';
    const botao = el('button', { type: 'button', class: 'jp-nav__row', title: texto });
    botao.innerHTML = ICONE;
    botao.append(el('span', { class: 'jp-nav__label' }, el('span', {}, texto)));
    botao.addEventListener('click', () => {
      location.hash = '#/fila';
      // No celular o menu é uma gaveta; o app só a fecha quando a página muda, e para ele #/fila
      // continua sendo o Início. Clicar no fundo escuro é o mesmo que o usuário faria.
      if (document.body.classList.contains('jp-nav-open')) document.querySelector('.jp-nav-backdrop')?.click();
    });
    item = el('li', { id: ID_MENU, class: 'jp-nav__item', 'data-no-i18n': '', 'data-idioma': pt() ? 'pt' : 'en' }, botao);
    inicio.after(item);
    marcarMenu();
  }

  // Destaque do item "Fila" (as classes is-active do autor dão a cor de item ativo).
  function marcarMenu() {
    const item = document.getElementById(ID_MENU);
    if (!item) return;
    const ativo = naFila();
    item.classList.toggle('is-active', ativo);
    item.firstElementChild.classList.toggle('is-active', ativo);
    if (ativo) item.firstElementChild.setAttribute('aria-current', 'page');
    else item.firstElementChild.removeAttribute('aria-current');
  }

  const estilo = document.createElement('style');
  estilo.textContent = '#jp-fila-backup{margin-bottom:16px}'
    + '#jp-fila-backup .jp-fila__corpo{padding:0 16px 12px}'
    + '#jp-fila-backup .jp-fila__situacao{margin:4px 0 8px;font-weight:600}'
    + '#jp-fila-backup .jp-fila__tabela{width:100%;border-collapse:collapse;margin:4px 0 8px}'
    + '#jp-fila-backup .jp-fila__tabela td{padding:3px 0;border-bottom:1px solid rgba(127,127,127,.15)}'
    + '#jp-fila-backup .jp-fila__num{text-align:right;white-space:nowrap;padding-left:12px}'
    + '#jp-fila-backup .jp-fila__falta td,#jp-fila-backup .jp-fila__falta a{color:#ff3b3b}'
    + '#jp-fila-backup .jp-fila__erro{white-space:normal}#jp-fila-backup .jp-fila__tabela a{overflow-wrap:anywhere}'   // o motivo de uma coleção não lida e o link dela quebram linha no celular
    + '#jp-fila-backup .jp-fila__rodar{width:auto;display:inline-block;padding:6px 12px;border-radius:8px;border:1px solid rgba(127,127,127,.4);background:transparent;color:inherit;font:inherit;font-weight:600;cursor:pointer}'
    + '#jp-fila-backup .jp-fila__rodar:disabled{opacity:.55;cursor:default}'
    + '#jp-fila-backup .jp-fila__stl{margin:4px 0 8px;padding-left:20px}'
    // Bloco de Configurações e Listas (fila embutida no servidor).
    + '#jp-fila-backup .jp-fila__config,#jp-fila-backup .jp-fila__listas{margin:8px 0 12px;padding:10px 12px;border:1px solid rgba(127,127,127,.3);border-radius:10px}'
    + '#jp-fila-backup .jp-fila__subtitulo{margin:0 0 8px;font-size:1em;font-weight:700}'
    + '#jp-fila-backup .jp-fila__campo{display:flex;flex-wrap:wrap;align-items:center;gap:4px 12px;margin:0 0 8px}'
    + '#jp-fila-backup .jp-fila__campo label{font-weight:600;white-space:nowrap}'
    + '#jp-fila-backup .jp-fila__campo label.jp-fila__longo{white-space:normal}'
    + '#jp-fila-backup .jp-fila__campo .jp-meta{flex:1 1 240px;min-width:0}'
    + '#jp-fila-backup .jp-fila__horas{white-space:nowrap}'
    + '#jp-fila-backup .jp-fila__config select,#jp-fila-backup .jp-fila__config input[type=time]{width:auto;display:inline-block;padding:3px 6px;border-radius:6px;border:1px solid rgba(127,127,127,.4);background:transparent;color:inherit;font:inherit}'
    + '#jp-fila-backup .jp-fila__config select option{color:#111;background:#fff}'
    + '#jp-fila-backup .jp-fila__config input[type=checkbox]{width:auto;display:inline-block;margin:0 4px 0 0;vertical-align:middle}'
    + '#jp-fila-backup .jp-fila__config :disabled{opacity:.55}'
    + '#jp-fila-backup .jp-fila__proxima{margin:0 0 8px}'
    + '#jp-fila-backup .jp-fila__acoes{margin:0;display:flex;flex-wrap:wrap;align-items:center;gap:8px}'
    + '#jp-fila-backup .jp-fila__botao{width:auto;display:inline-block;padding:6px 12px;border-radius:8px;border:1px solid rgba(127,127,127,.4);background:transparent;color:inherit;font:inherit;font-weight:600;cursor:pointer}'
    + '#jp-fila-backup .jp-fila__botao:disabled{opacity:.55;cursor:default}'
    + '#jp-fila-backup .jp-fila__msg{flex:1 1 200px;min-width:0;overflow-wrap:anywhere}'
    + '#jp-fila-backup .jp-fila__msg[data-tipo=erro]{color:#ff3b3b}'
    + '#jp-fila-backup .jp-fila__msg[hidden]{display:none}'
    + '#jp-fila-backup .jp-fila__nao-salvo{flex:0 1 auto;font-weight:600}'
    + '#jp-fila-backup .jp-fila__sem-resposta{margin:4px 0 8px;font-weight:600}'
    + '#jp-fila-backup .jp-fila__corpo>.jp-fila__sem-resposta:not(.jp-meta){color:#ff3b3b}'
    + '#jp-fila-backup .jp-fila__listas summary{cursor:pointer;font-weight:700}'
    + '#jp-fila-backup .jp-fila__listas label{display:block;margin:10px 0 4px;font-weight:600}'
    + '#jp-fila-backup .jp-fila__listas textarea{display:block;width:100%;box-sizing:border-box;padding:6px 8px;border-radius:6px;border:1px solid rgba(127,127,127,.4);background:transparent;color:inherit;font:12px/1.4 ui-monospace,monospace;resize:vertical}'
    + '#jp-fila-backup .jp-fila__listas .jp-fila__acoes{margin:8px 0}'
    // Página da fila (#/fila): do Início do autor só fica o nosso quadro.
    + 'body.jp-fila-pagina .jp-home>:not(#jp-fila-backup){display:none!important}'
    // Para o app, #/fila é o Início, então o item "Início" vem marcado como ativo: tirar a cor de
    // ativo dele (sem mexer no hover) enquanto a página da fila está aberta.
    + 'body.jp-fila-pagina #jp-sidebar .jp-nav__item.is-active:not(#jp-fila-nav):not(:hover){background:transparent;color:inherit}'
    + 'body.jp-fila-pagina #jp-sidebar .jp-nav__item.is-active:not(#jp-fila-nav) .jp-nav__row{font-weight:500}';
  document.head.appendChild(estilo);

  // O Início e o menu são desenhados pelo React depois que a página abre, e o Início some ao
  // trocar de tela: pôr o item do menu e o quadro quando eles aparecem (sem reler o arquivo a cada
  // mudança da página) e trocar o idioma.
  new MutationObserver(() => {
    menu();
    const home = document.querySelector('.jp-home');
    const atual = document.getElementById(ID);
    if (!home) { if (atual) atual.remove(); if (document.body) document.body.classList.remove('jp-fila-pagina'); return; }
    if (!estado && Date.now() - lidoEm > MINUTO) ler();
    const deveTer = naFila();
    // Desenhar de novo quando: falta o quadro na página da fila, sobrou quadro fora dela, ele não
    // está mais no topo (o React pôs algo antes) ou o idioma mudou.
    if (deveTer !== !!atual || (atual && (home.firstElementChild !== atual || atual.dataset.idioma !== (pt() ? 'pt' : 'en')))) desenhar();
  }).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['lang'] });
  // Ir e voltar entre o Início e a Fila não muda nada que o React desenhe (para ele é a mesma
  // página): só o endereço muda.
  window.addEventListener('hashchange', desenhar);
  // Redesenho adiado (ver desenhar): feito quando o campo perde o foco ou o clique termina. O
  // pequeno atraso deixa o clique chegar ao botão antes de o quadro ser trocado.
  const retomar = () => setTimeout(() => { if (pendente) desenhar(); }, 50);
  document.addEventListener('pointerdown', (ev) => { const q = document.getElementById(ID); apertado = q && q.contains(ev.target) ? Date.now() : 0; }, true);
  for (const tipo of ['pointerup', 'pointercancel']) document.addEventListener(tipo, () => { apertado = 0; retomar(); }, true);
  document.addEventListener('focusout', retomar, true);
  setInterval(() => { if (naFila() && document.querySelector('.jp-home')) ler(); }, MINUTO);
  ler();
})();
