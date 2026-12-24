# Final comprehensive audit: CICT Document Formatter

Audit date: 22 December 2026. Scope: Phases 1–8 as approved. No new phase was started.
All numbers below come from runs carried out during this audit. Nothing was assumed.

Results on **synthetic test pages** and on **real CICT documents** are reported separately
(sections 7 and 8). The real manuscripts were read in place only. Their before/after
comparisons were kept in a private working folder outside the project. This report contains
no image of a real manuscript page, and no real file was uploaded or published anywhere.

---

## 1. Executive summary

- All eight phases work together end to end:
  - the synthetic integration run (15 pages, every phase) passes 24 of 24 checks, before and
    after the fixes;
  - four real CICT document sets ran from upload to the downloadable PDF without a failure;
  - this includes the 387-page, 281.5 MB Census PDF.
- The audit found **1 Critical, 1 High, 3 Medium and 1 Low bug**. All six are fixed and
  covered by new regression tests (section 11). It also records **1 High, 2 Medium and 4 Low
  limitations**, which are not bugs and are left unchanged (section 13).
  - **Critical:** pages with photographs were destroyed by the automatic mode. Colour photos
    were turned grey and the edge cleaner filled blocks of the pictures; a faded photo was
    erased almost to white. This is fixed: such pages are now kept exactly as scanned.
  - **High:** printed pages with light-blue text boxes got dark bands and smudges along the
    box edges, slightly obscuring the text at a box edge. This is fixed by the same guard.
  - **Medium:** start-up deleted everything inside `TEMP_ROOT`, including files the program
    did not create.
  - **Medium:** noise removal left white patches inside grey show-through areas.
  - **Medium:** the server accepted requests with any `Host` header, which allows DNS
    rebinding.
  - **Low:** a malformed upload was answered with a server error (500).
- **Tests (final run, after all fixes):**
  - automated: **312/312 pass** (303 before the audit, plus 9 new; none removed or weakened);
  - browser checks: **180/180 pass**;
  - watermark evaluation: **12/12 ok**;
  - compression evaluation: **9/9 ok, exit 0**.
- **Acceptance criteria:** met. The criterion "no unresolved Critical or High issues" holds
  for bugs. One High *design limitation* remains: the automatic methods produce grayscale
  output, so small colour elements on text pages (blue headings, coloured icons) become grey.
  Nothing is damaged by it. Changing it would be new functionality, which is outside this
  audit (section 13).
- **Readiness (section 14):** ready for supervised use on CICT manuscripts and printed books.
  - The lossless and lossy outputs, the original-quality fallback, website downloads and
    clean-up all behaved correctly on real data.
  - Not yet proven: unattended use on large, mixed, colour-printed collections. The picture
    and colour thresholds were calibrated on one such book (the Census); see section 13.

---

## 2. Phase-wise results

| Phase | What was checked | Result |
|---|---|---|
| 1. Upload, validation, ordering, basic PDF | Tamil file and folder names; natural order; duplicates (409); text renamed .pdf, executable renamed .jpg, SVG, HTML, empty file (all refused); 15 mixed-size pages incl. landscape; page size "original" | Pass. One Low bug fixed: a malformed upload gave 500 (now 400 `UPLOAD_ERROR`) |
| 2. Adaptive enhancement | Strategy per page on 52 synthetic and 492 real pages (the picture and colour measure on 682 real pages); quality guard; manual override | Pass on text. **Critical** bug on photo pages (fixed, see section 11) |
| 3. Edge cleaning | Borders, binding shadow, corners, dots, scanner background; text near edges | Pass on text pages. Its fills inside photographs are part of the Critical bug (fixed by keeping picture pages as scanned) |
| 4. Noise removal | Specks, scratches, grain; pulli, punctuation, diacritics, handwriting | Pass. One Medium bug fixed: white patches in grey show-through |
| 5. Stamp removal | 19 synthetic stamp cases; Census (8 removed, 20 for review); manual keep, remove and auto | Pass |
| 6. Watermark | Every page of the synthetic run; 371 of 387 Census pages; moved to avoid text; left out where there is no free space, and reported | Pass. 12/12 evaluation checks |
| 7. Compression A/B/C | Lossless pixel-identical to the original version; lossy never called lossless; honest "over 50 MB" result on the Census | Pass. 9/9 evaluation checks |
| 8. Website bulk download | Byte-exact SHA-256, ZIP check, SSRF protections, clean-up (automated and browser tests, security probes) | Pass |

---

## 3. Automated tests

