// Núcleo de tradução compartilhado entre o processo principal (main) e a tela (renderer).
// Recebe um dicionário { 'texto em inglês': 'tradução' } e devolve translate(texto),
// que retorna a tradução ou null quando o texto não está no dicionário.
(function (root) {
  'use strict';

  const norm = (s) => String(s).replace(/\s+/g, ' ').trim();
  const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const PLACEHOLDER = /\{(\d+)\}/g;
  // {#0} na CHAVE (só escrito à mão): o pedaço só aceita número. Com isso um modelo
  // de poucas letras fixas ("Nov {#0}", "{#0} due") fica seguro; sem ele, "{0} new {1}"
  // casaria com "Enter new name for…". Na tradução usa-se {0}.
  const ANY_MARK = /\{#?(\d+)\}/g;
  const PLURAL = /\{(\d+)\|([^|{}]*)\|([^{}]*)\}/g;
  const CACHE_LIMIT = 20000;

  function createTranslator(dict) {
    const exact = new Map();
    const patterns = [];

    for (const [en, pt] of Object.entries(dict || {})) {
      if (typeof pt !== 'string' || en === pt) continue;
      if (!/\{#?\d+\}/.test(en)) {
        exact.set(norm(en), pt);
        continue;
      }
      const numeric = /\{#\d+\}/.test(en);
      // Modelos com {0}, {1}...: só entram se tiverem texto fixo suficiente
      // para não casar com qualquer coisa ("{0} {1}", "HTTP {0}" ficam de fora).
      const literal = en.replace(ANY_MARK, ' ');
      if ((literal.match(/[A-Za-z]/g) || []).length < (numeric ? 2 : 4)) continue;
      const key = norm(en);
      const order = [];
      let src = '^';
      let last = 0;
      const literalRe = (s) => escapeRe(s).replace(/ /g, '\\s+');
      // Plural de uma palavra só ("{0} model{1}", "{0} day{1}"): ali o {0} é sempre uma
      // quantidade. Se aceitasse qualquer texto, "Newest model" casaria e viraria
      // "Newest modelo" (visto no JusttPrint). Então o pedaço só aceita número.
      // (Só com o plural colado: em "Rename {0}" ou "Type: {0}" o {0} é um nome.)
      const umaPalavra = !/\s/.test(literal.trim()) && /[A-Za-z]\{\d+\}/.test(key);
      key.replace(ANY_MARK, (m, n, offset) => {
        src += literalRe(key.slice(last, offset));
        const prev = key[offset - 1];
        // "model{1}" é o "s" do plural em inglês: captura só "s" ou "es".
        src += m[1] === '#' ? '([\\d.,]+)'
          : prev && /[A-Za-z]/.test(prev) ? '((?:e?s)?)' : (umaPalavra ? '([\\d.,]+)' : '(.*?)');
        order.push(n);
        last = offset + m.length;
        return m;
      });
      src += literalRe(key.slice(last)) + '$';
      // Trecho fixo mais longo: teste rápido antes de rodar a expressão regular.
      // Corta a CHAVE nos marcadores (não o `literal`, onde eles já viraram espaço): com o
      // marcador colado em pontuação, como em "({0})" ou "“{0}”", a âncora levava o espaço
      // junto e nunca aparecia no texto. 95 modelos ficavam mortos assim.
      const anchor = key.split(/\{#?\d+\}/).map((s) => s.trim())
        .sort((a, b) => b.length - a.length)[0] || '';
      // Chave com várias frases ("Added {0} ({1}). Give them…") ou com " · " ("{0} models · {1}
      // printed"): tentada antes de cortar o texto em pedaços.
      const multi = /[.!?]\s+\S/.test(key) || key.includes(' · ');
      patterns.push({ re: new RegExp(src, 's'), order, pt, anchor, weight: literal.length, multi });
    }
    patterns.sort((a, b) => b.weight - a.weight);

    // Textos que já são traduções nunca são traduzidos de novo.
    const outputs = new Set(Object.values(dict || {}).map(norm));
    const cache = new Map();

    // key: texto com espaços normalizados; raw: texto original (mantém quebras
    // de linha dentro dos pedaços variáveis, como listas de arquivos).
    // depth: o pedaço variável também é traduzido ("{0} without a category" com
    // {0} = "22 models" → "22 modelos sem categoria"), até 2 níveis.
    function lookup(key, raw, depth = 0) {
      const hit = exact.get(key);
      if (hit !== undefined) return hit;
      const multi = byPattern(key, raw, depth, true);
      if (multi !== null) return multi;
      // Mensagem montada com várias frases ("Added 3 models. 84 models already in your library.
      // Stopped."): traduz frase por frase, se TODAS tiverem tradução. Sem isso um modelo
      // genérico ("Added {0}") engolia o resto e saía "3 modelos. 84 models… adicionado".
      // Barra de progresso "16 of 29 models · less than a minute left": cada lado do " · " sozinho.
      const sides = depth === 0 ? raw.split(' · ') : [];
      if (sides.length > 1) {
        const done = sides.map((side) => lookup(norm(side), side.trim(), 0));
        if (done.every((t) => t !== null)) return done.join(' · ');
      }
      // Lista de motivos separados por "; " (10.18.0: "Not added: a.md: …; b.jpg: …"): cada
      // item sozinho, no mesmo nível. Só devolve se TODOS tiverem tradução; senão segue adiante.
      const items = raw.split('; ');
      if (items.length > 1) {
        const done = items.map((item) => lookup(norm(item), item.trim(), depth));
        if (done.every((t) => t !== null)) return done.join('; ');
      }
      const parts = depth === 0 ? raw.split(/(?<=[.!?])\s+(?=[A-Z0-9(])/) : [];
      if (parts.length > 1) {
        const done = parts.map((part) => lookup(norm(part), part.trim(), 1));
        if (done.every((t) => t !== null)) return done.join(' ');
      }
      const single = byPattern(key, raw, depth, false);
      if (single !== null) return single;
      // "Prefixo: detalhe" → traduz só o prefixo (ex.: "Failed to save: disco cheio").
      const colon = key.indexOf(': ');
      if (colon > 0) {
        const head = exact.get(key.slice(0, colon + 1));
        if (head !== undefined) return head + key.slice(colon + 1);
      }
      return null;
    }

    // Os modelos com {0}: só os de várias frases (multi = true) ou só os de uma.
    function byPattern(key, raw, depth, multi) {
      for (const p of patterns) {
        if (p.multi !== multi) continue;
        if (p.anchor && !key.includes(p.anchor)) continue;
        const m = p.re.exec(raw);
        if (!m) continue;
        // {1|impressão|impressões}: singular se o marcador de plural do inglês veio
        // vazio ("1 print"), plural se veio "s" ("3 prints"). Para plurais do português
        // que não se fazem com um "s" no fim.
        const pt = p.pt.replace(PLURAL, (_, n, um, varios) => {
          const i = p.order.indexOf(n);
          return i >= 0 && m[i + 1] ? varios : um;
        });
        return pt.replace(PLACEHOLDER, (_, n) => {
          const i = p.order.indexOf(n);
          const v = i >= 0 && m[i + 1] !== undefined ? m[i + 1] : '';
          if (v.length < 2) return v;
          const inner = exact.get(norm(v));
          if (inner !== undefined) return inner;
          const deeper = depth < 2 && /[A-Za-z]{2}/.test(v) ? lookup(norm(v), v.trim(), depth + 1) : null;
          return deeper !== null ? deeper : v;
        });
      }
      return null;
    }

    function translate(text) {
      if (typeof text !== 'string') return null;
      const key = norm(text);
      if (!key || !/[A-Za-z]{2}/.test(key)) return null;
      if (outputs.has(key) && !exact.has(key)) return null;
      let out;
      const cacheKey = text.includes('\n') ? text.trim() : key;
      if (cache.has(cacheKey)) {
        out = cache.get(cacheKey);
      } else {
        out = lookup(key, text.trim());
        if (cache.size > CACHE_LIMIT) cache.clear();
        cache.set(cacheKey, out);
        if (out !== null) outputs.add(norm(out));
      }
      if (out === null) return null;
      const lead = text.match(/^\s*/)[0];
      const trail = text.match(/\s*$/)[0];
      return lead + out + trail;
    }

    // Mensagens com várias linhas (alert, confirm, caixas de diálogo):
    // tenta a mensagem inteira e, se não achar, linha por linha.
    function translateMessage(text) {
      if (typeof text !== 'string') return text;
      const whole = translate(text);
      if (whole !== null) return whole;
      if (!text.includes('\n')) return text;
      return text.split('\n').map((line) => {
        const t = translate(line);
        return t === null ? line : t;
      }).join('\n');
    }

    return { translate, translateMessage };
  }

  const api = { createTranslator };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.JusttPrintTranslator = api;
})(typeof window !== 'undefined' ? window : globalThis);
