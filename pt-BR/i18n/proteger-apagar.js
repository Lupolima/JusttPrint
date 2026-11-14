// Trava do "Apagar todos os modelos" (Configurações → Biblioteca).
//
// No app do autor bastam dois cliques (abrir a janela e confirmar) para tirar da biblioteca
// todos os modelos, com tags, coleções e histórico de impressão (os arquivos no disco ficam).
// Aqui o botão vermelho da janela só funciona depois de digitar APAGAR (DELETE em inglês) no
// campo que este script põe nela. Evita apagar tudo por um clique sem querer.
// O clique é barrado na fase de captura, antes de chegar ao React; o campo se esvazia a cada
// vez que a janela fecha. Só a tela é travada: a ação purge-models da API continua igual.
// Fica fora do código do autor, como a tradução: o index.html só ganha uma linha <script>.
(function () {
  'use strict';

  // A janela escondida das miniaturas não tem tela.
  if (new URLSearchParams(location.search).get('pv-thumbnail-worker') === '1') return;

  const pt = () => document.documentElement.lang === 'pt-BR';
  const palavra = () => (pt() ? 'APAGAR' : 'DELETE');
  const liberado = (campo) => campo.value.trim().toUpperCase() === palavra();

  // Aparência de botão desligado sem mexer no `disabled`, que é do React (ele o liga enquanto apaga).
  const estilo = document.createElement('style');
  estilo.textContent = '#confirm-purge-button[data-travado]{opacity:.45;cursor:not-allowed}'
    + '#jp-trava-apagar{display:block;margin-top:12px}'
    + '#jp-trava-apagar input{display:block;width:100%;margin-top:6px;box-sizing:border-box}';
  document.head.appendChild(estilo);

  // Põe o campo na janela (uma vez) e acerta o texto ao idioma da página.
  function montar() {
    const janela = document.getElementById('purge-models-dialog');
    const botao = document.getElementById('confirm-purge-button');
    if (!janela || !botao) return;
    let caixa = document.getElementById('jp-trava-apagar');
    if (!caixa) {
      caixa = document.createElement('label');
      caixa.id = 'jp-trava-apagar';
      caixa.setAttribute('data-no-i18n', '');           // o texto já vem no idioma certo
      caixa.append(document.createElement('span'), document.createElement('input'));
      const campo = caixa.querySelector('input');
      campo.type = 'text';
      campo.className = 'jp-input';                    // o mesmo campo das outras janelas do app
      campo.autocomplete = 'off';
      campo.spellcheck = false;
      campo.addEventListener('input', () => travar(campo));
      // o rodapé com os botões é o último bloco da janela: o campo entra logo antes dele
      botao.parentElement.before(caixa);
      janela.addEventListener('close', () => { campo.value = ''; travar(campo); });
    }
    const idioma = pt() ? 'pt' : 'en';
    if (caixa.dataset.idioma !== idioma) {
      caixa.dataset.idioma = idioma;
      caixa.querySelector('span').textContent = pt()
        ? 'Para confirmar, digite APAGAR:'
        : 'To confirm, type DELETE:';
    }
    travar(caixa.querySelector('input'));
  }

  function travar(campo) {
    const botao = document.getElementById('confirm-purge-button');
    if (!botao) return;
    if (liberado(campo)) botao.removeAttribute('data-travado');
    else if (!botao.hasAttribute('data-travado')) botao.setAttribute('data-travado', '');
  }

  // Clique (ou Enter/espaço no botão, que viram clique) sem a palavra: não chega ao app.
  document.addEventListener('click', (e) => {
    const botao = e.target instanceof Element && e.target.closest('#confirm-purge-button');
    if (!botao) return;
    const campo = document.querySelector('#jp-trava-apagar input');
    if (campo && liberado(campo)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (campo) campo.focus();
  }, true);

  // A janela é desenhada pelo React depois que a página abre: esperar por ela e pela troca de idioma.
  new MutationObserver(montar).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['lang'] });
  montar();
})();