| Run | When | Tests | Pass | Fail | Duration |
|---|---|---|---|---|---|
| Baseline | before any change | 303 | 303 | 0 | 267 s (test files in parallel; their group times add up to 1160 s) |
| After the picture guard | mid-audit | 310 | 310 | 0 | 647 s (one file after another, alongside image checks) |
| **Final** | after all fixes | **312** | **312** | **0** | 687 s (files one after another, as `npm test` runs them) |

The new tests are in `tests/audit-fixes.test.js` (9 tests):

1. Start-up clean-up removes only the program's own folders and keeps foreign files.
2. A malformed multipart upload gets 400 `UPLOAD_ERROR` and leaves no file behind.
3. A speck removed from a grey area takes the surrounding grey: 207 instead of 248.
4. A foreign `Host` header gets 421 `WRONG_HOST`; localhost, 127.0.0.1 and [::1] work.
5. A colour photo page in automatic mode is kept as scanned (the original file is the
   output; edges, noise and stamps are off with a reason). A chosen method still processes it.
6. The same as 5 for a faded photo.
7. A page with a large light-blue box is kept as scanned.
8. The nine synthetic text-page types are not taken for pictures or colour pages.
9. None of the 19 synthetic stamp pages (coloured stamps, logos, emblems) is taken for a
   colour page.

No existing test was removed, skipped or changed. The longer wall time of the final run comes from running the files one after another; the test groups themselves add up to 674 s, against 1160 s in the baseline.

---

## 4. Browser tests

The same seven browser suites as at Phase 8 approval were run in headless Chrome against
servers on separate ports and temp folders.

| Suite | Baseline | Final |
|---|---|---|
| Phases 1–2 (upload, review, override, download) | 40/40 | 40/40 |
| Phase 3 (edge cleaning) | 19/19 | 19/19 |
| Phase 4 (noise removal) | 19/19 | 19/19 |
| Phase 5 (stamps) | 25/25 | 25/25 |
| Phase 6 (watermark) | 21/21 | 21/21 |
| Phase 7 (compression) | 17/17 | 17/17 |
| Phase 8 (website download) | 39/39 | 39/39 |
| **Total** | **180/180** | **180/180** |

**Large-document check (new, measured only):** a 400-page PDF was uploaded and processed through the website in headless Chrome, while the
page's responsiveness was sampled once a second.

- The review screen opened after 357 s with 402 images and about 2,050 page elements.
- The page answered within 1 ms (median), 3 ms at the 95th percentile and 17 ms at worst
  while the server processed the pages.
- One long task of 61 ms was recorded; there was no freeze.
- Moving to the next page took 17 ms (median), 33 ms at most.
- Scrolling the thumbnails through 40 frames took 0.67 s.
- No JavaScript errors.

---

## 5. Watermark evaluation

`npm run evaluate:watermark` → **12/12 ok** (baseline 12 ok; report `reports/phase6/`).

On real documents the watermark was placed on:

- 29/29 NALADIYAR pages (4 moved away from text);
- 34/34 Grammar pages;
- 42/42 kalavazhinarpathu pages (the last, blank page could not be checked: "unchecked");
- 371/387 Census pages. On 16 Census pages (full-page pictures and maps) no free place was
  found. The program left the watermark out there and listed those pages, as designed. The
  user can choose "Place it over the page anyway".

---

## 6. Compression evaluation

`node scripts/evaluate-compression.js reports/phase7` → **9/9 ok, exit 0** (baseline 9/9; report
`reports/phase7/`).

| Document (real) | Pages | A. Original quality | B. Lossless optimized | C. Quality-controlled | Status |
|---|---|---|---|---|---|
| NALADIYAR (selection) | 29 | 1.28 MB | 0.50 MB | – | lossless, below 50 MB |
| Old Tamil Grammar | 34 | 39.0 MB | 34.1 MB | – | lossless, below 50 MB |
| kalavazhinarpathu.pdf | 42 | 6.35 MB | 1.84 MB | – | lossless, below 50 MB |
| Census (281.5 MB PDF) | 387 | 326.8 MB | 295.2 MB | 187.1 MB | **over**: "Even the strongest compression that keeps the quality would not be enough, so the PDF is delivered with full quality." |

The Census case is the important one. Nothing was forced below 50 MB. The lossy version C is
labelled "Quality-controlled compressed", never "lossless". Version A (original quality)
stays available.

In the synthetic integration run, version B was checked pixel by pixel against version A
(identical on all 15 pages). Version A was checked against the processed pages outside the
watermark (0 differing pixels).

