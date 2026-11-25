"""Testes da tradução do plugin do OrcaSlicer (pt-BR/plugin/orca-plugin.js + orca-plugin.txt).

O que provam: o arquivo traduzido continua Python válido, a tradução só mexe em texto de tela (a árvore do
Python e a do JavaScript da página ficam iguais, com as strings apagadas), as marcações e os nomes internos
não mudam, a versão fica igual (o servidor compara versão) e não sobra inglês visível.
Roda com python3 e node na raiz do repositório (precisa do node_modules, por causa do acorn):

    python3 -I -m unittest discover -s pt-BR/testes -p "test_*.py"
"""

import ast
import json
import os
import py_compile
import re
import subprocess
import sys
import tempfile
import unittest

AQUI = os.path.dirname(os.path.abspath(__file__))
RAIZ = os.path.dirname(os.path.dirname(AQUI))
ORIGINAL = os.path.join(RAIZ, "orca-plugin", "justtprint.py")
AJUDA = os.path.join(AQUI, "plugin-ptbr-ajuda.js")
DICIONARIO = os.path.join(RAIZ, "pt-BR", "plugin", "orca-plugin.txt")


def node(*args):
    """Roda o ajudante em node; quebra o teste com a saída dele se falhar."""
    r = subprocess.run(["node", AJUDA, *args], capture_output=True, text=True)
    if r.returncode != 0:
        raise AssertionError(f"node {' '.join(args)} falhou:\n{r.stdout}{r.stderr}")
    return r.stdout


def lido(caminho):
    """O texto de um arquivo."""
    with open(caminho, encoding="utf8") as f:
        return f.read()


def entradas():
    """As entradas do dicionário: [{de, para, codigo}]."""
    saida, atual = [], None
    for linha in lido(DICIONARIO).split("\n"):
        if linha.startswith("< "):
            atual = {"de": linha[2:], "para": None, "codigo": False}
            saida.append(atual)
        elif linha.startswith("> ") and atual:
            atual["para"] = linha[2:]
        elif linha == "c" and atual:
            atual["codigo"] = True
    return saida


def esqueleto_python(texto):
    """A árvore do Python com todo texto de string apagado (inclusive os pedaços de f-string)."""
    arvore = ast.parse(texto)
    for no in ast.walk(arvore):
        if isinstance(no, ast.Constant) and isinstance(no.value, str):
            no.value = ""
        if isinstance(no, ast.JoinedStr):  # os pedaços de texto de uma f-string vão e vêm com a tradução: só as {expressões} contam
            no.values = [v for v in no.values if not isinstance(v, ast.Constant)]
    return ast.dump(arvore)


def textos_python(texto):
    """As strings do Python que não são docstring."""
    arvore = ast.parse(texto)
    docs = set()
    for no in ast.walk(arvore):
        if isinstance(no, (ast.Module, ast.FunctionDef, ast.ClassDef)) and ast.get_docstring(no, clean=False) is not None:
            docs.add(id(no.body[0].value))
    return [n.value for n in ast.walk(arvore) if isinstance(n, ast.Constant) and isinstance(n.value, str) and id(n) not in docs and len(n.value) < 5000]  # a PAGE inteira é tratada à parte


def chaves_python(texto):
    """As strings que são nomes internos: chaves e valores de dicionário, índices, argumentos de .get(), keywords, o nível do _toast e lados de comparação."""
    achadas = []
    for no in ast.walk(ast.parse(texto)):
        if isinstance(no, ast.Dict):
            achadas += [k.value for k in no.keys if isinstance(k, ast.Constant)]
        elif isinstance(no, ast.Subscript) and isinstance(no.slice, ast.Constant):
            achadas.append(no.slice.value)
        elif isinstance(no, ast.Call) and isinstance(no.func, ast.Attribute) and no.func.attr in ("get", "setdefault", "pop", "getheader", "partition", "startswith", "endswith"):
            achadas += [a.value for a in no.args if isinstance(a, ast.Constant)]
        elif isinstance(no, ast.Call) and isinstance(no.func, ast.Attribute) and no.func.attr == "_toast":
            achadas += [a.value for a in no.args[1:] if isinstance(a, ast.Constant)]  # o nível: "error"
        if isinstance(no, ast.Dict):
            achadas += [v.value for v in no.values if isinstance(v, ast.Constant) and isinstance(v.value, str)]  # "type": "toast"
        if isinstance(no, ast.keyword) and isinstance(no.value, ast.Constant) and isinstance(no.value.value, str):
            achadas.append(no.value.value)  # title=, buttons=, icon=, content_type=
        if isinstance(no, ast.Compare):
            achadas += [c.value for c in [no.left, *no.comparators] if isinstance(c, ast.Constant)]
            achadas += [e.value for c in no.comparators if isinstance(c, ast.Tuple) for e in c.elts if isinstance(e, ast.Constant)]
    return achadas


