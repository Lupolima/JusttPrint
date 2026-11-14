// Guarda no navegador as respostas de três leituras da grade.
//
// A grade do autor desenha só os cartões visíveis e monta cada um do zero quando ele volta à
// tela: o cartão pede de novo as tags (get-model-tags), a imagem (getThumbnail) e, se tem várias
// fotos, todas elas (get-all-thumbnails, 1 a 2 MB). Rolando uma biblioteca grande por 20 s foram
// milhares de pedidos de tags e centenas de carrosséis (centenas de MB); o servidor atende um
// pedido por vez e o site parava de responder. Aqui a resposta é guardada (na memória e em disco, IndexedDB) e
// servida de novo, e pedidos iguais ao mesmo tempo viram um só.
//
// Nunca serve dado velho. A referência é o contador jpCacheGeracao do servidor
// (mudança do servidor do fork): gatilhos do banco o aumentam, na mesma transação,
// a cada mudança de imagens, tags ou caminho de um modelo, mesmo com a página fechada. Cada
// resposta vai guardada com o contador lido ANTES do pedido e só é servida enquanto o contador
// for o mesmo. Quando a página manda uma ação que muda dados ou o servidor avisa de algo pela
// conexão ao vivo, o contador é lido de novo; se não mudou (uma configuração, um aviso que não
// mexeu na grade), o que está guardado continua valendo. Sem o contador (servidor sem essa mudança), nada
// é guardado. Fica fora do código do autor: o index.html só ganha uma linha <script>.
(function () {
  'use strict';

  // A janela escondida das miniaturas não tem grade.
  if (new URLSearchParams(location.search).get('pv-thumbnail-worker') === '1') return;

  const NA_MEMORIA = { 'get-model-tags': 3000, getThumbnail: 600, 'get-all-thumbnails': 30 };   // ação → quantas guardar
  const NO_DISCO = { 'get-model-tags': 5000, getThumbnail: 2000, 'get-all-thumbnails': 80 };
  const guardadas = new Map();          // ação+argumentos → { texto, gen, nome }; a ordem do Map é a de uso
  const pedindo = new Map();            // ação+argumentos+contador → promessa do texto (pedidos iguais ao mesmo tempo)
  let genDaMemoria = null;              // contador das respostas na memória; outro contador = esvaziar
  // Contadores para conferir o efeito (console: JUSTTPRINT_CACHE).
  const contagem = { memoria: 0, disco: 0, servidor: 0, releituras: 0 };
  window.JUSTTPRINT_CACHE = contagem;

  // Mesmo critério do changesData do autor (src/web/api.ts): ações que podem mudar dados.
  const mudaDados = (nome) =>
    !/^(get|read|list|is|has|check|fetch|test|benchmark|open|download|preview|search|find|count|load|export|compute|resolve)[-A-Z]/.test(nome) &&
    !/thumbnail|^(parse|cancel|show|calculate|report|extract)-|^delete-temp-file$/.test(nome);

  const fetchOriginal = window.fetch.bind(window);
  const resposta = (texto, status = 200) => new Response(texto, { status, headers: { 'Content-Type': 'application/json' } });

  function lerContador() {
    contagem.releituras++;
    return fetchOriginal('/api/actions/get-setting', {
      method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ args: ['jpCacheGeracao'] }),
    }).then(async (r) => (r.ok ? JSON.parse((await r.text()).trim() || '{}').result || null : null)).catch(() => null);
  }

  // O contador valendo agora (promessa). Depois de um aviso, lê de novo, e a leitura começa DEPOIS
  // do aviso: uma leitura que já estava a caminho pode trazer o número de antes da mudança. Vários
  // avisos seguidos viram uma leitura só (a marcada ainda não começou: ela já vai ver todos).
  let contadorServidor = lerContador();
  let marcada = null;
  function conferirContador() {
    if (marcada) return;
    const anterior = contadorServidor;
    marcada = anterior.catch(() => null).then(() => { marcada = null; return lerContador(); });
    contadorServidor = marcada;
  }

  // O idioma da interface (cookie que o botão Idioma do i18n.js grava) entra na chave: no servidor do fork
  // o servidor devolve os títulos dos cartões em português quando o idioma é pt, e a mesma leitura
  // guardada em inglês não pode servir depois de trocar o idioma (nem o contrário).
  function idioma() {
    const m = /(?:^|;\s*)justtprint-language=([^;\s]+)/.exec(document.cookie || '');
    return m ? m[1] : 'en';
  }
  function guardar(chave, nome, texto, gen) {
    guardadas.delete(chave);
    guardadas.set(chave, { texto, gen, nome });
    let daAcao = 0;                                                     // descarta as mais antigas da mesma ação
    for (const v of guardadas.values()) if (v.nome === nome) daAcao++;
    for (const [k, v] of guardadas) {
      if (daAcao <= NA_MEMORIA[nome]) break;
      if (v.nome === nome) { guardadas.delete(k); daAcao--; }
    }
  }

  // --- Disco (IndexedDB) ---
  const pedidoIdb = (req) => new Promise((ok, falha) => { req.onsuccess = () => ok(req.result); req.onerror = () => falha(req.error); });
  const fimIdb = (tx) => new Promise((ok, falha) => { tx.oncomplete = ok; tx.onerror = tx.onabort = () => falha(tx.error); });
  const idb = (async () => {
    const req = indexedDB.open('justtprint-cache-grade', 1);
    req.onupgradeneeded = () => {
      const loja = req.result.createObjectStore('respostas', { keyPath: 'chave' });
      loja.createIndex('gen', 'gen');                                    // para apagar as de outro contador sem ler os textos
      loja.createIndex('nome_quando', ['nome', 'quando']);               // para descartar as mais antigas de cada ação
    };
    return pedidoIdb(req);
  })().catch(() => null);

  // Ao abrir: apaga do disco o que foi guardado com outro contador (só as chaves, sem ler os textos).
  Promise.all([idb, contadorServidor]).then(async ([db, gen]) => {
    if (!db || !gen) return;
    const tx = db.transaction('respostas', 'readwrite');
    const idx = tx.objectStore('respostas').index('gen');
    for (const faixa of [IDBKeyRange.upperBound(gen, true), IDBKeyRange.lowerBound(gen, true)]) {
      idx.openKeyCursor(faixa).onsuccess = (e) => { const c = e.target.result; if (c) { tx.objectStore('respostas').delete(c.primaryKey); c.continue(); } };
    }
    await fimIdb(tx);
  }).catch(() => {});

  async function doDisco(chave, gen) {
    const db = await idb;
    if (!db) return null;
    const e = await pedidoIdb(db.transaction('respostas').objectStore('respostas').get(chave)).catch(() => null);
    return e && e.gen === gen ? e : null;
  }

  let gravacoes = 0;
  async function aoDisco(chave, nome, texto, gen) {
    const db = await idb;
    if (!db) return;
    const tx = db.transaction('respostas', 'readwrite');
    tx.objectStore('respostas').put({ chave, nome, texto, gen, quando: Date.now() });
    await fimIdb(tx);
    if (++gravacoes % 50 === 0) await aparar(db);
  }

  // Descarta do disco as mais antigas de cada ação acima do limite.
  async function aparar(db) {
    for (const [nome, limite] of Object.entries(NO_DISCO)) {
      const tx = db.transaction('respostas', 'readwrite');
      const idx = tx.objectStore('respostas').index('nome_quando');
      const faixa = IDBKeyRange.bound([nome, 0], [nome, Infinity]);
      let sobra = (await pedidoIdb(idx.count(faixa))) - limite;
      if (sobra > 0) idx.openKeyCursor(faixa).onsuccess = (e) => { const c = e.target.result; if (c && sobra-- > 0) { tx.objectStore('respostas').delete(c.primaryKey); c.continue(); } };
      await fimIdb(tx);
    }
  }

  async function ler(nome, chave, entrada, opcoes) {
    const gen = await contadorServidor;                                 // o número de ANTES do pedido
    if (!gen) return fetchOriginal(entrada, opcoes);                    // servidor sem o contador: sem cache
    if (gen !== genDaMemoria) { guardadas.clear(); genDaMemoria = gen; }
    const ja = guardadas.get(chave);
    if (ja && ja.gen === gen) {
      guardadas.delete(chave); guardadas.set(chave, ja);                // passa a ser a mais recente
      contagem.memoria++;
      return resposta(ja.texto);
    }
    const voo = chave + '#' + gen;
    if (pedindo.has(voo)) { contagem.memoria++; return resposta(await pedindo.get(voo)); }
    const trabalho = (async () => {
      const e = await doDisco(chave, gen);
      if (e) {
        contagem.disco++;
        guardar(chave, nome, e.texto, gen);
        return { texto: e.texto, status: 200 };
      }
      contagem.servidor++;
      const r = await fetchOriginal(entrada, opcoes);
      const texto = await r.text();
      let erro = !r.ok;
      try { erro = erro || JSON.parse(texto.trim() || '{}').error !== undefined; } catch { erro = true; }
      if (!erro) {
        guardar(chave, nome, texto, gen);
        aoDisco(chave, nome, texto, gen).catch(() => {});
      }
      return { texto, status: r.status };
    })();
    const texto = trabalho.then((x) => x.texto);
    pedindo.set(voo, texto);
    // ao terminar, tira só o PRÓPRIO registro
    trabalho.finally(() => { if (pedindo.get(voo) === texto) pedindo.delete(voo); }).catch(() => {});
    const x = await trabalho;
    return resposta(x.texto, x.status);
  }

  // Desde a 10.15 a página junta as leituras feitas no mesmo instante num pedido só (POST /api/batch,
  // sendBatch em src/web/api.ts) e as da grade vinham todas por ali, longe do cache. Aqui o lote é
  // desmontado: cada chamada das três ações vai por ler() (memória → disco → servidor, sozinha, com a
  // mesma chave de /api/actions) e o resto segue num lote menor. A resposta volta no formato do
  // autor: uma linha JSON por chamada, { i, result } ou { i, error, status }, assim que cada uma fica
  // pronta. Sem nenhuma das três no lote, ele passa intacto.
  function lote(entrada, opcoes, corpo) {
    let chamadas;
    try { chamadas = JSON.parse(corpo).calls; } catch { return fetchOriginal(entrada, opcoes); }
    if (!Array.isArray(chamadas)) return fetchOriginal(entrada, opcoes);
    const nossas = [], resto = [];                                      // posições (i) no lote original
    chamadas.forEach((c, i) => (c && c.name in NA_MEMORIA ? nossas : resto).push(i));
    if (!nossas.length) return fetchOriginal(entrada, opcoes);
    // Sessão vencida: o mesmo que o autor faz com um 401.
    const login = () => { window.location.href = `/login?next=${encodeURIComponent(location.pathname + location.search)}`; };
    const codificar = new TextEncoder();
    let saida, fechada = false;
    const escrever = (linha) => { if (!fechada) saida.enqueue(codificar.encode(JSON.stringify(linha) + '\n')); };
    // Falha de rede (página saindo, conexão caiu): o lote inteiro falha, como no autor.
    const quebrar = (erro) => { if (!fechada) { fechada = true; saida.error(erro); } };
    // Uma das três ações, sozinha, pelo cache. Corpo igual ao do sendAction do autor ({ args }).
    const umaNossa = async (i) => {
      const { name, args } = chamadas[i];
      const corpoUma = JSON.stringify({ args: args === undefined ? [] : args });
      const r = await ler(name, name + ' ' + idioma() + ' ' + corpoUma, `/api/actions/${encodeURIComponent(name)}`,
        { method: 'POST', credentials: 'same-origin', headers: opcoes.headers, body: corpoUma });
      if (r.status === 401) login();
      let d;
      try { d = JSON.parse((await r.text()).trim() || '{}'); } catch { d = { error: `HTTP ${r.status}` }; }
      if (!r.ok || d.error !== undefined) escrever({ i, error: d.error || `HTTP ${r.status}`, status: r.status });
      else escrever({ i, result: d.result });
    };
    // O resto num lote menor; cada linha devolvida ganha de volta a posição do lote original.
    const oResto = async () => {
      if (!resto.length) return;
      const r = await fetchOriginal(entrada, { ...opcoes, body: JSON.stringify({ calls: resto.map((i) => chamadas[i]) }) });
      if (r.status === 401) login();
      if (!r.ok || !r.body) {
        const erro = `HTTP ${r.status}`;
        resto.forEach((i) => escrever({ i, error: erro, status: r.status }));
        return;
      }
      const leitor = r.body.pipeThrough(new TextDecoderStream()).getReader();
      let sobra = '';
      const linha = (t) => {
        if (!t.trim()) return;                                          // linhas vazias = manter a conexão viva
        let d; try { d = JSON.parse(t); } catch { return; }
        const i = resto[Number(d.i)];
        if (i !== undefined) escrever({ ...d, i });
      };
      for (;;) {
        const { done, value } = await leitor.read();
        if (done) break;
        sobra += value;
        let fim;
        while ((fim = sobra.indexOf('\n')) >= 0) { linha(sobra.slice(0, fim)); sobra = sobra.slice(fim + 1); }
      }
      linha(sobra);
    };
    const corrente = new ReadableStream({
      start(c) {
        saida = c;
        Promise.all([...nossas.map(umaNossa), oResto()])
          .then(() => { if (!fechada) { fechada = true; c.close(); } }, quebrar);
      },
    });
    return Promise.resolve(new Response(corrente, { status: 200, headers: { 'Content-Type': 'application/x-ndjson' } }));
  }

  window.fetch = function (entrada, opcoes) {
    const url = typeof entrada === 'string' ? entrada : entrada instanceof URL ? entrada.href : null;
    if (url && /\/api\/batch(?:[?#]|$)/.test(url) && opcoes && typeof opcoes.body === 'string') return lote(entrada, opcoes, opcoes.body);
    const m = url && url.match(/\/api\/actions\/([^/?#]+)/);
    if (!m) return fetchOriginal(entrada, opcoes);
    const nome = decodeURIComponent(m[1]);
    const corpo = opcoes && typeof opcoes.body === 'string' ? opcoes.body : null;
    if (!(nome in NA_MEMORIA) || corpo === null) {
      if (mudaDados(nome)) conferirContador();
      return fetchOriginal(entrada, opcoes);
    }
    return ler(nome, nome + ' ' + idioma() + ' ' + corpo, entrada, opcoes);
  };

  // A página avisa quando uma ação dela terminou e pode ter mudado dados (src/web/api.ts, LIBRARY_CHANGED).
  window.addEventListener('jp:library-changed', conferirContador);

  // Avisos do servidor (src/web/bridge/server.ts): { type: 'event', channel, args }. Qualquer um que
  // não seja só andamento pode vir de uma mudança: conferir o contador.
  const WSOriginal = window.WebSocket;
  window.WebSocket = class extends WSOriginal {
    constructor(...args) {
      super(...args);
      this.addEventListener('message', (e) => {
        let d; try { d = JSON.parse(String(e.data)); } catch { return; }
        if (d && d.type === 'event' && d.channel && !/progress$|^server-dialog-|^background-activity$/.test(d.channel)) conferirContador();
      });
    }
  };
})();