---

## 7. Image-quality observations (synthetic pages)

Inspected at full page, at the review size, at 100% and at 200%.

| Page (synthetic) | Result |
|---|---|
| Clean printed Tamil | Minimal Enhancement, practically untouched |
| Faded manuscript | Faded Text Enhancement; strokes darker, no broken letters |
| Yellowed paper (JPEG) | Aged Paper Correction; paper white, ink kept |
| Dark border, binding shadow, corner, dots | All removed; text at the edges kept; no cropping |
| Noise touching characters | Specks removed; letters intact |
| Pulli, punctuation, diacritics with dots nearby | Every pulli and punctuation mark kept at 200% |
| One and two stamps | Removed; text under the stamp readable; no patch visible |
| Footnotes, page number | Kept |
| Colour illustration inside a text page | Shape and tones kept; **colour becomes grey** (design limitation, section 13) |
| Landscape, mixed sizes, low resolution | Orientation and size kept; no upscaling blur |

The approved Phase 2–5 evaluations were re-run after all fixes into a private folder and
compared value by value with the approved reports (timings excluded):

| Evaluation | Values compared | Different | Explanation |
|---|---|---|---|
| Phase 2, enhancement | 418 | 2 | `meanChange` in the 5th significant digit |
| Phase 3, edges | 514 | 9 | Only in the "final page" column of three cases. The approved Phase 3 report predates noise removal (Phase 4), which now runs before the final page. Checked: the code from before the audit gives exactly the same numbers as the fixed code (text kept 99.962% on the edge-shadow page). The audit fix changes 22 pixels there, none of them lighter |
| Phase 4, noise | 314 | 4 | Readability and grain in the 5th or 6th decimal |
| Phase 5, stamps | 626 | 0 | Identical |

---

## 8. Real CICT document results

Four real sets, 492 pages in all, were processed through the running application (API, same
code paths as the website). They were then inspected privately: full page, 100%, 200%, and
before against after.

| Set | Pages | Upload | Analysis | PDF build | Strategies | Errors |
|---|---|---|---|---|---|---|
| NALADIYAR (PNG, selection of 29 from 261) | 29 | 0.8 s | 86 s | 38 s | 29 Minimal | 0 |
| Old Tamil Grammar (JPG) | 34 | 2.3 s | 123 s | 24 s | 34 Conservative Enhancement (fallback) | 0 |
| kalavazhinarpathu.pdf | 42 | 0.2 s | 100 s | 30 s | 41 Minimal, 1 Original | 1 blank page kept as original (Low) |
| Census of India, Thoothukudi (PDF, 281.5 MB) | 387 | 4.6 s | 1256 s | 783 s | 184 Minimal, 66 Illumination, 56 Grayscale, 44 Faded, 34 Conservative, 3 Aged | 0 |

NALADIYAR and Grammar ran at the same time; the others ran one after the other.

**Visual findings (private inspection):**

- **NALADIYAR:** excellent.
  - The scanner line was removed, the handwritten notes were kept, and every pulli survives.
  - One illustrated cover page (a black-and-white drawing) is now kept as scanned by the
    picture guard. That is correct for a drawing.
- **Old Tamil Grammar:** the text is crisp and complete.
  - The quality guard sent all 34 pages to the conservative fallback. This is safe, but it
    shows the stronger methods are rarely accepted on these scans (Low, section 13).
  - Show-through from the reverse side stays slightly visible (Low).
  - White patches inside grey show-through were found and fixed (Medium bug, section 11).
- **kalavazhinarpathu:** clean; the scanner border was removed. The last page is a blank
  399-byte fax image. It is kept unchanged with the label "Original (processing failed)".
  This is correct behaviour, but the wording alarms the user (Low).
- **Census (printed book, colour photos, maps, tinted boxes):**
  - Text pages: good.
  - **Photo pages were destroyed (Critical):** greyed, block fills from edge cleaning, and a
    faded photo erased to white.
  - **Pages with light-blue boxes got dark bands along the box edges (High).**
  - Both were fixed and re-inspected on the same pages. They are now delivered unchanged and
    in colour: Census photo pages 0003, 0036, 0175 (PDF page 151) and 0421, and box pages
    0056 and 0222, re-run through the fixed pipeline.
  - With the fix, 119 of 387 Census pages are kept as scanned (68 with pictures, 51 with
    colour areas).
  - The measured Census run (times above) used the code from before these two fixes.
    Kept pages skip enhancement, so the fixed code can only be faster on this book.

