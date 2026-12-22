# PDF Combiner

Combine, reorder and edit PDFs and images in your browser. It is a single HTML file: nothing to install, works offline, and your files never leave your device.

**[Open PDF Combiner](https://d4wgs.github.io/pdf-combiner/)**

## Use it offline

1. Click **Code > Download ZIP** above and unzip it.
2. Open `PDF Combiner.html` in an up-to-date browser such as Chrome or Edge.
3. Drop in PDFs or images, arrange the pages, and click **Save PDF**.

`PDF Combiner.html` works on its own, so you can also copy just that file to another computer.

## What it does

- Choose which pages to use from each file (`1-3, 8, 12-`, `odd`, `even`)
- Drag to reorder; rotate, crop, duplicate or remove pages; undo and redo
- Add title pages, blank pages, headings and bookmarks
- Add page numbers, headers and footers
- Set the paper size, margins and number of pages per sheet
- Open password-protected PDFs, if you have the password
- Save a project (`.pdfcombine`) and carry on later

Cropping a PDF page hides the trimmed area but does not erase it from the file, so do not use it to remove private information. A `.pdfcombine` project contains full copies of the files you added.

## Change it

Edit `src/app.js` or `src/template.html`, then rebuild the single file (needs Python 3):

```
python src/build.py
```

## Libraries

Includes [pdf-lib](src/lib/pdf-lib.LICENSE) and [PDF.js](src/lib/pdfjs.LICENSE), under their own licenses.
