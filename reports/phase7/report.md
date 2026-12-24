# Phase 7: compression before and after

The limit is 50 MB = 50,000,000 bytes. Every result was read back with a PDF reader. *Largest change of a dot* is the largest change of the mean of any 3 × 3 pixels at 200% zoom (0 to 255; 0 = identical); *detail* is the structural similarity of the worst region (1 = identical).

| Document | Pages | Before | Lossless | Final | Below 50 MB | Result | Method | Dot | Detail | Seconds | |
|---|---|---|---|---|---|---|---|---|---|---|---|
| Small PDF: one black-and-white page | 1 | 61 KB | 9 KB | 9 KB | yes | no loss | JBIG2, every pixel exact | 0 | 1 | 1 | ok |
| Fax-coded (CCITT) scan, 2 pages | 2 | 41 KB | 27 KB | 27 KB | yes | no loss | JBIG2, every pixel exact | 0 | 1 | 1 | ok |
| Text as text, no images, turned page | 2 | 1 KB | 1 KB | 1 KB | yes | no loss | Unchanged | 0 | 1 | 0 | ok |
| Mixed: 150, 300 and 600 dpi; grey, picture, colour | 4 | 2.1 MB | 1.4 MB | 1.4 MB | yes | no loss | Flate, grey; Flate, colour | 0 | 1 | 6 | ok |
| Over 50 MB: 600 dpi black-and-white, saved in colour | 1 | 104.4 MB | 34 KB | 34 KB | yes | no loss | JBIG2, every pixel exact | 0 | 1 | 4 | ok |
| Over 50 MB: grey 300 dpi scans on grainy paper, 13 pages | 13 | 77.4 MB | 77.0 MB | 45.2 MB | yes | small, checked changes | JPEG, quality 95 | 3.3 | 0.9751 | 32 | ok |
| Over 50 MB: pages with pictures, 20 pages | 20 | 71.9 MB | 67.6 MB | 45.4 MB | yes | small, checked changes | Flate, colour; JPEG, quality 95; Flate, grey | 4.1 | 0.9788 | 37 | ok |
| Over 50 MB: high-quality JPEG scans, 14 pages | 14 | 98.2 MB | 84.5 MB | 47.7 MB | yes | small, checked changes | 32 grey tones, Flate | 2.7 | 0.9939 | 83 | ok |
| Over 50 MB, cannot be saved: random colour pixels, 6 pages | 6 | 61.2 MB | 61.2 MB | 61.2 MB | **no** | not reached: full quality kept | Flate, unchanged | 0 | 1 | 32 | ok |

## The three versions

A is the PDF as it was. B has the same pixels in less space; *largest pixel change* is measured between A and B at 200%. C has small changes that passed the quality check and is not lossless.

| Document | A. Original quality | B. Lossless optimized | Largest pixel change in B | C. Quality-controlled compressed | Still above the limit in B | Came as JPEG | More without loss? | Memory |
|---|---|---|---|---|---|---|---|---|
| Small PDF: one black-and-white page | 61 KB | 9 KB | 0 | – | no | 0.0% | – | 199.2 MB |
| Fax-coded (CCITT) scan, 2 pages | 41 KB | 27 KB | 0 | – | no | 0.0% | – | 355.4 MB |
| Text as text, no images, turned page | 1 KB | – | – | – | no | 0.0% | – | 394.5 MB |
| Mixed: 150, 300 and 600 dpi; grey, picture, colour | 2.1 MB | 1.4 MB | 0 | – | no | 0.0% | – | 1015.5 MB |
| Over 50 MB: 600 dpi black-and-white, saved in colour | 104.4 MB | 34 KB | 0 | – | no | 0.0% | – | 1057.8 MB |
| Over 50 MB: grey 300 dpi scans on grainy paper, 13 pages | 77.4 MB | 77.0 MB | 0 | 45.2 MB | 27.0 MB (35.0%) | 0.0% | not realistic | 1390.3 MB |
| Over 50 MB: pages with pictures, 20 pages | 71.9 MB | 67.6 MB | 0 | 45.4 MB | 17.6 MB (26.0%) | 0.0% | not realistic | 1445.4 MB |
| Over 50 MB: high-quality JPEG scans, 14 pages | 98.2 MB | 84.5 MB | 1 | 47.7 MB | 34.5 MB (40.8%) | 100.0% | not realistic | 1859.4 MB |
| Over 50 MB, cannot be saved: random colour pixels, 6 pages | 61.2 MB | 61.2 MB | 0 | – | 11.2 MB (18.3%) | 0.0% | not realistic | 1339.9 MB |

