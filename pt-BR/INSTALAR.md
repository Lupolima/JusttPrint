# Instalar esta versão

Esta versão não tem imagem pronta no Docker Hub: você baixa o código e monta a imagem no seu computador. Precisa de [Git](https://git-scm.com/) e [Docker](https://www.docker.com/get-started) (no Windows e no Mac, o Docker Desktop) e de internet durante a montagem.

## 1. Baixar e montar

```bash
git clone -c core.autocrlf=false -b pontes https://github.com/Lupolima/JusttPrint.git
cd JusttPrint
docker build -f docker/Dockerfile -t justtprint-pontes .
docker build --build-arg BASE=justtprint-pontes -t justtprint-pt pt-BR
```

O `core.autocrlf=false` impede o Git do Windows de alterar os scripts que rodam dentro da imagem; nos outros sistemas não muda nada.

São duas montagens: a primeira faz o programa, a segunda acrescenta o português. Use sempre a imagem `justtprint-pt`.

## 2. Configurar

Crie uma pasta **fora** da pasta do código, por exemplo `justtprint`, e nela um arquivo `docker-compose.yml` com este conteúdo. Troque as duas linhas marcadas com `TROCAR`:

```yaml
services:
  justtprint:
    image: justtprint-pt
    container_name: justtprint-server
    ports:
      - "5000:5000"
    volumes:
      - ./data:/root/.config/justtprint
      - /caminho/dos/seus/modelos:/mnt/models   # TROCAR: a pasta dos modelos
    environment:
      - STL_HOME=/mnt/models
      - JUSTTPRINT_PASSWORD=escolha-uma-senha   # TROCAR: a senha de entrada
      - PUID=1000
      - PGID=1000
    restart: unless-stopped
    mem_limit: 8g
```

- No Windows, escreva a pasta dos modelos assim: `C:/Users/voce/Modelos:/mnt/models`.
- No Linux, `PUID` e `PGID` devem ser os do dono da pasta dos modelos (`id -u` e `id -g`).
- A pasta dos modelos fica sem `:ro` no fim, para o programa poder gravar os downloads nela.
- As outras opções estão no [README](../README.md#environment-variables).

## 3. Ligar

Na pasta do `docker-compose.yml`:

```bash
docker compose up -d
```

Abra `http://localhost:5000` (ou `http://<ip-do-computador>:5000` em outro aparelho) e entre com o usuário `admin` e a senha que você escolheu.

O programa abre em inglês. Para mudar, clique em **Language** na barra de cima e escolha **Português**. A escolha vale para aquele navegador.

## Trazer uma biblioteca que já existe

O GitHub só tem o programa. A biblioteca está em dois lugares: a pasta dos modelos e a pasta `data` (banco, fotos e configurações).

**Com a instalação antiga à mão:** pare o programa nela (`docker compose down`), copie a pasta `data` inteira e a pasta dos modelos para o computador novo e só então ligue o novo. Não copie o banco com o programa ligado: as últimas gravações podem se perder.

**Só com um backup do banco:** copie a pasta dos modelos, ligue o programa novo e restaure o arquivo em **Configurações → Backup**. Se a instalação antiga usava `JUSTTPRINT_THUMBNAIL_FILES=true`, as fotos não estão no backup do banco: copie também a pasta `data/data/photos` (para o mesmo lugar, com o programa parado) e use a mesma opção no `docker-compose.yml` novo.

Nos dois casos, mantenha `/mnt/models` do lado direito da linha dos modelos se era assim na instalação antiga: o banco guarda esse caminho.

O banco e os backups podem conter os logins dos sites de modelos. Não publique esses arquivos.

## Atualizar

Faça antes um backup em **Configurações → Backup**. Na pasta do código:

```bash
git pull
docker build -f docker/Dockerfile -t justtprint-pontes .
docker build --build-arg BASE=justtprint-pontes -t justtprint-pt pt-BR
```

Depois, na pasta do `docker-compose.yml`, rode `docker compose up -d` de novo.
