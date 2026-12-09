# pt-BR: camada de tradução

Esta pasta acrescenta o português do Brasil ao JusttPrint. O inglês continua sendo o idioma padrão, e só 2 linhas de ignore no `eslint.config.mjs` e no `.prettierignore` (para o lint e o formato do autor pularem esta pasta); nenhum outro arquivo do autor muda. Tudo fica aqui, por cima da imagem.

## O que tem

- `Dockerfile`: monta a imagem final a partir de uma imagem base já construída do fork (`--build-arg BASE=<imagem>`).
- `i18n/`: o dicionário (`pt-BR.js`), o tradutor (`translator.js`, `i18n.js`, `i18n.css`) e os scripts de página que o fork acrescenta (fila de backup, copiar tags, coleção como pasta, exemplos de busca, trava do "Apagar todos os modelos", cache de respostas, etiquetas nas pastas, suporte ao Cults e o aviso da janela Adicionar links).
- `interface/cults.js`: roda na montagem da imagem e acrescenta o Cults à interface já compilada.
- `plugin/`: o plugin do OrcaSlicer em português. `orca-plugin.txt` é o dicionário (trecho original → tradução, por texto exato) e `orca-plugin.js` aplica as trocas no `orca-plugin/justtprint.py` que está DENTRO da imagem (o servidor serve esse arquivo em `/api/orca/plugin.py`). O arquivo do autor no repositório não muda.

## Como a imagem é montada

1. A base é construída com o `docker/Dockerfile` do autor.
2. O `Dockerfile` desta pasta copia `i18n/` para `src/web/public/i18n/`, põe 14 linhas (1 comentário, 12 scripts e 1 link) no `index.html` (logo depois de `color-scheme.js`) e aplica `interface/cults.js` no `web-build`. Depois traduz o plugin do OrcaSlicer (`plugin/orca-plugin.js`).

Se o autor mudar o `index.html` ou o trecho que o `cults.js` troca, a montagem **falha** de propósito, em vez de publicar uma página sem tradução. O mesmo vale para o plugin: se o autor mudar um trecho que está no dicionário, a montagem falha e o trecho é ajustado em `plugin/orca-plugin.txt`. Texto novo do autor que não está no dicionário continua em inglês (o teste `test_sem_ingles_visivel` avisa).

## Cuidados

- Corrigir ou acrescentar uma tradução: só em `i18n/pt-BR.js` (a chave é o texto em inglês, exatamente como aparece na tela).
- Alguns scripts só funcionam com o servidor do fork (busca por coleção, contador de cache, suporte ao Cults, fila embutida). Num servidor sem essas mudanças eles não fazem nada ou voltam ao modo simples.
- Plugin do OrcaSlicer: a versão (`PLUGIN_VERSION`) não muda, então quem já instalou o plugin em inglês não recebe aviso de versão nova: baixar o arquivo do servidor (`/api/orca/plugin.py`) e instalar de novo no OrcaSlicer. As citações de menu do OrcaSlicer usam os nomes do OrcaSlicer em português (ex.: Exportar arquivo de placa fatiada; Plugins, Mais opções de instalação de plugin, Instalar plugin local). Mensagens que vêm do servidor (`src/server/orca-plugin.js`) aparecem em inglês no plugin: não são traduzidas aqui.
- Acrescentar ou corrigir uma tradução do plugin: só em `plugin/orca-plugin.txt` (formato no começo do arquivo).
- As opções das listas com valores da biblioteca (tags, títulos, autores: `USER_VALUE_LISTS` em `i18n/i18n.js`) não são traduzidas: são dados do usuário. Só a primeira escolha da lista ("All Tags", "No change", "None") é.

## Testes

- `testes/test_orca_plugin_ptbr.py`: o plugin traduzido continua Python válido, só o texto muda (árvores do Python e do JavaScript da página iguais com as strings apagadas), versão e nomes internos intactos, sem inglês visível. Precisa de python3 e node, na raiz do repositório: `python3 -I -m unittest discover -s pt-BR/testes -p "test_*.py"`.

- `testes/listas-do-usuario.js`: as opções das listas de tags, títulos e autores não passam pelo tradutor. Sem servidor: `CHROME_PATH=/caminho/do/chrome node pt-BR/testes/listas-do-usuario.js` (precisa do `node_modules` da raiz, com o Playwright).
- `testes/creality-botao.js`: no painel de um modelo do Creality Cloud o botão do autor continua e o "Adicionar arquivos baixados…" nosso vem junto, com a nota (no Cults o do autor segue escondido). Sem servidor: `CHROME_PATH=/caminho/do/chrome node pt-BR/testes/creality-botao.js`.
