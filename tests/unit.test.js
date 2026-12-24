import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { layoutPage } from '../server/pipeline/stages/imagesToPdf.js';
import { sniffType, isAcceptedExtension } from '../server/utils/fileTypes.js';
import { contentDisposition, sanitizeFileName } from '../server/utils/format.js';
import { parseOptions } from '../server/pipeline/options.js';
import { outputFileName } from '../server/services/jobRunner.js';

describe('layoutPage', () => {
  it('fits portrait images into A4 portrait without distortion', () => {
    const l = layoutPage(1000, 2000, 'a4');
    assert.equal(l.pageWidth, 595.28);
    assert.ok(Math.abs(l.drawWidth / l.drawHeight - 0.5) < 1e-9, 'aspect ratio preserved');
    assert.ok(l.drawWidth <= l.pageWidth && l.drawHeight <= l.pageHeight, 'no cropping');
    assert.ok(Math.abs(l.x - (l.pageWidth - l.drawWidth) / 2) < 1e-9, 'centred');
  });
  it('switches to landscape for wide images', () => {
    const l = layoutPage(3000, 2000, 'a4');
    assert.ok(l.pageWidth > l.pageHeight);
    assert.ok(Math.abs(l.drawWidth / l.drawHeight - 1.5) < 1e-9);
  });
  it('uses embedded DPI for original size, defaulting to 300', () => {
    assert.equal(layoutPage(600, 600, 'original', 600).pageWidth, 72);
    assert.equal(layoutPage(600, 600, 'original', 72).pageWidth, 144);
  });
  it('caps huge original pages at the PDF maximum', () => {
    const l = layoutPage(100000, 50000, 'original', 300);
    assert.ok(l.pageWidth <= 14400 && Math.abs(l.pageWidth / l.pageHeight - 2) < 1e-9);
  });
});

describe('file types', () => {
  it('sniffs content', () => {
    assert.equal(sniffType(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), 'jpeg');
    assert.equal(sniffType(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), 'png');
    assert.equal(sniffType(Buffer.from('%PDF-1.7 ...')), 'pdf');
    assert.equal(sniffType(Buffer.from('GIF89a......')), null);
  });
  it('checks extensions case-insensitively', () => {
    assert.ok(isAcceptedExtension('A.JPEG'));
    assert.ok(!isAcceptedExtension('a.gif'));
    assert.ok(!isAcceptedExtension('pdf'));
  });
});

describe('helpers', () => {
  it('sanitises names and builds safe headers', () => {
    assert.equal(sanitizeFileName('../../etc/passwd'), 'passwd');
    assert.equal(sanitizeFileName('a<b>:c?.pdf'), 'abc.pdf');
    assert.match(contentDisposition('சுவடி.pdf'), /filename="_____\.pdf"; filename\*=UTF-8''/);
  });
  it('validates options', () => {
    assert.deepEqual(parseOptions({}), { pageSize: 'a4', enhancement: 'none' });
    assert.equal(parseOptions({ enhancement: 'adaptive' }).enhancement, 'adaptive');
    assert.throws(() => parseOptions({ enhancement: 'magic' }));
    assert.throws(() => parseOptions({ pageSize: 'x' }));
    assert.throws(() => parseOptions([]));
  });
  it('derives output names', () => {
    assert.equal(outputFileName([{ kind: 'pdf', name: 'Report.pdf' }]), 'Report_formatted.pdf');
    assert.equal(outputFileName([{ kind: 'image', name: 'a.jpg', relativePath: 'a.jpg' }, { kind: 'image', name: 'b.jpg' }]), 'a-and-1-more_formatted.pdf');
  });
});