---

## 9. Security audit

42 probes against a running server, plus a code review of upload, path, network and clean-up
handling.

| Area | Result |
|---|---|
| Static files and path traversal (`../`, `%2e%2e`, `%5c`, `/server/config.js`) | All 404 |
| Ids such as `__proto__`, `constructor`, encoded paths | All 404, no crash |
| Upload names with `../`, drive letters, `con`, HTML | Made safe and stored under random names; shown as text |
| Fake contents (PHP as PNG, executable as JPG, fake PDF, SVG, HTML, empty) | Refused (415, 422 or 400) |
| JSON over 1 MB | 413 |
| Invalid options, order or version | 400 or 404 |
| Malformed multipart | 500, **fixed** to 400 (Low) |
| Website URLs: `file://`, IPv4-mapped IPv6, hex IP, `user:pass@`, metadata host names | Refused |
| DNS names resolving to private addresses (nip.io, localtest.me) | Accepted for checking, then blocked before any connection |
| Security headers (nosniff, frame deny, no `x-powered-by`), CORS | Present; no CORS |
| `Host` header (DNS rebinding) | Any host accepted, **fixed**: 421 unless localhost, 127.0.0.1 or [::1] (Medium) |
| Start-up clean-up of `TEMP_ROOT` | Deleted everything, **fixed**: only the program's own folders (Medium) |
| Stack traces | Never sent to the browser; unexpected errors are logged on the server console only (Low, accepted) |
| Private data | Uploads, outputs and website downloads stay in `TEMP_ROOT` and are deleted after use, on idle time-out and at shutdown. Verified: the 5.3 GB Census work folder was empty after the server stopped |

---

## 10. Performance and memory

Test computer: 12 logical processors, 15.7 GB RAM, Windows 11, Node 24.

| Measure | Value |
|---|---|
| Upload, 281.5 MB PDF | 4.6 s |
| Analysis, 387 Census pages | 1256 s (3.2 s per page) |
| PDF build with compression A/B/C, 387 pages | 783 s |
| Small sets (29–42 pages) | analysis 86–123 s, build 24–38 s |
| Server memory, Census run (peak) | 5.1 GB working set, 5.3 GB private |
| Temporary disk, Census run (peak) | 5.3 GB; 0 after shutdown |
| Two jobs at the same time (NALADIYAR and Grammar) | Both completed, no errors |
| Picture guard cost | 50–130 ms per page (a 600 px copy), against about 3 s of analysis per page |
| Browser with a large document | 400 pages: no freeze; one 61 ms long task; page switch 17 ms (median) |

**Stability:** no crash, hang or leaked process in any run, and every server started for the
audit was stopped.

- After a normal run the temp folder was empty (Census: 5.3 GB, then 0).
- After a hard kill, which skips the shutdown clean-up the way a power cut would, the job
  folder stayed behind (209 MB). The next start removed it and kept a foreign file in the
  same folder, as fix F1 intends.

---

## 11. Identified bugs

| # | Severity | Finding | Evidence |
|---|---|---|---|
| F5 | **Critical** | Automatic mode destroyed photographs. Colour photos turned grey; edge cleaning filled parts of them with flat "scanner background" blocks; illumination correction erased a faded photo almost to white. | Census pages 0175 (PDF page 151), 0421 and 0003, inspected privately before and after. Synthetic check: photo pages flagged 0.11–0.54 against at most 0.065 for text pages |
| F6 | **High** | Printed pages with large light-blue text boxes: the box was treated as shadow, giving dark bands, smudges and halos along its edges. The text stayed readable but the page looked damaged, and text at a box edge was slightly obscured. | Census 0222, 0056, 0024 |
| F1 | Medium | Start-up `rm -rf` of the whole `TEMP_ROOT`. A user who pointed it at a folder holding their own files would lose them. | Code review of `batchStore.js`; regression test 1 |
| F4 | Medium | Noise removal filled removed specks with the paper white even inside grey show-through, leaving white patches. | Real Grammar page 16 at 200%; filled level 248 where the surrounding grey was 205 (test 3) |
| F3 | Medium | No `Host` check while listening on loopback (DNS rebinding could let a web page read the local API). | Probe: foreign `Host` returned 200 |
| F2 | Low | A malformed multipart request gave 500 `INTERNAL_ERROR`. | Probe; test 2 |

---

## 12. Fixes implemented

Only the confirmed bugs above were fixed. Existing behaviour was otherwise kept.

