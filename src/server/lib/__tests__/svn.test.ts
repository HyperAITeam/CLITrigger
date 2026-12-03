import { describe, it, expect } from 'vitest';
import { decodeSvnOutput } from '../svn.js';

const cp949 = new TextDecoder('euc-kr');
// "Index: 한글.txt" as svn prints it on a Korean Windows console (CP949).
const header = Buffer.from([...Buffer.from('Index: '), 0xc7, 0xd1, 0xb1, 0xdb, ...Buffer.from('.txt')]);

describe('decodeSvnOutput', () => {
  it('decodes code-page lines and keeps UTF-8 file content in the same output', () => {
    const output = Buffer.concat([header, Buffer.from('\r\n+가나다\n')]);
    expect(decodeSvnOutput(output, cp949)).toBe('Index: 한글.txt\r\n+가나다\n');
  });

  it('leaves all-UTF-8 output (svn --xml) untouched', () => {
    const xml = '<entry path="C:/wc/한글 파일.txt">\n';
    expect(decodeSvnOutput(Buffer.from(xml), cp949)).toBe(xml);
  });

  it('falls back to lossy UTF-8 without a code-page decoder', () => {
    expect(decodeSvnOutput(header, null)).toContain('Index: ');
  });
});