## Every page of version B or C

<details><summary>Small PDF: one black-and-white page</summary>

| Page | Pixels | dpi | Colours used | Bits per pixel stored | Before | After | Share | Method | |
|---|---|---|---|---|---|---|---|---|---|
| 1 | 1240 × 1754 | 150 | Black and white | 0.03 | 60 KB | 8 KB | 100.0% | Flate → JBIG2, every pixel exact | no loss |

</details>

<details><summary>Fax-coded (CCITT) scan, 2 pages</summary>

| Page | Pixels | dpi | Colours used | Bits per pixel stored | Before | After | Share | Method | |
|---|---|---|---|---|---|---|---|---|---|
| 1 | 2480 × 3508 | 300 | Black and white | 0.02 | 26 KB | 18 KB | 68.3% | CCITT fax → JBIG2, every pixel exact | no loss |
| 2 | 1240 × 1754 | 150 | Black and white | 0.03 | 14 KB | 8 KB | 31.7% | CCITT fax → JBIG2, every pixel exact | no loss |

</details>

<details><summary>Text as text, no images, turned page</summary>

| Page | Pixels | dpi | Colours used | Bits per pixel stored | Before | After | Share | Method | |
|---|---|---|---|---|---|---|---|---|---|
| 1 | – | – | Text and drawings | – | 0 KB | 0 KB | 0.0% | No image → Unchanged | no loss |
| 2 | – | – | Text and drawings | – | 0 KB | 0 KB | 0.0% | No image → Unchanged | no loss |

</details>

<details><summary>Mixed: 150, 300 and 600 dpi; grey, picture, colour</summary>

| Page | Pixels | dpi | Colours used | Bits per pixel stored | Before | After | Share | Method | |
|---|---|---|---|---|---|---|---|---|---|
| 1 | 1240 × 1754 | 150 | Grey, 225 tones | 0.41 | 0.1 MB | 0.1 MB | 7.7% | Flate → Flate, grey | no loss |
| 2 | 2480 × 3508 | 300 | Grey, 225 tones | 0.47 | 0.7 MB | 0.5 MB | 35.6% | Flate → Flate, grey | no loss |
| 3 | 1240 × 1754 | 150 | Colour | 1.14 | 0.5 MB | 0.3 MB | 21.4% | Flate → Flate, colour | no loss |
| 4 | 4960 × 7016 | 600 | Grey, 225 tones | 0.12 | 0.8 MB | 0.5 MB | 35.3% | Flate → Flate, grey | no loss |

</details>

<details><summary>Over 50 MB: 600 dpi black-and-white, saved in colour</summary>

| Page | Pixels | dpi | Colours used | Bits per pixel stored | Before | After | Share | Method | |
|---|---|---|---|---|---|---|---|---|---|
| 1 | 4960 × 7016 | 600 | Black and white | 0.01 | 104.4 MB | 33 KB | 100.0% | Uncompressed → JBIG2, every pixel exact | no loss |

</details>

<details><summary>Over 50 MB: grey 300 dpi scans on grainy paper, 13 pages</summary>

