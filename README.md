# CICT Document Formatter

Transform scanned manuscripts and documents into clean, print-ready PDFs.
Built for the Central Institute of Classical Tamil (CICT).

**Status: Phases 1–8 completed and approved.** Final results at Phase 8 approval: 302/302 automated tests and 180/180 browser checks passing, with the watermark and compression evaluations. (One more test, for the cleanup of temporary website files, was added afterwards.) A final comprehensive audit followed; its report, findings and fixes are in [reports/final-audit/](reports/final-audit/), and its regression tests are in `tests/audit-fixes.test.js`.
- Phase 1 covers uploads, validation, ordering and basic PDF generation (images → PDF, PDF → copy).
- Phase 2 adds adaptive page analysis and enhancement, a before/after review screen, and PDF generation from the processed pages.
- Phase 3 adds edge cleaning: dark borders, edge and binding shadows, scanner background, corner marks and stray dots are removed without cropping.
- Phase 4 adds noise removal inside the pages: stray dots, specks, scratches and background grain, while pulli, punctuation and handwriting are protected.
- Phase 5 adds stamp detection and removal: clear stamps are taken off, doubtful ones wait for your decision, and text under a stamp is kept.
- Phase 6 adds the watermark "Classical Tamil Digital Library @CICT Chennai" at the bottom of the pages of the final PDF, in a place where nothing is covered.
- Phase 7 brings the finished PDF below 50 MB: first without any loss (JPEG data packed better, JBIG2, searched Flate, shared resources, every pixel verified), then with small changes that must pass a quality check. If that is not enough, it says so and keeps the full quality. Up to three versions can be downloaded: A. Original quality, B. Lossless optimized, C. Quality-controlled compressed (never called lossless).
- Phase 8 adds bulk PDF download from a website: the PDFs of a digital library are found, checked, selected and downloaded, and given as one verified ZIP with a manifest. The PDFs are not changed in any way.

**Permanent requirements** for every later phase:
- Never force a PDF below 50 MB by silently degrading image quality.
- Clearly distinguish lossless and lossy outputs.
- Preserve original Tamil characters, pulli dots, punctuation and manuscript details.
- Retain the original-quality PDF as a fallback.
- No unnecessary image downscaling or blur.
- Preserve all functionality of the earlier phases, with all automated tests, browser checks, and the watermark and compression evaluations passing (none removed or weakened).

**Permanent requirements for the website download (Phase 8):**
- Downloaded PDFs keep exactly the original bytes received from the website, verified with SHA-256.
- Never apply enhancement, edge cleaning, stamp removal, noise removal, watermarking or compression to PDFs downloaded from a website.
- Preserve Tamil file names and Unicode characters.
- Keep duplicate detection, download retries and the ZIP integrity check.
- Keep all SSRF protections, URL validation, robots.txt and website access restrictions, and the documented crawling limits.
- Keep the website download workflow completely separate from formatting PDFs and images.
- Clean up all temporary files (downloads, partial files, ZIPs) when a session is deleted, after the idle time, and when the server stops.

## Run locally

Requirements: Node.js 20 or newer (tested with Node 24).

```bash
npm install
npm start            # http://127.0.0.1:3000
npm test             # all tests: API, unit, enhancement, edge cleaning, noise removal, stamps, watermark, compression, scanned PDFs, website download
npm run evaluate     # before/after report on synthetic Tamil pages → reports/phase2/index.html
npm run evaluate:edges   # before/after report for edge cleaning → reports/phase3/index.html
npm run evaluate:noise   # before/after report for noise removal → reports/phase4/index.html
npm run evaluate:stamps  # before/after report for stamp removal → reports/phase5/report.md
npm run evaluate:watermark  # before/after report for the watermark → reports/phase6/report.md
npm run evaluate:compression  # before/after report for the compression → reports/phase7/report.md (about 3 minutes)
npm run dev          # restart automatically on server code changes
```

Configuration (environment variables, all optional):

| Variable | Default | Meaning |
|---|---|---|
| `PORT` / `HOST` | `3000` / `127.0.0.1` | Listen address (`HOST=0.0.0.0` to allow other machines on the LAN). While it listens only on this computer (`127.0.0.1`, `localhost` or `::1`), requests that name any other host are refused with 421 `WRONG_HOST` (protection against DNS rebinding): open it at `http://localhost:PORT` or `http://127.0.0.1:PORT` |
| `TEMP_ROOT` | `<os temp>/cict-formatter` | Where uploads and outputs are stored temporarily. At start-up only the folders the program creates there (job folders named by a UUID, and `website`) are removed; other files in the folder are left alone |
| `MAX_FILES` | `2000` | Maximum number of images per document (there is no file-size or image-dimension limit) |
| `BATCH_IDLE_MINUTES` | `30` | Uploaded files are deleted after this much inactivity |
| `OUTPUT_GRACE_SECONDS` | `120` | Generated PDFs are deleted this long after their first download |
| `MAX_OUTPUT_BYTES` | `50000000` | A finished PDF should be smaller than this |
| `ENHANCE_WORKERS` | `min(4, CPUs/3)` | Worker threads that analyse and enhance pages in parallel |
| `ENHANCE_MAX_MEGAPIXELS` | `60` | Pages larger than this are processed at a reduced size (the original is never changed) |
| `WEBSITE_MAX_PAGES` | `300` | Website search: most pages read per search (each PDF check counts as a request too) |
| `WEBSITE_DELAY_MS` | `500` | Website search: pause between two requests to the same website (a longer `Crawl-delay` in robots.txt wins, up to 30 s) |
| `WEBSITE_DOWNLOADS` | `3` | Website download: PDFs downloaded at the same time |
| `WEBSITE_RETRIES` | `2` | Website download: automatic retries of a temporary failure (after 1 s and 3 s) |
| `WEBSITE_PORTS` | `80,443,8000,8080,8443,8888` | Website: the only ports that may be contacted |
| `WEBSITE_MIN_FREE_MB` | `500` | Website download: stop if the temporary folder's disk has less free space than this |
| `WEBSITE_MAX_ACTIVE` | `3` | Website: searches or downloads running at the same time |

## Architecture