class TraducaoDoPlugin(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.pasta = tempfile.TemporaryDirectory()
        cls.completo = os.path.join(cls.pasta.name, "justtprint.py")
        cls.so_texto = os.path.join(cls.pasta.name, "so_texto.py")
        node("traduzir", ORIGINAL, cls.completo)
        node("traduzir", ORIGINAL, cls.so_texto, "--sem-codigo")
        cls.original = lido(ORIGINAL)
        cls.traduzido = lido(cls.completo)
        cls.texto_apenas = lido(cls.so_texto)

    @classmethod
    def tearDownClass(cls):
        cls.pasta.cleanup()

    def test_python_valido(self):
        py_compile.compile(self.completo, doraise=True)

    def test_python_so_muda_texto(self):
        # Com as trocas de código de fora, a árvore do Python é idêntica à do autor (só as strings mudam).
        self.assertEqual(esqueleto_python(self.original), esqueleto_python(self.texto_apenas))
        # E com todas as trocas também: as 3 trocas de código estão só no JavaScript da página.
        self.assertEqual(esqueleto_python(self.original), esqueleto_python(self.traduzido))

    def test_nomes_internos_intactos(self):
        # Chaves do JSON, tipos de mensagem e comparações do Python não mudam.
        self.assertEqual(chaves_python(self.original), chaves_python(self.traduzido))

    def test_cabecalho_e_versao_intactos(self):
        def cabecalho(texto):
            return [l for l in texto.split("\n")[:12] if not l.startswith("# description")]

        self.assertEqual(cabecalho(self.original), cabecalho(self.traduzido))
        for padrao in (r'^PLUGIN_VERSION = "[^"]+"$', r'^MIN_SERVER_VERSION = "[^"]+"$'):
            self.assertEqual(re.findall(padrao, self.original, re.M), re.findall(padrao, self.traduzido, re.M))
        # O servidor lê a versão pela linha PLUGIN_VERSION e o plugin reconhece o arquivo por "PLUGIN_VERSION = ".
        self.assertIn(b"PLUGIN_VERSION = ", self.traduzido[:256 * 1024].encode())

    def test_descricao_do_cabecalho_traduzida_e_sem_aspas_novas(self):
        linha = [l for l in self.traduzido.split("\n")[:12] if l.startswith("# description")][0]
        self.assertEqual(linha.count('"'), 2)
        self.assertIn("Sua biblioteca", linha)

    def test_pagina_so_muda_texto(self):
        orig = json.loads(node("pagina", ORIGINAL))
        so_texto = json.loads(node("pagina", self.so_texto))
        completo = json.loads(node("pagina", self.completo))
        # Sem as trocas de código: a estrutura do script, as etiquetas e os atributos são idênticos.
        self.assertEqual(orig["esqueleto"], so_texto["esqueleto"])
        # 'Other' (material sem nome) é ao mesmo tempo o texto do filtro e o valor que ele compara; as 2 pontas são traduzidas juntas.
        igualar = lambda lista: ["Other" if s == "Outro" else s for s in lista]  # noqa: E731
        self.assertEqual(orig["protegidos"], igualar(so_texto["protegidos"]))
        self.assertEqual(orig["etiquetas"], so_texto["etiquetas"])
        self.assertEqual(orig["atributos"], so_texto["atributos"])
        # Com todas: etiquetas e atributos continuam iguais; o script só difere nas trocas marcadas "c".
        self.assertEqual(orig["protegidos"], igualar(completo["protegidos"]))
        self.assertEqual(orig["etiquetas"], completo["etiquetas"])
        self.assertEqual(orig["atributos"], completo["atributos"])
        self.assertNotEqual(orig["esqueleto"], completo["esqueleto"])
        self.assertEqual(sum(1 for e in entradas() if e["codigo"]), 3)

    def test_javascript_traduzido_e_valido(self):
        avulso = os.path.join(self.pasta.name, "pagina.js")
        node("pagina", self.completo, avulso)  # grava só o script da página
        r = subprocess.run(["node", "--check", avulso], capture_output=True, text=True)
        self.assertEqual(r.returncode, 0, r.stderr)

    def test_trocas_de_codigo_sao_as_esperadas(self):
        codigo = [e["de"] for e in entradas() if e["codigo"]]
        self.assertEqual(len(codigo), 3)
        self.assertTrue(any("badge status" in c and "printStatus" in c for c in codigo))
        self.assertTrue(any("spool${all.length" in c for c in codigo))
        self.assertTrue(any("n.short" in c for c in codigo))
        # O selo continua levando o valor original na classe (as cores dependem dele) e o nome em português no texto.
        self.assertIn('<span class="badge status ${esc(m.printStatus)}">${esc(STATUS_NAMES[m.printStatus] || m.printStatus)}</span>', self.traduzido)

    def test_nada_pela_metade(self):
        # Nenhum trecho original traduzido (de 12 letras para cima) sobrou no arquivo, a não ser que faça parte de outra tradução.
        for e in entradas():
            if len(e["de"]) >= 12 and e["de"] != e["para"]:
                self.assertTrue(e["de"] not in self.traduzido or any(e["de"] in o["para"] for o in entradas()), e["de"][:70])

    def test_sem_ingles_visivel(self):
        # Palavras só do inglês em qualquer texto de tela. Fica de fora: nomes de menu do OrcaSlicer (já traduzidos).
        palavras = re.compile(r"\b(the|your|you|and|with|from|this|that|are|not|its|has|have|was|will|left|slot|slots|spool|spools|slice|sliced|filament|filaments|printer|printers|load|loaded|empty|saved|failed|choose|settings|connect|connected|search|loading|open|close|print|printed|model|models|sent|send)\b", re.I)
        menus = ()  # as citações de menu do OrcaSlicer também estão em português (nada fica de fora)
        logs = ("Slice read: ", "Could not read the slice's G-code ", "Saved plugin ", "New sliced file: ", "Filament check: ", "filament used [g]", "total filament used [g]")
        paginas = json.loads(node("pagina", self.completo))["textos"]
        achados = []
        for t in [*textos_python(self.traduzido), *paginas]:
            limpo = re.sub(r"<[^>]*>|\$\{[^}]*\}", " ", t)
            limpo = re.sub(r"<[^<]*$", " ", limpo)  # etiqueta cortada no meio, como '<div class="spool'
            if '="' in limpo or "='" in limpo:  # pedaço de atributo, não é texto de tela
                continue
            for m in menus:
                limpo = limpo.replace(m, " ")
            if any(l in limpo for l in logs) or not re.search(r"[A-Za-z]{3}", limpo):
                continue
            if palavras.search(limpo) and (" " in limpo.strip() or limpo.strip()[:1].isupper()):
                achados.append(limpo.strip()[:90])
        self.assertEqual([a for a in achados if a not in (": name=",)], [])

    def test_o_dicionario_nao_repete_nem_deixa_traducao_vazia(self):
        todas = entradas()
        self.assertEqual(len({e["de"] for e in todas}), len(todas))
        for e in todas:
            self.assertTrue(e["para"], e["de"][:60])
            # (as expressões ${...} e {...} são conferidas pelas árvores do Python e do JavaScript, nos testes acima)

    def test_suite_do_autor_so_falha_onde_confere_texto_em_ingles(self):
        # Os testes do autor rodam sobre o arquivo traduzido (a cópia do teste fica ao lado dele, como no repositório).
        pasta = os.path.join(self.pasta.name, "suite")
        os.mkdir(pasta)
        with open(os.path.join(pasta, "test_justtprint.py"), "w", encoding="utf8") as f:
            f.write(lido(os.path.join(RAIZ, "orca-plugin", "test_justtprint.py")))
        with open(os.path.join(pasta, "justtprint.py"), "w", encoding="utf8") as f:
            f.write(self.traduzido)
        r = subprocess.run([sys.executable, "-I", "-W", "ignore", "-m", "unittest", "discover", "-s", pasta, "-p", "test_*.py"], capture_output=True, text=True)
        falhas = set(re.findall(r"^FAIL: (\w+)", r.stderr, re.M))
        # Só estas conferem uma frase em inglês da mensagem (as 28 outras, que não dependem de texto, passam);
        # nenhuma é erro de outro tipo (ERROR) e cada uma falha por AssertionError na frase.
        esperadas = {
            "test_errors_say_what_to_do", "test_a_print_sent_takes_the_slice_off_the_spools_once", "test_a_printer_that_logs_itself_is_left_to_it",
            "test_a_server_too_old_for_the_plugin_is_named", "test_exports_are_sent_by_hand_or_automatically", "test_filters_and_changes_from_the_details_window",
            "test_save_project_to_library", "test_taking_off_needs_a_slice", "test_without_settings_the_page_says_what_to_do",
        }
        self.assertEqual(falhas, esperadas, r.stderr[-2000:])
        self.assertNotIn("ERROR:", r.stderr)
        self.assertEqual(r.stderr.count("AssertionError"), len(esperadas))
        self.assertIn("Ran 37 tests", r.stderr)

    def test_montagem_falha_se_o_autor_mudar_um_trecho(self):
        mudado = os.path.join(self.pasta.name, "mudado.py")
        with open(mudado, "w", encoding="utf8") as f:
            f.write(self.original.replace('"Print logged"', '"Print was logged"'))
        r = subprocess.run(["node", os.path.join(RAIZ, "pt-BR", "plugin", "orca-plugin.js"), mudado, mudado + ".out"], capture_output=True, text=True)
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("NÃO ENCAIXA", r.stderr)
        self.assertFalse(os.path.exists(mudado + ".out"))


if __name__ == "__main__":
    sys.exit(unittest.main())
