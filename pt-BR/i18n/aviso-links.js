// Aviso abaixo da caixa "Baixar os arquivos" da janela Adicionar links.
//
// A janela do autor só explica o que acontece com a caixa MARCADA. Desmarcada, os modelos entram
// só como link e a fila de backup baixa os arquivos depois, devagar, para não estourar o limite
// diário da Bambu nem cair na verificação de robô. Quem usar tem que saber disso olhando a janela.
// O texto acompanha a caixa (marcada/desmarcada) e o idioma da página.
// Fica fora do código do autor, como a tradução: o index.html só ganha uma linha <script>.
(function () {
  'use strict';

  // A janela escondida das miniaturas não tem tela.
  if (new URLSearchParams(location.search).get('pv-thumbnail-worker') === '1') return;

  const ID = 'jp-aviso-links';
  const pt = () => document.documentElement.lang === 'pt-BR';

  function texto(marcada) {
    if (pt()) {
      return marcada
        ? '⚠️ Marcada: o JusttPrint baixa todos AGORA, um atrás do outro, para a pasta Upload. Com muitos modelos a Bambu costuma pedir a verificação de robô e o limite diário de downloads acaba rápido. Para coleções, prefira deixar desmarcada.'
        : '🐢 Desmarcada: os modelos entram agora só como link (sem baixar e sem gastar o limite da Bambu). Se a fila de backup estiver ligada (página "Fila" do menu), ela baixa os arquivos deles DEPOIS, devagar, também para a pasta Upload. O andamento aparece nessa página.';
    }
    return marcada
      ? '⚠️ Ticked: JusttPrint downloads them all NOW, one after another, into the Upload folder. With many models Bambu tends to ask for the robot check and the daily download limit runs out fast. For collections, leave it unticked.'
      : '🐢 Unticked: the models come in now as links only (nothing downloaded, Bambu\'s limit untouched). If the backup queue is turned on (Backup queue page in the menu), it downloads their files LATER, slowly, into the Upload folder too. Progress shows on that page.';
  }

  function atualizar() {
    const caixa = document.getElementById('jp-links-download-toggle');
    const lugar = document.getElementById('jp-links-download');
    if (!caixa || !lugar) return;
    let aviso = document.getElementById(ID);
    if (!aviso) {
      aviso = document.createElement('p');
      aviso.id = ID;
      aviso.className = 'jp-meta';
      aviso.setAttribute('data-no-i18n', '');                       // o texto já vem no idioma certo
      aviso.style.margin = '8px 0 0';
      const rotulo = lugar.querySelector('label');
      if (rotulo) rotulo.after(aviso);
      else lugar.append(aviso);
    }
    const novo = texto(caixa.checked);
    if (aviso.textContent !== novo) aviso.textContent = novo;      // só escreve quando muda (sem laço com o observador)
  }

  // A caixa pode ser redesenhada pelo React: escutar a mudança na página inteira, não nela.
  document.addEventListener('change', (e) => { if (e.target && e.target.id === 'jp-links-download-toggle') atualizar(); });
  // A janela é desenhada pelo React quando abre: pôr o aviso quando ela aparece e trocar o idioma.
  new MutationObserver(atualizar).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['lang'] });
  atualizar();
})();