```
server/
  index.js                 entry point: temp-folder setup, cleanup timer, graceful shutdown
  app.js                   Express app: routes, static frontend, error handling
  config.js                all limits and settings (env-overridable)
  routes/
    batches.js             upload session: upload / remove / reset / thumbnail / start job
    jobs.js                job status + PDF download
    url.js                 website URL validation (shape only)
    website.js             bulk PDF download from a website: check, search, download, ZIP (Phase 8)
  website/                 Phase 8, separate from the formatting pipeline; PDFs are never changed
    net.js                 safe HTTP: address and port checks, checked DNS at connect time, redirects one by one, timeouts, pacing
    robots.js              robots.txt (RFC 9309): rules for this program, Crawl-delay, unreadable file = nothing visited
    html.js                reads links from pages (a, area, iframe, embed, object, data-*, onclick, scripts), base, nofollow, refresh
    discover.js            the search: one page or the whole website (from the address), same website, priority queue, pagination, limits; pages shown in the browser when one is installed; internal-server PDF links checked on the public website; checks every PDF link before listing it
    browser.js             shows pages in headless Chrome/Edge (playwright-core): scripts run, "load more" and download buttons clicked; every request the page makes goes through net.js checks, nothing else is sent
    download.js            streaming download: status, %PDF signature, web pages posing as PDFs, length, SHA-256, damaged PDFs
    pdfCheck.js            worker task: can the PDF be opened, how many pages
    names.js               safe file names (Tamil kept; folders, "..", control characters, reserved names removed; no collisions)
    zip.js                 writes the ZIP (PDFs stored as they are, ZIP64 when needed) and reads it back to verify every file
    sessions.js            one search and its downloads: state, retries, duplicates, manifest, ZIP, cleanup
    check.js               quick check of a start address: reachable? allowed by robots.txt?
  services/
    batchStore.js          in-memory registry of batches and jobs + temp-file cleanup
    fileInspector.js       content-based validation (magic bytes, PDF parse, image decode)
    jobRunner.js           runs a job: direct PDF, or analyse → review → build
    seriesRunner.js        several PDFs: one job per PDF, one after the other, then one ZIP of all results with report.csv
    workerPool.js          small worker-thread pool (one page per task)
    enhancer.js            the shared page-enhancement pool
  pipeline/
    index.js               ordered list of stages and the runner
    options.js             processing options (page size; future feature switches)
    stages/
      pdfPassthrough.js    PDF → byte-identical copy
      imagesToPdf.js       images → one PDF, one image per page
      expandPages.js       adaptive mode: one task per image or per PDF page (with its scan DPI)
      enhancePages.js      adaptive mode: enhance every page on the worker pool; a failed page keeps its original
      assemblePdf.js       adaptive mode: build the PDF from the reviewed pages (lossless)
      watermark.js         adds the watermark to the finished PDF and checks the result
      compress.js          last stage: lossless compression, quality-checked steps, final check, report
  compression/
    images.js              reads how an image is stored in a PDF; decodes and replaces it
    encode.js              lossless storage (JPEG with the same coefficients, grey, palettes, Flate), fewer grey tones, JPEG
    jbig2.js, ccitt.js     black-and-white pages: JBIG2 (every pixel coded by itself) and CCITT Group 4
    verify.js, rows.js     decode stored data again and prove that every pixel is the same
    quality.js             compares an image before and after compression; the limits
    document.js            shares identical images, fonts and profiles, packs other data, drops unused objects
    tasks.js               worker tasks: compress one image, compare two PDFs, picture of a PDF page
  watermark/
    layout.js              text, size, tones, all possible places, choice of the place per document and page
    freeSpace.js           finds out where the bottom of a page is free
    pages.js               measures pages and plans the places (shared by preview and PDF)
    apply.js               draws the watermark into the PDF as real text
    pdfTasks.js            worker tasks: measure the pages of a PDF, read the watermarks back
    preview.js             renders the final page for the review screen
  imaging/
    raster.js, pdfRenderer.js, pdfInfo.js   load images / render PDF pages at native resolution
    ops.js                 image operations (background estimation, levels, local contrast, thresholds)
    analysis/analyzePage.js  per-page measurements
    analysis/classifier.js   measurements → condition (category, flags, reasons)
    edges/morphology.js      grey closing, connected components and other region operations
    edges/detectArtifacts.js finds edge artefacts and tells them apart from content
    edges/cleanEdges.js      cleans, validates and undoes each operation; report and overlay
    noise/detectNoise.js     finds noise marks and grain and tells them apart from writing
    noise/cleanNoise.js      cleans, validates, undoes or reverts; report and overlay
    stamps/detectStamps.js   finds round, oval and rectangular stamps; confidence and reasons
    stamps/removeStamps.js   separates stamp ink from page ink, restores the paper, validates; report and overlay
    stamps/decisions.js, leastSquares.js   the user's decisions per region; curve fitting
    enhance/strategies.js    candidate methods for each condition
    enhance/qualityGuard.js  checks every candidate against the original
    enhance/enhancePage.js   analyse → clean edges → classify → try candidates → evaluate → choose → remove noise → remove stamps → save
    pageWorker.js          worker-thread entry
scripts/evaluate-enhancement.js, evaluate-edges.js, evaluate-noise.js, evaluate-stamps.js, evaluate-watermark.js, evaluate-compression.js   ground-truth evaluation + before/after reports
  middleware/errorHandler.js
  utils/                   file types, URL validation, errors, formatting
public/                    frontend (plain ES modules, no build step)
  index.html, css/styles.css
  js/main.js, js/store.js (state + upload queue), js/api.js
  js/components/           tabs, dropzone, fileList, processPanel, reviewPanel, urlPanel, notices
tests/                     node:test suites; fixtures are generated at runtime
```

### Processing flow

1. The browser creates a **batch** and uploads each file separately (3 at a time, with progress).
2. The server checks each file by its content as well as its extension. It parses PDFs, decodes images to build a thumbnail, and compares content hashes to find duplicates.
3. The user reorders the files and clicks **Process**. The browser sends the order to `POST /jobs`, which returns at once.
4. The job runs the **pipeline** in the background. The browser checks its status about every 0.6 s and shows progress.
5. The user downloads the PDF. It is deleted from the server after a short grace period.

With **Adaptive enhancement** (the default), step 4 stops at `review`. The user compares each page, can change the strategy of any page, and then clicks **Generate PDF**. With **None**, the PDF is created at once; the only addition is the watermark, unless you switch it off.