| Page | Pixels | dpi | Colours used | Bits per pixel stored | Before | After | Share | Method | |
|---|---|---|---|---|---|---|---|---|---|
| 1 | 2480 × 3508 | 300 | Grey, 256 tones | 3.2 | 6.0 MB | 3.5 MB | 7.7% | Flate → JPEG, quality 95 | checked |
| 2 | 2480 × 3508 | 300 | Grey, 256 tones | 3.2 | 6.0 MB | 3.5 MB | 7.7% | Flate → JPEG, quality 95 | checked |
| 3 | 2480 × 3508 | 300 | Grey, 256 tones | 3.2 | 6.0 MB | 3.5 MB | 7.7% | Flate → JPEG, quality 95 | checked |
| 4 | 2480 × 3508 | 300 | Grey, 256 tones | 3.2 | 6.0 MB | 3.5 MB | 7.7% | Flate → JPEG, quality 95 | checked |
| 5 | 2480 × 3508 | 300 | Grey, 256 tones | 3.2 | 6.0 MB | 3.5 MB | 7.7% | Flate → JPEG, quality 95 | checked |
| 6 | 2480 × 3508 | 300 | Grey, 256 tones | 3.2 | 6.0 MB | 3.5 MB | 7.7% | Flate → JPEG, quality 95 | checked |
| 7 | 2480 × 3508 | 300 | Grey, 256 tones | 3.2 | 6.0 MB | 3.5 MB | 7.7% | Flate → JPEG, quality 95 | checked |
| 8 | 2480 × 3508 | 300 | Grey, 256 tones | 3.2 | 6.0 MB | 3.5 MB | 7.7% | Flate → JPEG, quality 95 | checked |
| 9 | 2480 × 3508 | 300 | Grey, 256 tones | 3.2 | 6.0 MB | 3.5 MB | 7.7% | Flate → JPEG, quality 95 | checked |
| 10 | 2480 × 3508 | 300 | Grey, 256 tones | 3.2 | 6.0 MB | 3.5 MB | 7.7% | Flate → JPEG, quality 95 | checked |
| 11 | 2480 × 3508 | 300 | Grey, 256 tones | 3.2 | 6.0 MB | 3.5 MB | 7.7% | Flate → JPEG, quality 95 | checked |
| 12 | 2480 × 3508 | 300 | Grey, 256 tones | 3.2 | 6.0 MB | 3.5 MB | 7.7% | Flate → JPEG, quality 95 | checked |
| 13 | 2480 × 3508 | 300 | Grey, 256 tones | 3.2 | 6.0 MB | 3.5 MB | 7.7% | Flate → JPEG, quality 95 | checked |

</details>

<details><summary>Over 50 MB: pages with pictures, 20 pages</summary>

