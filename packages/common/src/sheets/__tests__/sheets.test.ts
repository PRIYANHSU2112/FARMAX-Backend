import { describe, expect, it } from 'vitest';

import { SheetError, readCsv, readSheet, readXlsx, workbook, zip } from '../index.js';

/** Minimal XLSX with shared (one rich) strings, as Excel writes them. */
const excel = (rows: string): Buffer =>
  zip([
    [
      'xl/workbook.xml',
      '<workbook><sheets><sheet name="Products" sheetId="1" r:id="rId1"/></sheets></workbook>',
    ],
    [
      'xl/_rels/workbook.xml.rels',
      '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
    ],
    [
      'xl/sharedStrings.xml',
      '<sst><si><t>Product name</t></si><si><r><t>Bra</t></r><r><t>nd</t></r></si><si><t>Lasota &amp; IB</t></si></sst>',
    ],
    ['xl/worksheets/sheet1.xml', `<worksheet><sheetData>${rows}</sheetData></worksheet>`],
  ]);

describe('sheets', () => {
  it('writes numbers, escaped text and styled cells that read back the same', () => {
    const file = workbook([
      {
        name: 'Summary',
        rows: [
          ['Metric', 'Value'],
          ['Impressions', 142380],
          ['A & B <c>', null],
          [
            { value: 'Total', bold: true },
            { value: 1234.5, bold: true, money: true },
          ],
        ],
      },
    ]);
    expect(file.subarray(0, 2).toString()).toBe('PK');
    expect(readSheet(file)).toEqual([
      ['Metric', 'Value'],
      ['Impressions', '142380'],
      ['A & B <c>'],
      ['Total', '1234.5'],
    ]);
  });

  it('reads CSV with quotes, doubled quotes, CRLF and BOM', () => {
    expect(readSheet(Buffer.from('\uFEFFa,"b, c","say ""hi"""\r\n1,2,3\n'))).toEqual([
      ['a', 'b, c', 'say "hi"'],
      ['1', '2', '3'],
    ]);
    expect(() => readCsv(Buffer.from('a,"open'))).toThrow(SheetError);
  });

  it('reads the first XLSX sheet: shared (rich) strings, inline strings, numbers, gaps', () => {
    const grid = readXlsx(
      excel(
        '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>' +
          '<row r="3"><c r="A3" t="s"><v>2</v></c><c r="C3"><v>18</v></c><c r="D3" t="inlineStr"><is><t>x &lt; y</t></is></c></row>',
      ),
    );
    expect(grid).toEqual([['Product name', 'Brand'], [], ['Lasota & IB', '', '18', 'x < y']]);
  });

  it('refuses a file that is not a zip', () => {
    expect(() => readXlsx(Buffer.from('not a zip at all, just text'))).toThrow(SheetError);
  });
});
