"""Puts the page, the code and the two libraries into one file: PDF Combiner.html
Run after changing anything in this folder:  python src/build.py"""
import re
from pathlib import Path

here = Path(__file__).parent
read = lambda p: (here / p).read_text(encoding="utf-8")
html = read("template.html")
for mark, file in {"PDFLIB": "lib/pdf-lib.min.js", "PDFJS": "lib/pdf.min.mjs", "WORKER": "lib/pdf.worker.min.mjs", "APP": "app.js"}.items():
    code = read(file).replace("<!--", "\\x3c!--")  # same string to JavaScript, safe inside HTML
    if mark == "WORKER":  # browsers block module workers on pages opened from disk, so make it a plain script
        code, n = re.subn(r"export\s*\{[^{}]*\};?\s*$", "", code)
        assert n == 1, "worker export line not found"
    assert "</script" not in code.lower(), f"{file} would break the page"
    html = html.replace(f"/*@{mark}@*/", code, 1)
out = here.parent / "PDF Combiner.html"
out.write_text(html, encoding="utf-8", newline="\n")
print(f"{out.name}: {out.stat().st_size / 1e6:.1f} MB")