| Page | Pixels | dpi | Colours used | Bits per pixel stored | Before | After | Share | Method | |
|---|---|---|---|---|---|---|---|---|---|
| 1 | 2480 × 3508 | 300 | Colour | 0.85 | 1.4 MB | 0.9 MB | 2.0% | Flate → Flate, colour | no loss |
| 2 | 2480 × 3508 | 300 | Colour | 0.85 | 1.4 MB | 0.9 MB | 2.0% | Flate → Flate, colour | no loss |
| 3 | 2480 × 3508 | 300 | Colour | 0.85 | 1.4 MB | 0.9 MB | 2.0% | Flate → Flate, colour | no loss |
| 4 | 2480 × 3508 | 300 | Colour | 0.85 | 1.4 MB | 0.9 MB | 2.0% | Flate → Flate, colour | no loss |
| 5 | 2480 × 3508 | 300 | Colour | 0.85 | 1.4 MB | 0.9 MB | 2.0% | Flate → Flate, colour | no loss |
| 6 | 2480 × 3508 | 300 | Colour | 0.81 | 1.4 MB | 0.9 MB | 2.0% | Flate → JPEG, quality 95 | checked |
| 7 | 2480 × 3508 | 300 | Grey, 226 tones | 0.47 | 0.7 MB | 0.5 MB | 1.1% | Flate → Flate, grey | no loss |
| 8 | 2480 × 3508 | 300 | Grey, 226 tones | 0.47 | 0.7 MB | 0.5 MB | 1.1% | Flate → Flate, grey | no loss |
| 9 | 2480 × 3508 | 300 | Grey, 226 tones | 0.47 | 0.7 MB | 0.5 MB | 1.1% | Flate → Flate, grey | no loss |
| 10 | 2480 × 3508 | 300 | Grey, 226 tones | 0.47 | 0.7 MB | 0.5 MB | 1.1% | Flate → Flate, grey | no loss |
| 11 | 2480 × 3508 | 300 | Grey, 256 tones | 3.48 | 6.1 MB | 3.8 MB | 8.3% | Flate → JPEG, quality 95 | checked |
| 12 | 2480 × 3508 | 300 | Grey, 256 tones | 3.48 | 6.1 MB | 3.8 MB | 8.3% | Flate → JPEG, quality 95 | checked |
| 13 | 2480 × 3508 | 300 | Grey, 256 tones | 3.48 | 6.1 MB | 3.8 MB | 8.3% | Flate → JPEG, quality 95 | checked |
| 14 | 2480 × 3508 | 300 | Grey, 256 tones | 3.48 | 6.1 MB | 3.8 MB | 8.3% | Flate → JPEG, quality 95 | checked |
| 15 | 2480 × 3508 | 300 | Grey, 256 tones | 3.48 | 6.1 MB | 3.8 MB | 8.3% | Flate → JPEG, quality 95 | checked |
| 16 | 2480 × 3508 | 300 | Grey, 256 tones | 3.48 | 6.1 MB | 3.8 MB | 8.3% | Flate → JPEG, quality 95 | checked |
| 17 | 2480 × 3508 | 300 | Grey, 256 tones | 3.48 | 6.1 MB | 3.8 MB | 8.3% | Flate → JPEG, quality 95 | checked |
| 18 | 2480 × 3508 | 300 | Grey, 256 tones | 3.48 | 6.1 MB | 3.8 MB | 8.3% | Flate → JPEG, quality 95 | checked |
| 19 | 2480 × 3508 | 300 | Grey, 256 tones | 3.48 | 6.1 MB | 3.8 MB | 8.3% | Flate → JPEG, quality 95 | checked |
| 20 | 2480 × 3508 | 300 | Grey, 256 tones | 3.48 | 6.1 MB | 3.8 MB | 8.3% | Flate → JPEG, quality 95 | checked |

</details>

<details><summary>Over 50 MB: high-quality JPEG scans, 14 pages</summary>

| Page | Pixels | dpi | Colours used | Bits per pixel stored | Before | After | Share | Method | |
|---|---|---|---|---|---|---|---|---|---|
| 1 | 2480 × 3508 | 300 | Grey, 256 tones | 3.13 | 7.0 MB | 3.4 MB | 7.1% | JPEG → 32 grey tones, Flate | checked |
| 2 | 2480 × 3508 | 300 | Grey, 256 tones | 3.13 | 7.0 MB | 3.4 MB | 7.1% | JPEG → 32 grey tones, Flate | checked |
| 3 | 2480 × 3508 | 300 | Grey, 256 tones | 3.13 | 7.0 MB | 3.4 MB | 7.1% | JPEG → 32 grey tones, Flate | checked |
| 4 | 2480 × 3508 | 300 | Grey, 256 tones | 3.13 | 7.0 MB | 3.4 MB | 7.1% | JPEG → 32 grey tones, Flate | checked |
| 5 | 2480 × 3508 | 300 | Grey, 256 tones | 3.13 | 7.0 MB | 3.4 MB | 7.1% | JPEG → 32 grey tones, Flate | checked |
| 6 | 2480 × 3508 | 300 | Grey, 256 tones | 3.13 | 7.0 MB | 3.4 MB | 7.1% | JPEG → 32 grey tones, Flate | checked |
| 7 | 2480 × 3508 | 300 | Grey, 256 tones | 3.13 | 7.0 MB | 3.4 MB | 7.1% | JPEG → 32 grey tones, Flate | checked |
| 8 | 2480 × 3508 | 300 | Grey, 256 tones | 3.13 | 7.0 MB | 3.4 MB | 7.1% | JPEG → 32 grey tones, Flate | checked |
| 9 | 2480 × 3508 | 300 | Grey, 256 tones | 3.13 | 7.0 MB | 3.4 MB | 7.1% | JPEG → 32 grey tones, Flate | checked |
| 10 | 2480 × 3508 | 300 | Grey, 256 tones | 3.13 | 7.0 MB | 3.4 MB | 7.1% | JPEG → 32 grey tones, Flate | checked |
| 11 | 2480 × 3508 | 300 | Grey, 256 tones | 3.13 | 7.0 MB | 3.4 MB | 7.1% | JPEG → 32 grey tones, Flate | checked |
| 12 | 2480 × 3508 | 300 | Grey, 256 tones | 3.13 | 7.0 MB | 3.4 MB | 7.1% | JPEG → 32 grey tones, Flate | checked |
| 13 | 2480 × 3508 | 300 | Grey, 256 tones | 3.13 | 7.0 MB | 3.4 MB | 7.1% | JPEG → 32 grey tones, Flate | checked |
| 14 | 2480 × 3508 | 300 | Grey, 256 tones | 3.13 | 7.0 MB | 3.4 MB | 7.1% | JPEG → 32 grey tones, Flate | checked |