| # | File | Change |
|---|---|---|
| F1 | `server/services/batchStore.js` | Start-up removes only folders named by a UUID and `website/`; other files and folders in `TEMP_ROOT` are left alone |
| F2 | `server/middleware/errorHandler.js` | Malformed multipart → 400 `UPLOAD_ERROR` "The upload could not be read. Please try again." |
| F3 | `server/app.js` | When `HOST` is loopback, requests naming another host get 421 `WRONG_HOST` |
| F4 | `server/imaging/noise/cleanNoise.js` | Removed marks are filled with the median of a ring 4–6 px around them (never brighter than the paper). The dot check now counts a removed pixel as removed |
| F5, F6 | `server/imaging/analysis/pictures.js` (new), `server/imaging/enhance/enhancePage.js` | In automatic mode, a page with pictures (block-wise paper level rough ≥ 0.10) or large colour areas (≥ 8% of blocks clearly coloured, paper tint excluded) is kept as scanned. It is labelled *Original (page with pictures)* or *Original (page with colour areas)*, with the reason shown. Edge, noise and stamp removal are not applied. A method chosen by hand still processes the page |
| – | `README.md` | Notes on the `Host` check, the `TEMP_ROOT` clean-up, the picture and colour guard, and a link to this report |
| – | `tests/audit-fixes.test.js` (new) | 9 regression tests |

Re-verification: the noise, enhance and audit tests after each fix; the full suite; all
browser suites; both evaluations; the real pages listed in section 8, re-inspected privately.

---

## 13. Remaining limitations (not bugs; left unchanged)

| Severity | Limitation | Effect and workaround |
|---|---|---|
| High (design) | All automatic methods give grayscale output | Small colour elements on text pages become grey: blue headings, icons, page ornaments, a small colour illustration. Nothing is lost except colour. Workaround: choose *Original* for that page. Colour output would be new functionality |
| Medium | Picture and colour thresholds calibrated on 52 synthetic pages, 2 manuscript sets and one printed book | Another kind of colour book may need checking. Pages kept by mistake are only left unprocessed (safe); the label shows the reason |
| Medium | Very large documents take time and memory | 387 pages: about 34 min in all; peaks of 5.1 GB memory and 5.3 GB temp disk |
| Low | Old Tamil Grammar: every page used the conservative fallback | Safe, readable output, but less enhancement than possible |
| Low | Show-through from the reverse side remains faintly visible | By design: removing it risks faint text |
| Low | Blank or unreadable PDF page labelled "Original (processing failed)" | The page is kept unchanged; only the wording is alarming |
| Low | Unexpected errors print a stack trace on the server console | Server side only; never sent to the browser |

---

## 14. Production-readiness assessment

| Acceptance criterion | Status | Evidence |
|---|---|---|
| All phases work together | Met | Synthetic integration run 24/24, before and after the fixes; four real sets end to end |
| Existing tests intact | Met | All 303 kept unchanged; automated 312/312; browser 180/180; watermark evaluation 12/12; compression evaluation 9/9 |
| No unresolved Critical or High issues | Met for bugs | F5 Critical and F6 High fixed and re-verified. One High *design limitation* (grayscale output) is documented in section 13 |
| Original content preserved | Met | Tamil text, pulli and punctuation kept at 200%; picture and colour pages now kept unchanged; original-quality version A always offered |
| Reliable PDF generation | Met | 0 failures on 492 real and all synthetic pages; the unreadable page kept as original |
| Lossless and lossy correctly distinguished | Met | B pixel-identical to A; C labelled "Quality-controlled compressed"; Census honestly reported over 50 MB |
| Website downloads pass integrity checks | Met | SHA-256 and ZIP checks in the automated and browser tests; SSRF probes refused |
| Temporary files cleaned | Met | Census 5.3 GB work folder empty after shutdown; clean-up tests pass |
| Real CICT pages visually inspected | Met | NALADIYAR, Grammar, kalavazhinarpathu and Census inspected privately at full page, 100% and 200% |

**Assessment:** ready for supervised production use at CICT: an operator reviews pages in
the review screen before downloading, as the program is designed for.

- It is reliable for Tamil manuscripts and printed text.
- It never silently lowers quality.
- It keeps the original-quality fallback.
- It now leaves pictures and colour pages alone.

Universal unattended readiness is **not** claimed. Most of the evidence is synthetic, plus
four real sets, only one of which is a colour-printed book. Before batch use on new kinds of
material, run a sample of each kind and look at it in the review screen.