## Adaptive enhancement (Phase 2)

Every page is handled independently, so different pages of one document can get different strategies:

`read → analyse → classify → choose strategy → run its candidates → evaluate each against the original → keep the best that passes (or a conservative fallback) → final page`

**Analysis** is done on a copy of at most 2000 px. It measures:
- paper and ink levels, and the contrast of the faintest text areas;
- background variation (paper estimated from tile percentiles, median-filtered, then a robust surface fit);
- noise (MAD of the paper), stroke width and edge width;
- paper colour (yellowness, saturation);
- the fraction of flat mid-tones (pictures).

**Pages with pictures.** Every method below produces grayscale and flattens the background, which would wipe out photographs (faded photos turn white, colour is lost). In the automatic mode a page whose paper level jumps from block to block, as it does inside a photograph or illustration, is therefore kept as scanned: it is labelled *Original (page with pictures)*, and edge cleaning, noise removal and stamp removal are not applied to it. The same is done for a printed page with large coloured areas, such as tinted text boxes, which the methods would take for shadow (*Original (page with colour areas)*); yellowed or coloured paper and small coloured stamps or logos do not count. Choosing a method for the page in the review screen processes it anyway. (`server/imaging/analysis/pictures.js`; threshold calibrated in the final audit.)

**Conditions and strategies**, in priority order:

| Condition | Label | What is done |
|---|---|---|
| Already clean black & white | Minimal Enhancement | Preserved: at most a gentle global levels change |
| Uneven lighting (background varies > 12%) | Uneven Illumination Correction | Flat-field correction by the estimated background, then levels or adaptive B&W |
| Yellowed / coloured paper | Aged Paper Correction | Contrast-optimal channel mix (not plain luma), paper whitening, then levels or B&W |
| Dark or over-exposed scan | Exposure Correction | Exposure normalisation and levels, without clipping text |
| Faded / pale text | Faded Text Enhancement | Local contrast restoration (per-region ink gain, capped by the noise level), then soft adaptive B&W |
| Other grayscale | Grayscale Optimization | Background normalisation and levels; B&W only if it is measurably better |

**Quality guard.** Every candidate is compared with the original:
- text strokes kept ≥ 90%;
- stroke thickness change between −25% and +40%;
- new specks ≤ 6%;
- faint marks kept ≥ 35%;
- readability must not drop.

Thresholding uses a soft ramp at the local mid-point between ink and paper. Strokes are therefore neither thinned nor thickened, and thin Tamil strokes and diacritics survive. Sharpening is applied only to pages measured as blurry. All intermediates and outputs are lossless at full resolution. Grayscale pages are embedded in the PDF as Flate-compressed images; pages kept as "Original" are embedded unchanged (PDF pages are copied as vector pages).

## Edge cleaning (Phase 3)

In adaptive mode, the edges of every page are cleaned **before** the page is enhanced, on the original colour image at full resolution:

`analyse → detect → clean → validate each operation → undo what fails → analyse the cleaned page → Phase 2`

The page is never cropped or resized. Removed areas are filled with the page's own paper colour, brightness and grain. Phase 2 then measures the cleaned page, so borders no longer distort its settings.

**Detection.** The page is split into a local background (a grey closing, which removes everything as thin as text) and the thin dark marks on it. Darkness alone never decides:

| Found | Decided by | Action |
|---|---|---|
| Dark border, scanner background, corner mark | large dark area that reaches the edge, ends sharply and holds no letter-sized marks | removed |
| Edge shadow, binding shadow | darker paper that reaches the edge, stays within 25% of the page and fades out | brightened to the paper level; text inside keeps its contrast |
| Thin border line | long line that touches the edge | removed along the line only, following its local thickness |
| Edge mark | solid blob lying against the edge, thicker than any stroke, no text near it | removed |
| Isolated dot | at most half a character high, nothing else near it, not in a row of dots, not between words on a line | removed |

**Kept, and listed as uncertain:** printed tables and frames, lines with clean paper between them and the edge, letters cut off by the edge, marks shaped like characters that touch a border, dark areas that reach far into the page, and slight paper tone (Phase 2 evens that out).

**Validation.** An operation is undone if it would touch a character, if brightening a shadow would turn grain into marks, or if the filled area would not match the paper around it. Parts joined to an undone area are undone too.

**In the review screen:** *Show detected edge regions* overlays what was found; *Edge cleaning only* compares the page before enhancement; the *Inspect* arrows open each edge and corner at 100%; the details list every operation and everything that was kept; *Clean the edges of this page* switches it off for one page.

**Known limits:**
- Colour book covers are uncertain. Part of the background may be left. Check covers, or switch cleaning off for them.
- Ragged scraps along an edge are kept if they could be cut-off letters.
- A broken line made of short pieces beside an edge is kept.
- Specks close to text are kept here; noise removal (below) judges them.
- Heavily aged paper can stay light grey after Phase 2 when only the conservative method passes its checks.

## Noise removal (Phase 4)

Runs last, on the finished enhanced page (`server/imaging/noise/`), so whatever happens the enhanced page is still there to use. Rule: **when in doubt, keep the mark.**

1. **Detect** (`detectNoise.js`). Marks are found relative to the local paper level. Words of any size are recognised as runs of similar marks, so small print under a large title is text, not specks. Every remaining small mark is judged by its distance to text, its place on or off a text line, its size compared with the page's own dots, and its surroundings.
2. **Clean** (`cleanNoise.js`). Only the mark and its soft rim are replaced by paper. No blur, no resizing, no median filter; text pixels are not changed unless grey paper is evened out, and then letters keep their contrast to the paper.
3. **Validate.** Strokes kept, thickness, readability, new artefacts, the Phase 2 guard against the original page, and an independent search for dots beside letters. A lost dot is put back; a failing step is undone; if the page still fails, the enhanced page is used unchanged.

| Method (chosen per page) | When |
|---|---|
| No noise removal needed | clean pages: not one pixel changes |
| Selective mark removal | stray marks away from the letters |
| Conservative mark removal | faded, low-resolution or dense pages: only clearly isolated marks |
| Background grain reduction, with or without marks | visible grain (≥ 3 grey levels), uneven or grey paper |