</details>

<details><summary>Over 50 MB, cannot be saved: random colour pixels, 6 pages</summary>

| Page | Pixels | dpi | Colours used | Bits per pixel stored | Before | After | Share | Method | |
|---|---|---|---|---|---|---|---|---|---|
| 1 | 1700 × 2000 | 171 | Colour | 24.01 | 10.2 MB | 10.2 MB | 16.7% | Flate → Flate, unchanged | no loss |
| 2 | 1700 × 2000 | 171 | Colour | 24.01 | 10.2 MB | 10.2 MB | 16.7% | Flate → Flate, unchanged | no loss |
| 3 | 1700 × 2000 | 171 | Colour | 24.01 | 10.2 MB | 10.2 MB | 16.7% | Flate → Flate, unchanged | no loss |
| 4 | 1700 × 2000 | 171 | Colour | 24.01 | 10.2 MB | 10.2 MB | 16.7% | Flate → Flate, unchanged | no loss |
| 5 | 1700 × 2000 | 171 | Colour | 24.01 | 10.2 MB | 10.2 MB | 16.7% | Flate → Flate, unchanged | no loss |
| 6 | 1700 × 2000 | 171 | Colour | 24.01 | 10.2 MB | 10.2 MB | 16.7% | Flate → Flate, unchanged | no loss |

</details>

## Versions tried for the large documents

| Document | Compression | Size | Images made smaller | Refused by the quality check |
|---|---|---|---|---|
| Over 50 MB: grey 300 dpi scans on grainy paper, 13 pages | Lossless: the same pixels, stored better | 77.0 MB | 13 | 0 |
| Over 50 MB: grey 300 dpi scans on grainy paper, 13 pages | 64 grey tones, or JPEG at quality 95 | 45.2 MB | 13 | 0 |
| Over 50 MB: pages with pictures, 20 pages | Lossless: the same pixels, stored better | 67.6 MB | 20 | 0 |
| Over 50 MB: pages with pictures, 20 pages | 64 grey tones, or JPEG at quality 95 | 45.4 MB | 11 | 0 |
| Over 50 MB: high-quality JPEG scans, 14 pages | Lossless: the same pixels, stored better | 84.5 MB | 14 | 0 |
| Over 50 MB: high-quality JPEG scans, 14 pages | 64 grey tones, or JPEG at quality 95 | 59.5 MB | 14 | 0 |
| Over 50 MB: high-quality JPEG scans, 14 pages | 32 grey tones, or JPEG at quality 92 | 47.7 MB | 14 | 0 |
| Over 50 MB, cannot be saved: random colour pixels, 6 pages | Lossless: the same pixels, stored better | 61.2 MB | 0 | 0 |
| Over 50 MB, cannot be saved: random colour pixels, 6 pages | 64 grey tones, or JPEG at quality 95 | 61.2 MB | 0 | 6 |
| Over 50 MB, cannot be saved: random colour pixels, 6 pages | 32 grey tones, or JPEG at quality 92 | 61.2 MB | 0 | 6 |
| Over 50 MB, cannot be saved: random colour pixels, 6 pages | 16 grey tones, or JPEG at quality 88 | 61.2 MB | 0 | 6 |

