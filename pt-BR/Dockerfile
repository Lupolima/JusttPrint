# JusttPrint em português: a imagem do fork (código do autor + as mudanças do fork) + a camada de tradução.
# Só ACRESCENTA o português: não muda arquivo do autor (só 2 linhas de ignore do lint/formato ficam fora desta pasta). Não compila nada: copia os arquivos de i18n/,
# põe 14 linhas no index.html (tradução e os botões/quadros extras: copiar-tags.js, colecao-pastas.js,
# exemplos-busca.js, proteger-apagar.js, cache-respostas.js, fila-backup.js, aviso-links.js,
# pasta-etiquetas.js, cults.js) e aplica interface/cults.js no web-build (o cults.js depende do suporte
# a links do Cults que já está no código do servidor da base).
# A base é obrigatória, sem padrão: --build-arg BASE=<imagem do fork já montada>.
ARG BASE
FROM ${BASE}
# Falha logo, com mensagem clara, se a base não for uma imagem do JusttPrint.
RUN test -f /app/src/server/index.js || { echo "ERRO: a base não tem /app/src/server/index.js (não é uma imagem do JusttPrint)"; exit 1; }
COPY i18n/ /app/src/web/public/i18n/
# As 14 linhas entram logo depois do color-scheme.js, no <head>. Se um dia o autor
# tirar essa linha, o build FALHA (grep -c abaixo) em vez de publicar a página sem
# tradução sem avisar ninguém.
RUN set -e; f=/app/src/web/public/index.html; \
    test "$(grep -c '<script src="color-scheme.js"></script>' "$f")" = 1; \
    grep -q 'i18n/i18n.js' "$f" || sed -i 's#^\( *\)<script src="color-scheme.js"></script>#&\n\1<!-- Tradução pt-BR por camada: ver i18n/i18n.js -->\n\1<script src="i18n/translator.js"></script>\n\1<script src="i18n/pt-BR.js"></script>\n\1<script src="i18n/i18n.js"></script>\n\1<script src="i18n/copiar-tags.js"></script>\n\1<script src="i18n/colecao-pastas.js"></script>\n\1<script src="i18n/exemplos-busca.js"></script>\n\1<script src="i18n/proteger-apagar.js"></script>\n\1<script src="i18n/cache-respostas.js"></script>\n\1<script src="i18n/fila-backup.js"></script>\n\1<script src="i18n/aviso-links.js"></script>\n\1<script src="i18n/pasta-etiquetas.js"></script>\n\1<script src="i18n/cults.js"></script>\n\1<link rel="stylesheet" href="i18n/i18n.css">#' "$f"; \
    test "$(grep -c 'i18n/' "$f")" = 14
# Cults na interface compilada (com o suporte do servidor a links do Cults): acrescenta o Cults à lista de
# sites do painel de detalhes e dá nomes novos aos .js, para o navegador não usar a cópia velha
# (ver interface/cults.js). Se o autor mudar o trecho, o build FALHA.
COPY interface/ /tmp/interface/
RUN node /tmp/interface/cults.js /app/web-build && rm -rf /tmp/interface
# Plugin do OrcaSlicer em português: troca só o texto que aparece na tela, no arquivo da imagem que o servidor
# serve em /api/orca/plugin.py (a versão e os nomes internos não mudam). Se o autor mudar um trecho
# traduzido, a montagem FALHA (ver plugin/orca-plugin.js).
COPY plugin/ /tmp/plugin/
RUN node /tmp/plugin/orca-plugin.js /app/orca-plugin/justtprint.py && rm -rf /tmp/plugin