**Ink spots and edge debris** (added after the TIF/TIFF samples):

- *Ink spots away from the text* (`blot`): a solid, compact mark clearly thicker than the page's strokes, far from the writing and not between two pieces of text. Two such marks side by side, level with a text line, are kept as a quotation or ditto mark (").
- *Stray marks along the page edges* (`edge-mark`): smears, crumbs and pieces of a broken edge line within 9% of a page edge, entirely outside the block of writing, with no writing within 1½ letter heights. This includes small marks the dot rules kept only for their size, and tiny clusters of crumbs that the word finder had joined into a "word". Kept: a mark shaped like a letter or digit, digits side by side (a page number), real words in the margin (notes), and lines along most of the page.
- *Short marks in open paper* (`isolated-dot` or `blot`): a mark less than half a letter tall, three letter heights or more from any writing and away from the middle of the writing's width. No colon, pulli or comma stands that far from its words, so the colon and letter-size protections do not apply there. Marks in the middle (a page number or an ornament) and marks half a letter tall or more (a digit) stay.
- Edge marks are judged against the size of the writing beside them, so a page with a very large title does not let small print nearby protect a smear at the edge. A blank page (hardly any writing) has its edges cleaned too. A dot-sized crumb next to debris that was already removed from the margin is removed with it.
- Margin numbers and short printed words are protected more firmly: a page or verse number in bold (up to about twice the text's stroke, or a third of its height on thin-stroked pages) still counts as a digit when it stands a little in from the edge of the scan (3% or more); two letter-sized marks side by side on one row in the margin are kept as part of a heading or a printer's signature, and the marks right beside a kept number or letter stay with it (the dash in "களி—1"). A mark kept for standing beside writing protects the marks beside it in turn, so a heading in the margin cannot be eaten letter by letter.
- Validation leaves these removed marks out of the "text lost" and readability comparison with the original page, since they are noise; every other removal is checked exactly as before.

**Always kept:** dots beside or above letters (the pulli of ட் can stand far from any ink), dots on a text line, colons, quotation and ditto marks, dotted leaders, rows of crumbs (faint lines or writing), broken printed rules, marks inside stamps and pictures, letter-sized marks inside or beside the writing, page numbers, handwriting, level lines.

**In the review screen:** *Before noise removal* compares with the enhanced page; *Show detected noise* overlays removed (coloured) and uncertain (green) marks; the arrows step through the largest removed marks (up to 60) at 200%; the details give method, reason, checks, and a switch for this page.

**Known limits**

- Noise that touches a letter is left alone, and most specks within half a letter height of one are too.
- Dots between lines that could be the pulli of the line below are left.
- A crumb of worn or broken print that is far smaller than the page's dots can be mistaken for a speck.
- Scratches that cross text, wide scratches, and level or upright ones that do not span most of the page are left.
- Show-through from the other side of the paper gets lighter, but stays.
- Dense clusters of specks are kept, because faint writing looks the same.
- A thin, letter-shaped smudge in the margin (for example two upright strokes like "11") is kept as a possible page or verse number.
- Debris further than 9% in from the page edge that is not solid (thin arcs and dashes) is kept if it is the size of a letter.

## Stamp removal (Phase 5)

Runs last, on the finished page (`server/imaging/stamps/`). Rule: **keeping the page's own content comes before removing the whole stamp.** The uploaded file is never changed.

1. **Detect** (`detectStamps.js`). Round, oval and rectangular outlines are searched in all ink and separately in each ink colour. An outline alone is never enough. The evidence is: a second outline inside, writing inside or around the edge, ink colour, tilt against the page, position, and overlap with other print. A picture inside, a larger drawing around it, or a plain box in line with the page count against it.
2. **Decide.**

   | Confidence | What happens |
   |---|---|
   | High | removed on its own, if the checks pass |
   | Medium | nothing is removed until you approve |
   | Low | kept; you can still approve it by hand |

   A stamp in the same ink as the page that touches or covers print is always left for you to decide.
3. **Remove** (`removeStamps.js`). A coloured stamp is separated from the text by its ink colour, pixel by pixel. A stamp in the text's own ink is separated by its shape. Only stamp pixels are replaced, using the local paper tone and grain copied from beside the stamp. Nothing is drawn: text that a stamp hides completely is not reconstructed.
4. **Validate.** Page size, page ink, text kept, readability, paper match, and the Phase 2 guard. If a check fails, the page from before stamp removal is used and the reason is shown.

**In the review screen:** *Before stamp removal* compares with the enhanced page; *Show detected stamps* highlights removed (red), undecided (orange) and kept (green) stamps; the arrows go through the stamps of all pages. Each stamp shows its confidence, reasons and doubts, with buttons to approve, reject, restore the original region or undo. Every page has its own switch. A **?** on a thumbnail means a decision is needed.

**Results on real CICT scans** (looked at by eye; there is no ground truth for them)

- 15 stamps on 10 pages were removed automatically, with no loss of text seen. Small crumbs or a short piece of an outline remain on some.
- About 155 book pages, covers and front pages, most without a stamp, went through the full pipeline: nothing that is not a stamp was removed. Two pages were wrongly put up for review: fingertips at the page edge (*Kuruntogai* 0004) and a picture on a printed cover.

**Stamps it misses, or cannot remove**

- Stamps without a frame: accession numbers (014014), date stamps, name and address stamps. Barcode labels are not detected either.
- Two purple stamps on a full-page photograph (census 0004), and a broken, faint oval (edition 23).
- The *COMPLIMENTARY* box on NALADIYAR 0000 is rated low and kept. Approving it works, but leaves small ticks.
- A faint, broken box over text (PATTUPPATTU 0003) is only partly found, and its removal is refused even when approved.

**Known limits**

- A number in a different or darker ink inside a stamp is left until you choose *Approve full removal*. That also takes off a short page mark (such as a page number) that lies wholly inside the stamp with no print leading out of it. Compare the page afterwards; *Restore the original region* brings it back.
- Where print touches a stamp in the same ink, a piece of the stamp stays beside it on purpose.
- The final check cannot see letters lost *inside* a removed stamp; there, protection relies on the separation rules. Look at stamps over text at 200%.
- The detection adds about 2–3 s per page, and 5–9 s for large colour scans.
- The synthetic report counts every letter and pulli, but clean synthetic pages do not prove that every real scan is handled.

## Watermark (Phase 6)

The text **Classical Tamil Digital Library @CICT Chennai** is added at the bottom of the pages when the final PDF is built. It is on by default. You can switch it off before processing, or on the review screen before generating the PDF. Switched off, the PDF contains no watermark; a PDF processed with enhancement **None** is then a byte-identical copy.

**Appearance.** Horizontal, centred, in a plain sans-serif font (Liberation Sans, embedded), neutral grey and partly transparent. The size follows the page area: about 10 pt on A4, 6 mm above the bottom edge. On dark paper the tone changes so that it stays readable. It is real text, so it is sharp at every zoom level.

**Where it stands.** Before anything is drawn, the lowest fifth of each page is searched for content. Everything that stands out from the paper counts: text, faint notes, page numbers, footnotes, rules, pictures, image edges. Only scattered specks up to about 0.3 mm (on A4) are treated as paper.

1. All pages get the same place where possible. If page numbers stand at the usual place throughout a document, all watermarks go a little higher.
2. A page where that place is taken gets the nearest free place: higher, lower, to the side, or slightly smaller (down to about two thirds of the usual size).
3. If the whole bottom is full, the watermark is **not added**, because it would cover something. The review screen, the result message and the job output name these pages. You can choose **Place it over the page anyway** for a page.

| Status | Meaning |
|---|---|
| `usual` / `common` | The usual place, or the place shared by the whole document |
| `moved` | Another place on this page, with the reason and the distance |
| `none` | Not added: no free space |
| `anyway` | Placed over the page at your request, where it covers least |
| `already` | The page has this watermark from an earlier run; it is not added twice |
| `unchecked` | The page could not be read, so its content could not be checked; the watermark is added at the document's place |

**What stays unchanged.** The watermark is added on top of the finished pages. Page order, page size, rotation, embedded images, text and links are not touched; nothing is turned into an image or compressed again. After writing, the PDF is read back: every page must carry exactly the planned watermark, otherwise the job fails instead of delivering a wrong file.

**Review screen.** Choose **Final PDF page** in the comparison to see the sheet with the watermark. *Mark its position* outlines it, *Zoom to it* shows it at 200%. The original always stays without a watermark. Changing the option after a PDF was generated withdraws that PDF.

**Limits.**

- Full-page pictures, book covers, tables that run to the edge, and pages with coarse, dirty paper down to the edge may have no free place.
- "Free" is decided by contrast. Writing too faint to stand out from the paper grain cannot be recognised.
- A permission-protected PDF cannot be extended directly. With enhancement **None** the job stops with advice: use adaptive enhancement, or switch the watermark off.
- A digital signature in a PDF becomes invalid, as with any change to a signed file.

`npm run evaluate:watermark` builds 12 test pages (A4, A5, landscape, palm leaf, 150–600 dpi, page numbers, footnotes, text at the edge, dark paper, rotated page) and compares the PDF before and after: number of watermarks, any change outside the watermark, content under it, with pictures of the full page and at 200%. To check your own PDFs: `node scripts/evaluate-watermark.js <output folder> <file.pdf>`.

## Compression below 50 MB (Phase 7)

Every finished PDF should be smaller than **50 MB, counted as 50,000,000 bytes**. Quality comes first: pixel dimensions never change, no page is removed or cropped, and a change that could be seen is refused, even if the PDF then stays too large.

**How it works**

1. **Without loss.** Always done for reviewed documents. Every page image is stored in the smallest form that returns exactly the same pixels:
   - JPEG pages: the same coefficients written again with better coding (optimised progressive scans). Every decoder returns the same pixels, the file is 10–25% smaller. EXIF data and other notes inside the JPEG are dropped;
   - pages that are truly black and white: the smallest of JBIG2, CCITT Group 4 and Flate with 1 bit. JBIG2 is only used in the form that codes every pixel by itself; similar letters are never exchanged. Fax pages are changed only if they get smaller;
   - grey pages: one grey channel instead of three colour channels; a palette of 2 or 4 bits when there are 16 tones or fewer; otherwise Flate with the best filter searched for every row, with the tones numbered without gaps;
   - colour pages: Flate, or numbered colours if there are at most 256;
   - identical images, fonts and colour profiles are stored once; page contents and fonts are packed better; page thumbnails, private data of other programs and unused objects are dropped; object streams are used. Fonts, document information and page content stay.
   - Every page is examined by itself, and every result is decoded again and must return every pixel before it is used.
   - A JPEG page is stored as its decoded pixels when that is clearly smaller, which happens with clean, even paper. The pixels are those of the common decoder libjpeg. Another PDF reader may round a JPEG differently by one level of 255; this is the only possible difference, and the report mentions it.
2. **With small, checked changes.** Only if the PDF is still 50 MB or more. The images that take most room come first, and it stops as soon as the PDF is small enough, so many pages often stay untouched. There are three steps, the gentlest first:

   | Step | Grey images: fewer tones | Any image: JPEG, full colour resolution |
   |---|---|---|
   | 1 | 64 tones | quality 95 |
   | 2 | 32 tones | quality 92 |
   | 3 | 16 tones | quality 88 |

   Fewer tones means that no pixel is blurred and edges stay where they are; each value moves by about half a step at most. The smaller result that passes the check is used, always made from the image before compression. In long documents, sample pages show in advance which steps cannot be enough.
3. **Final check.** The PDF is written, its exact size is measured, and every changed page is read back with a PDF reader and compared with the PDF before compression. A page that does not match gets its earlier image back.

**Quality check.** Each image is compared at full resolution. Averages would hide a lost pulli, so the worst places decide:

| Figure | Limit | Protects |
|---|---|---|
| Change of the mean of any 3 × 3 pixels | 14 of 255 | pulli, punctuation, thin strokes |
| Change of the mean of any 16 × 16 pixels | 4 of 255 | shades, illustrations, photographs |
| Structural similarity of the worst 64 × 64 region | at least 0.90 | fine detail |
| Signal-to-noise ratio | at least 36 dB | overall noise |
| Change of any single pixel | 64 of 255 | letter edges |

**When 50 MB cannot be reached safely**, the version with full quality is delivered with the clear message that it is not below 50 MB. The report lists the versions tried with their sizes, the largest pages, and why their compression was refused. It also says how much is missing, how much of the image data had already been compressed as JPEG before, and whether more can be saved without loss.

**Up to three versions** can be downloaded; one that would not differ is left out:

| Version | What it is |
|---|---|
| A. Original quality | The PDF as it was before any optimisation |
| B. Lossless optimized | The same pixels, stored in less space |
| C. Quality-controlled compressed | Small changes that passed every check. Not lossless. Only made when B is not below the limit |

**Download PDF** gives the recommended one: B if it is below the limit, else C if that is below the limit, else B.

**Plain copies** (enhancement "None") below 50 MB are not compressed at all. From 50 MB on, the same steps are applied.

**Where to see it.** After **Generate PDF**, the result shows: uploaded size, size before compression, final size, reduction, pages, resolution, method and quality check. **Compressed PDF** in the comparison shows the page read back from the finished file beside the same page before compression, up to 200%.

**Limits**

- Long books that were scanned in colour or as strong JPEG cannot always get below 50 MB as a plain copy: packing their JPEG data better saves 10–25%, and more is not possible without loss. Adaptive enhancement often helps, because clean paper takes little space.
- Large photographs, pictures and strong paper grain leave little to save. Splitting the document is then the only safe way.
- The limits of the quality check were set by comparing real pages at 200%. A step with 16 tones can show faint bands in very smooth shading; the check refuses most such pages, but look at pages with pictures yourself.
- A permission-protected PDF cannot be compressed as a plain copy; use adaptive enhancement.
- JPEG images that have been saved with an own colour profile inside the file are compared by their stored values, as PDF readers use them.
- Compression takes from under a second to several seconds per page, depending on size, grain and the steps needed. A 280 MB PDF with 387 pages needed about 5½ minutes and 4.3 GB of memory. All versions stay in the temporary folder until the download is cleaned up, so allow three times the size of the PDF there.

`npm run evaluate:compression` runs nine test documents, five of them above 50 MB, and writes sizes, quality figures and pictures at full page, 100% and 200%. For your own PDFs: `node scripts/evaluate-compression.js <output folder> <file.pdf>`.

## Bulk PDF download from a website (Phase 8)

The **Website URL** tab ("Bulk PDF Download from Website") finds the PDF documents of a digital library, lets you choose them, downloads them and gives you one ZIP. This workflow is separate from formatting: **the PDFs are not watermarked, enhanced, cleaned or compressed; every file in the ZIP has exactly the bytes the website sent** (checked by SHA-256 when the ZIP is read back). To format them, unpack the ZIP and upload its PDFs in the upload tab: several PDFs are processed one by one (see "Several PDFs at once").

Steps shown on the page: 1 Enter website URL · 2 Discover PDFs · 3 Review · 4 Select files · 5 Download PDFs · 6 Generate ZIP · 7 Download ZIP. The page shows the kind of search (Specific Page or Entire Website), pages crawled, PDF links discovered, valid PDFs, duplicates, downloaded, failed, unavailable, total downloaded size and ZIP size, the progress of every download, and a reason for every link that cannot be downloaded.

**What is searched follows the address you give.** The home address of a website (`https://library.cict.in/`, or `/index.html` and the like, without a query) is an **Entire Website Search**: eligible pages across the website are searched, as described below. The address of **one page** (`https://library.cict.in/ebooks/tolkappiyam`) is a **Specific Page Search**: that page alone, as a visitor sees it, with its own next pages of the same list (`?page=2`, `/page/2`, a "Load more" or "Next" button) and links on it that look like downloads (opened only to see whether they deliver a PDF). Menus, other books, categories, recommendations and footer links are not followed. If the page address leads to the home page, the whole website is searched. The page shows which of the two was done. Nothing in this is specific to one website.

**Pages are shown in a browser, as a visitor sees them.** Many libraries write their download links with JavaScript after the page has loaded; the HTML the server sends then has no links, or different ones. When Google Chrome, Microsoft Edge or Chromium is installed, every page is shown in it, headless, through `playwright-core` (no browser is downloaded): its scripts run, the list is scrolled, "Load more"/"Next" buttons of a one-page search are clicked, and download buttons that have no link are clicked to see what they ask for (a popup, a redirect, a file on another server). Links are read from the page as shown. Forms are never submitted, and requests other than GET (view counters and the like) are never sent. `WEBSITE_BROWSER` can name the browser program, or `off` to read pages without one (the page then warns that links built by scripts may be missing).

**The browser is held to the same security rules.** Every request a page makes (page, script, data, frame, popup, redirect) is caught before it leaves and sent by this program, through the same checks as all others: addresses, ports, DNS at connect time, redirects, robots.txt and pauses. The browser itself cannot look up any name, WebSockets, service workers, images, fonts and media are not loaded, and a PDF address is noted, never loaded in the browser. A request to this computer, a private or internal network or a metadata address is not sent; the page shows how many were stopped and which.

**PDFs linked to an internal server.** A public page sometimes links its files to an address inside the publisher's own network (a private IP such as `http://192.168.0.169:5000/…`, or a local name). Such an address is **never contacted**. Usually the page, once its scripts have run, links the public address instead (on library.cict.in the HTML as sent has `192.168.0.169` links, and the page as shown has `https://library.cict.in/pdfs/ebooks/…` and `/api/storage/ebooks/…`); those are used. A link that stays internal is tried at the same path on the public website, checked with a real request, and listed as a PDF only if the website delivers one there; otherwise it is marked *only inside the publisher's network* with the website's answer, and is not offered for download.

**Discovery.** Starting from the address you give, pages of the same website are read (`www.` counts as the same website; other websites are never searched, but PDFs they host that are linked from the website are listed). Links are taken from `<a>`, `<area>`, `<iframe>`, `<frame>`, `<embed>`, `<object>`, `data-*` attributes, `onclick`, `javascript:` links and PDF addresses in scripts; `<base>`, meta refresh and `nofollow` are respected. Pagination (`rel="next"`, "Next", `?page=`, `/page/2`) and pages below the start folder are read first. Addresses are recognised as PDFs not only by `.pdf` but also by download routes (`/download?id=`, `?file=x.pdf`, `type="application/pdf"`, `download` links); a page that turns out to be a PDF is listed too. Before anything is listed as downloadable, every link is checked (HEAD, then the first KB): it must answer and start with `%PDF-`. Statuses: *PDF*, *could not be checked* (temporary failure; may still be selected), *not a PDF*, *not reachable*, *not allowed* (robots.txt or security), *only inside the publisher's network*, *same file as another link*.

**Limits** (per search): 300 requests (`WEBSITE_MAX_PAGES`), depth 5, 5,000 PDF links, 15 minutes, HTML pages up to 5 MB, 2 pages at a time, 30 s per request and 60 s without data, at most 5 redirects; no page is read twice (addresses are compared without fragments and tracking parameters). When a limit stops the search, the page says which one.

**Politeness and permission.** robots.txt is read for this program (`CICT-Document-Formatter`) and followed (longest rule wins, `*` and `$`); if it cannot be read because of a server error, nothing is visited. `Crawl-delay` is honoured (up to 30 s), at least 500 ms pass between two requests to a website, and 429/503 answers make it wait as long as the website asks. Logins, paywalls, CAPTCHAs and other access restrictions are **never bypassed**: a website that refuses (403, login page, robots.txt) is reported with an explanation. Only download documents you are allowed to download.

**Download.** Files are streamed to a temporary file, never held in memory, 3 at a time (`WEBSITE_DOWNLOADS`). Each one is asked for as the visitor's browser asks for it (with the page it was found on as Referer, and the public cookies the pages set for that website, which never follow a redirect to another website); it must answer 200, start with `%PDF-` (a web page posing as a PDF is refused), have the announced length, and open as a PDF (pages are counted in a worker). Interrupted and temporary failures are retried automatically (1 s, 3 s), and **Retry failed downloads** tries again later. Identical files (same final address, or same SHA-256 content) are kept once. Free disk space is checked.

**ZIP.** Named `<website>_PDFs_<date>.zip`, with a folder `<website>/`; PDFs are grouped in folders per listing page only when that helps (at least two pages with several files each). Names come from `Content-Disposition` (UTF-8 too) or the address, made safe, Tamil and other Unicode kept; the same name twice becomes `name (2).pdf`. `manifest.csv` (UTF-8, opens in Excel) lists every link: file in ZIP, status, size, pages, SHA-256, source URL, final URL, page where it was found, note. Failed or invalid files are **never** put in the ZIP; they appear in the manifest with the reason. The PDFs are stored uncompressed (PDFs are already compressed; this keeps their bytes), ZIP64 is used for large collections, and before the ZIP is offered it is read back and every file compared with its download.

**Security.** Only `http`/`https` on ports 80, 443, 8000, 8080, 8443, 8888. Refused: localhost, private, link-local, carrier-grade NAT, multicast, reserved and documentation ranges (IPv4 and IPv6, including IPv4 written inside IPv6 or as a single number), cloud metadata addresses and names (`169.254.169.254`, `metadata.google.internal`…), `.local`/`.internal` names, user names in addresses. Every DNS answer is checked when the connection is made (so a name that changes to a private address is refused), and every redirect is checked before it is followed. File names cannot contain folders, `..`, drive letters, control or direction characters or reserved Windows names, so nothing can be written outside the ZIP folder; only PDFs (checked by content) are downloaded, so no executable can be included. Server paths and errors from inside the server are never shown.

Downloads and ZIPs are deleted when you search again, when the page is left for 30 minutes (`BATCH_IDLE_MINUTES`), and when the server stops.

Tested on a mock digital library (direct links, nested listings, pagination, download routes, scripts, Tamil names, broken and disguised files, redirect loops, endless pages, robots.txt), on a mock library whose links are written by JavaScript (a download button with a popup, a file server on another address, redirects, and an internal service the page tries to reach through an iframe, an image, fetch and a WebSocket, which receives nothing), on https://library.cict.in/ebooks/tolkappiyam (34 PDFs found, all checked; 3 downloaded, byte-identical to direct downloads) and its home page (whole-website search), and on a public website that allows automated access (www.princexml.com/samples/: 15 pages, 15 PDFs found, 3 downloaded, byte-identical to direct downloads).

**Known limitations.** Without an installed Chrome, Edge or Chromium, links that a page builds with JavaScript are not found; showing pages in the browser adds a few seconds per page; files offered only through forms are not found; pages behind a login cannot be searched; sitemaps are not read; the search stops at the limits above, so a very large library is best searched from a specific category page.

## API

All errors use the shape `{ "error": { "code", "message", "details?" } }`.

| Method & path | Purpose |
|---|---|
| `GET /api/health` | Liveness check |
| `GET /api/config` | Accepted types, limits, page-size options |
| `POST /api/batches` | Create an upload session → `{ id, ... }` |
| `GET /api/batches/:batchId` | Files, total pages, total size |
| `DELETE /api/batches/:batchId` | Reset: delete all files (cancels a running job) |
| `POST /api/batches/:batchId/files` | Multipart upload: `file`, optional `fileName`, `relativePath` |
| `DELETE /api/batches/:batchId/files/:fileId` | Remove one file |
| `GET /api/batches/:batchId/files/:fileId/thumbnail` | JPEG preview of an image |
| `POST /api/batches/:batchId/jobs` | `{ order: [fileId...], options: { pageSize: "a4" \| "letter" \| "original", enhancement: "none" \| "adaptive", edgeCleaning?: true \| false, noiseRemoval?: true \| false, stampRemoval?: true \| false, watermark?: true \| false } }` → 202 job. `watermark` is on by default with `adaptive`; with `none` it must be requested (the website does) |
| `POST /api/batches/:batchId/series` | Several PDFs: same body as `/jobs` → 202 series; each PDF is processed on its own, in this order (`/jobs` refuses several PDFs with `SEVERAL_PDFS`) |
| `GET /api/series/:seriesId` | `status` (`processing` / `zipping` / `done` / `failed` / `cancelled`), `progress`, `counts`, `documents` (each with its own job, downloads and versions), `zip` |
| `POST /api/series/:seriesId/cancel` | Stop after the document being processed now |
| `GET /api/series/:seriesId/zip` | The ZIP of all results |
| `GET /api/jobs/:jobId` | `status` (`queued` / `processing` / `review` / `completed` / `failed`), `progress`, `output`, `strategySummary` |
| `GET /api/jobs/:jobId/download` | The PDF (`Content-Disposition: attachment`); `?version=original`, `lossless` or `checked` for one of its versions |
| `GET /api/jobs/:jobId/compression` | Compression report with every page (the job itself has a summary in `output.compression`) |
| `GET /api/jobs/:jobId/pages/:index/compressed?full=` | Picture of a page read back from the finished PDF |
| `GET /api/jobs/:jobId/pages` | Adaptive mode: every page with its condition, strategy, quality figures and measurements |
| `GET /api/jobs/:jobId/pages/:index/image/:variant` | `before` / `after` / `thumb` previews, or `original` / `processed` at full resolution; `cleaned` / `cleaned-full` (edge cleaning only); `regions` (overlay of detected artefacts); `enhanced` / `enhanced-full` (before noise removal); `noise-regions` (overlay of detected noise); `stamped` / `stamped-full` (before stamp removal); `stamp-regions` (overlay of detected stamps) |
| `POST /api/jobs/:jobId/pages/:index/strategy` | `{ strategy: "auto" \| "minimal" \| "grayscale" \| "faded" \| "aged" \| "illumination" \| "exposure" \| "original", edgeCleaning: true \| false, noiseRemoval: true \| false, stampRemoval: true \| false, stamp: { id, action: "remove" \| "keep" \| "auto" } }` re-processes one page; send one or more |
| `GET /api/jobs/:jobId/watermark?pageSize=` | Place, status and note of the watermark on every page |
| `POST /api/jobs/:jobId/pages/:index/watermark` | `{ place: "auto" \| "anyway" }` for a page without free space |
| `GET /api/jobs/:jobId/pages/:index/final?pageSize=&watermark=&full=` | Picture of the final PDF page, with or without the watermark |
| `POST /api/jobs/:jobId/build` | `{ pageSize?, watermark? }` generates the PDF from the reviewed pages → poll the job until `completed` |
| `POST /api/url/validate` | `{ url }` → `{ valid, normalizedUrl, hostname, message? }` (shape only) |
| `POST /api/website/check` | `{ url }` → shape plus `{ reachable, allowed, status, kind, finalUrl, crawlDelay, message }` |
| `POST /api/website/sessions` | `{ url }` → 202: starts the search; `BUSY` (503) when too many run |
| `GET /api/website/sessions/:id?rev=` | Status, discovery progress, counts, download progress, ZIP; `items` (every link with its status) only when changed since `rev` |
| `POST /api/website/sessions/:id/download` | `{ ids: [...] }` or `{ all: true }` → 202: downloads, then builds and verifies the ZIP |
| `POST /api/website/sessions/:id/retry` | Retries the failed downloads and builds the ZIP again |
| `POST /api/website/sessions/:id/cancel` | Stops the search or the downloads |
| `GET /api/website/sessions/:id/zip` | The ZIP (`application/zip`, attachment) |
| `DELETE /api/website/sessions/:id` | Deletes the session and its files |

Notable error codes: `UNSUPPORTED_FORMAT` (415), `EMPTY_FILE`, `CORRUPTED_PDF` / `CORRUPTED_IMAGE` (422), `DUPLICATE_FILE`, `MIXED_INPUT`, `ALREADY_PROCESSING`, `BATCH_BUSY` (409), `GONE` (410, after the output is cleaned up).

## Rules and behaviour

- **Input:** one or more PDFs, or any number of JPG/JPEG/PNG/TIF/TIFF images. PDFs and images cannot be mixed. Images are combined into one PDF; several PDFs are each processed on their own (see below).

**Several PDFs at once** (for example the PDFs of a website ZIP). Each PDF is processed on its own, one after the other, in the order of the list, with the same settings and through exactly the same pipeline as a single PDF: watermark, enhancement, edge, noise and stamp cleaning, compression with versions A/B/C. In adaptive mode the pages of each PDF are enhanced with the automatic choices and its PDF is generated at once: there is no page-by-page review when several PDFs are processed (process one PDF on its own to review its pages); the page pictures of each finished PDF are then removed from the temporary folder, so that many books fit on the disk. The page lists every document with its result, version (lossless or lossy, quality-checked), size and its own downloads, and offers one ZIP: the recommended version of every processed PDF, the original-quality version (`original-quality/`) beside every PDF whose recommended version is not lossless, and `report.csv` (document, status, file, version, lossless, below 50 MB, pages, size, SHA-256, note). A PDF that fails is never put in the ZIP; the page and the report say why, and the other PDFs are processed. **Stop after this document** ends the run after the current PDF; the finished ones stay downloadable. Processing takes as long as the PDFs one by one would (large scanned books take minutes each), and the temporary folder needs room for the results of all of them plus the ZIP.
- **TIF/TIFF:** single-page TIFF scans of any common kind are accepted: black and white (including fax-coded CCITT), grey or colour, 8 or 16 bits, uncompressed, LZW, Deflate, JPEG or PackBits, little- or big-endian and BigTIFF. Each is checked by its contents and read once into a lossless PNG working copy with the same pixels, bit depth and DPI (orientation tag applied; CMYK converted to sRGB as for CMYK JPEGs). From then on it is handled exactly like a PNG page, with or without enhancement. A TIFF with several pages is refused with a clear message (`MULTIPAGE_TIFF`): save each page as its own file, or convert it to a PDF.
- **PDF, enhancement "None":** delivered byte-for-byte unchanged if the watermark is off and the file is below 50 MB; otherwise only the watermark is added. PDFs with permission restrictions (no password needed to open them) are accepted, with a warning.
- **PDF, adaptive mode:** every page is rendered at its scan resolution, including fax (CCITT), JBIG2 and JPEG 2000 scans. If a scan cannot be read, its original page is kept.
- **Images:** one image per page. The aspect ratio is always kept, with no stretching or cropping, and EXIF rotation is applied. CMYK JPEGs are converted to sRGB. Other JPEGs are embedded without re-compression.
  - *A4 / Letter:* the page turns to landscape for wide images, and the image is fitted and centred.
  - *Original:* the page is exactly the image size, using the embedded DPI if it is at least 150, otherwise 300 DPI.
- **Folders:** images are sorted in natural file-name order (`page-2` comes before `page-10`). Non-image files such as `Thumbs.db` are ignored and reported.