## Small PDF: one black-and-white page, page 1

1240 × 1754 pixels, 150 dpi, black and white. Flate → JBIG2, every pixel exact, 60 KB → 8 KB. Displayed at 200%: identical.

| | Before compression | After |
|---|---|---|
| Full page | ![](img/1-1-before.png) | ![](img/1-1-after.png) |
| 100% | ![](img/1-1-before-100.png) | ![](img/1-1-after-100.png) |
| 200% | ![](img/1-1-before-200.png) | ![](img/1-1-after-200.png) |

## Fax-coded (CCITT) scan, 2 pages, page 1

2480 × 3508 pixels, 300 dpi, black and white. CCITT fax → JBIG2, every pixel exact, 26 KB → 18 KB. Displayed at 200%: identical.

| | Before compression | After |
|---|---|---|
| Full page | ![](img/2-1-before.png) | ![](img/2-1-after.png) |
| 100% | ![](img/2-1-before-100.png) | ![](img/2-1-after-100.png) |
| 200% | ![](img/2-1-before-200.png) | ![](img/2-1-after-200.png) |

## Fax-coded (CCITT) scan, 2 pages, page 2

1240 × 1754 pixels, 150 dpi, black and white. CCITT fax → JBIG2, every pixel exact, 14 KB → 8 KB. Displayed at 200%: identical.

| | Before compression | After |
|---|---|---|
| Full page | ![](img/2-2-before.png) | ![](img/2-2-after.png) |
| 100% | ![](img/2-2-before-100.png) | ![](img/2-2-after-100.png) |
| 200% | ![](img/2-2-before-200.png) | ![](img/2-2-after-200.png) |

## Text as text, no images, turned page, page 1

No image → Unchanged, 0 KB → 0 KB. Displayed at 200%: identical.

| | Before compression | After |
|---|---|---|
| Full page | ![](img/3-1-before.png) | ![](img/3-1-after.png) |
| 100% | ![](img/3-1-before-100.png) | ![](img/3-1-after-100.png) |
| 200% | ![](img/3-1-before-200.png) | ![](img/3-1-after-200.png) |

## Text as text, no images, turned page, page 2

No image → Unchanged, 0 KB → 0 KB. Displayed at 200%: identical.

| | Before compression | After |
|---|---|---|
| Full page | ![](img/3-2-before.png) | ![](img/3-2-after.png) |
| 100% | ![](img/3-2-before-100.png) | ![](img/3-2-after-100.png) |
| 200% | ![](img/3-2-before-200.png) | ![](img/3-2-after-200.png) |

## Mixed: 150, 300 and 600 dpi; grey, picture, colour, page 1

1240 × 1754 pixels, 150 dpi, grey. Flate → Flate, grey, 0.1 MB → 0.1 MB. Displayed at 200%: identical.

| | Before compression | After |
|---|---|---|
| Full page | ![](img/4-1-before.png) | ![](img/4-1-after.png) |
| 100% | ![](img/4-1-before-100.png) | ![](img/4-1-after-100.png) |
| 200% | ![](img/4-1-before-200.png) | ![](img/4-1-after-200.png) |

## Mixed: 150, 300 and 600 dpi; grey, picture, colour, page 2

2480 × 3508 pixels, 300 dpi, grey. Flate → Flate, grey, 0.7 MB → 0.5 MB. Displayed at 200%: identical.

| | Before compression | After |
|---|---|---|
| Full page | ![](img/4-2-before.png) | ![](img/4-2-after.png) |
| 100% | ![](img/4-2-before-100.png) | ![](img/4-2-after-100.png) |
| 200% | ![](img/4-2-before-200.png) | ![](img/4-2-after-200.png) |

## Mixed: 150, 300 and 600 dpi; grey, picture, colour, page 3

1240 × 1754 pixels, 150 dpi, colour. Flate → Flate, colour, 0.5 MB → 0.3 MB. Displayed at 200%: identical.

