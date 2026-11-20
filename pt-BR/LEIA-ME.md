# pt-BR: camada de tradução

Esta pasta acrescenta o português do Brasil ao JusttPrint. O inglês continua sendo o idioma padrão, e só 2 linhas de ignore no `eslint.config.mjs` e no `.prettierignore` (para o lint e o formato do autor pularem esta pasta); nenhum outro arquivo do autor muda. Tudo fica aqui, por cima da imagem.

## O que tem

- `Dockerfile`: monta a imagem final a partir de uma imagem base já construída do fork (`--build-arg BASE=<imagem>`).
- `i18n/`: o dicionário (`pt-BR.js`), o tradutor (`translator.js`, `i18n.js`, `i18n.css`) e os scripts de página que o fork acrescenta (fila de backup, copiar tags, coleção como pasta, exemplos de busca, trava do "Apagar todos os modelos", cache de respostas, etiquetas nas pastas, suporte ao Cults e o aviso da janela Adicionar links).
- `interface/cults.js`: roda na montagem da imagem e acrescenta o Cults à interface já compilada.

## Como a imagem é montada

1. A base é construída com o `docker/Dockerfile` do autor.
2. O `Dockerfile` desta pasta copia `i18n/` para `src/web/public/i18n/`, põe 14 linhas (1 comentário, 12 scripts e 1 link) no `index.html` (logo depois de `color-scheme.js`) e aplica `interface/cults.js` no `web-build`.

Se o autor mudar o `index.html` ou o trecho que o `cults.js` troca, a montagem **falha** de propósito, em vez de publicar uma página sem tradução.

## Cuidados

- Corrigir ou acrescentar uma tradução: só em `i18n/pt-BR.js` (a chave é o texto em inglês, exatamente como aparece na tela).
- Alguns scripts só funcionam com o servidor do fork (busca por coleção, contador de cache, suporte ao Cults, fila embutida). Num servidor sem essas mudanças eles não fazem nada ou voltam ao modo simples.
- As opções das listas com valores da biblioteca (tags, títulos, autores: `USER_VALUE_LISTS` em `i18n/i18n.js`) não são traduzidas: são dados do usuário. Só a primeira escolha da lista ("All Tags", "No change", "None") é.

## Testes

- `testes/listas-do-usuario.js`: as opções das listas de tags, títulos e autores não passam pelo tradutor. Sem servidor: `CHROME_PATH=/caminho/do/chrome node pt-BR/testes/listas-do-usuario.js` (precisa do `node_modules` da raiz, com o Playwright).