| | Before compression | After |
|---|---|---|
| Full page | ![](img/4-3-before.png) | ![](img/4-3-after.png) |
| 100% | ![](img/4-3-before-100.png) | ![](img/4-3-after-100.png) |
| 200% | ![](img/4-3-before-200.png) | ![](img/4-3-after-200.png) |

## Over 50 MB: 600 dpi black-and-white, saved in colour, page 1

4960 × 7016 pixels, 600 dpi, black and white. Uncompressed → JBIG2, every pixel exact, 104.4 MB → 33 KB. Displayed at 200%: identical.

| | Before compression | After |
|---|---|---|
| Full page | ![](img/5-1-before.png) | ![](img/5-1-after.png) |
| 100% | ![](img/5-1-before-100.png) | ![](img/5-1-after-100.png) |
| 200% | ![](img/5-1-before-200.png) | ![](img/5-1-after-200.png) |

## Over 50 MB: grey 300 dpi scans on grainy paper, 13 pages, page 1

2480 × 3508 pixels, 300 dpi, grey. Flate → JPEG, quality 95, 6.0 MB → 3.5 MB. Displayed at 200%: largest pixel change 32, 42.9 dB.

| | Before compression | After |
|---|---|---|
| Full page | ![](img/6-1-before.png) | ![](img/6-1-after.png) |
| 100% | ![](img/6-1-before-100.png) | ![](img/6-1-after-100.png) |
| 200% | ![](img/6-1-before-200.png) | ![](img/6-1-after-200.png) |

## Over 50 MB: grey 300 dpi scans on grainy paper, 13 pages, page 5

2480 × 3508 pixels, 300 dpi, grey. Flate → JPEG, quality 95, 6.0 MB → 3.5 MB. Displayed at 200%: largest pixel change 32, 42.9 dB.

| | Before compression | After |
|---|---|---|
| Full page | ![](img/6-5-before.png) | ![](img/6-5-after.png) |
| 100% | ![](img/6-5-before-100.png) | ![](img/6-5-after-100.png) |
| 200% | ![](img/6-5-before-200.png) | ![](img/6-5-after-200.png) |

## Over 50 MB: grey 300 dpi scans on grainy paper, 13 pages, page 9

2480 × 3508 pixels, 300 dpi, grey. Flate → JPEG, quality 95, 6.0 MB → 3.5 MB. Displayed at 200%: largest pixel change 32, 42.9 dB.

| | Before compression | After |
|---|---|---|
| Full page | ![](img/6-9-before.png) | ![](img/6-9-after.png) |
| 100% | ![](img/6-9-before-100.png) | ![](img/6-9-after-100.png) |
| 200% | ![](img/6-9-before-200.png) | ![](img/6-9-after-200.png) |

## Over 50 MB: pages with pictures, 20 pages, page 1

2480 × 3508 pixels, 300 dpi, colour. Flate → Flate, colour, 1.4 MB → 0.9 MB. Displayed at 200%: identical.

| | Before compression | After |
|---|---|---|
| Full page | ![](img/7-1-before.png) | ![](img/7-1-after.png) |
| 100% | ![](img/7-1-before-100.png) | ![](img/7-1-after-100.png) |
| 200% | ![](img/7-1-before-200.png) | ![](img/7-1-after-200.png) |

## Over 50 MB: pages with pictures, 20 pages, page 7

2480 × 3508 pixels, 300 dpi, grey. Flate → Flate, grey, 0.7 MB → 0.5 MB. Displayed at 200%: identical.

| | Before compression | After |
|---|---|---|
| Full page | ![](img/7-7-before.png) | ![](img/7-7-after.png) |
| 100% | ![](img/7-7-before-100.png) | ![](img/7-7-after-100.png) |
| 200% | ![](img/7-7-before-200.png) | ![](img/7-7-after-200.png) |

## Over 50 MB: pages with pictures, 20 pages, page 13

2480 × 3508 pixels, 300 dpi, grey. Flate → JPEG, quality 95, 6.1 MB → 3.8 MB. Displayed at 200%: largest pixel change 28, 42.7 dB.

| | Before compression | After |
|---|---|---|
| Full page | ![](img/7-13-before.png) | ![](img/7-13-after.png) |
| 100% | ![](img/7-13-before-100.png) | ![](img/7-13-after-100.png) |
| 200% | ![](img/7-13-before-200.png) | ![](img/7-13-after-200.png) |

## Over 50 MB: high-quality JPEG scans, 14 pages, page 1

2480 × 3508 pixels, 300 dpi, grey. JPEG → 32 grey tones, Flate, 7.0 MB → 3.4 MB. Displayed at 200%: largest pixel change 5, 45.1 dB.

| | Before compression | After |
|---|---|---|
| Full page | ![](img/8-1-before.png) | ![](img/8-1-after.png) |
| 100% | ![](img/8-1-before-100.png) | ![](img/8-1-after-100.png) |
| 200% | ![](img/8-1-before-200.png) | ![](img/8-1-after-200.png) |

## Over 50 MB: high-quality JPEG scans, 14 pages, page 5

2480 × 3508 pixels, 300 dpi, grey. JPEG → 32 grey tones, Flate, 7.0 MB → 3.4 MB. Displayed at 200%: largest pixel change 5, 45.1 dB.

| | Before compression | After |
|---|---|---|
| Full page | ![](img/8-5-before.png) | ![](img/8-5-after.png) |
| 100% | ![](img/8-5-before-100.png) | ![](img/8-5-after-100.png) |
| 200% | ![](img/8-5-before-200.png) | ![](img/8-5-after-200.png) |

## Over 50 MB: high-quality JPEG scans, 14 pages, page 9

2480 × 3508 pixels, 300 dpi, grey. JPEG → 32 grey tones, Flate, 7.0 MB → 3.4 MB. Displayed at 200%: largest pixel change 5, 45.1 dB.

| | Before compression | After |
|---|---|---|
| Full page | ![](img/8-9-before.png) | ![](img/8-9-after.png) |
| 100% | ![](img/8-9-before-100.png) | ![](img/8-9-after-100.png) |
| 200% | ![](img/8-9-before-200.png) | ![](img/8-9-after-200.png) |

## Over 50 MB, cannot be saved: random colour pixels, 6 pages, page 1

1700 × 2000 pixels, 171 dpi, colour. Flate → Flate, unchanged, 10.2 MB → 10.2 MB. Displayed at 200%: identical. Refused: small dots or thin strokes would change, too much compression noise, single pixels would change strongly.

| | Before compression | After |
|---|---|---|
| Full page | ![](img/9-1-before.png) | ![](img/9-1-after.png) |
| 100% | ![](img/9-1-before-100.png) | ![](img/9-1-after-100.png) |
| 200% | ![](img/9-1-before-200.png) | ![](img/9-1-after-200.png) |

## Over 50 MB, cannot be saved: random colour pixels, 6 pages, page 3

1700 × 2000 pixels, 171 dpi, colour. Flate → Flate, unchanged, 10.2 MB → 10.2 MB. Displayed at 200%: identical. Refused: small dots or thin strokes would change, too much compression noise, single pixels would change strongly.

| | Before compression | After |
|---|---|---|
| Full page | ![](img/9-3-before.png) | ![](img/9-3-after.png) |
| 100% | ![](img/9-3-before-100.png) | ![](img/9-3-after-100.png) |
| 200% | ![](img/9-3-before-200.png) | ![](img/9-3-after-200.png) |

## Over 50 MB, cannot be saved: random colour pixels, 6 pages, page 5

1700 × 2000 pixels, 171 dpi, colour. Flate → Flate, unchanged, 10.2 MB → 10.2 MB. Displayed at 200%: identical. Refused: small dots or thin strokes would change, too much compression noise, single pixels would change strongly.

| | Before compression | After |
|---|---|---|
| Full page | ![](img/9-5-before.png) | ![](img/9-5-after.png) |
| 100% | ![](img/9-5-before-100.png) | ![](img/9-5-after-100.png) |
| 200% | ![](img/9-5-before-200.png) | ![](img/9-5-after-200.png) |
