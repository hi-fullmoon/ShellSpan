import { describe, expect, it } from 'vitest';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import { remarkAutolinkBoundaries } from '../markdown-autolink';

interface TestNode {
  type: string;
  value?: string;
  url?: string;
  children?: TestNode[];
}

function parseMarkdown(source: string): TestNode {
  const processor = unified().use(remarkParse).use(remarkGfm).use(remarkAutolinkBoundaries);
  const parsed = processor.parse(source);
  return processor.runSync(parsed) as unknown as TestNode;
}

function collectLinks(node: TestNode): Array<{ url: string; text: string }> {
  const links: Array<{ url: string; text: string }> = [];
  const walk = (current: TestNode): void => {
    if (current.type === 'link') {
      const text = (current.children ?? []).map((child) => child.value ?? '').join('');
      links.push({ url: current.url ?? '', text });
      return;
    }
    current.children?.forEach(walk);
  };
  walk(node);
  return links;
}

function collectNodeTypes(node: TestNode): string[] {
  const types: string[] = [];
  const walk = (current: TestNode): void => {
    types.push(current.type);
    current.children?.forEach(walk);
  };
  walk(node);
  return types;
}

describe('remarkAutolinkBoundaries', () => {
  it('stops bare URLs before fullwidth punctuation and CJK prose', () => {
    const source =
      '放通后浏览器访问 https://8.216.9.10:8443/bijie-report/（首次会提示证书不受信任，点“高级 → 继续前往”即可）。完成后选择下方继续验证。';
    expect(collectLinks(parseMarkdown(source))).toEqual([
      {
        url: 'https://8.216.9.10:8443/bijie-report/',
        text: 'https://8.216.9.10:8443/bijie-report/',
      },
    ]);
  });

  it('handles URLs wrapped in CJK brackets, fullwidth quotes, or followed by CJK text', () => {
    expect(collectLinks(parseMarkdown('（https://example.com/a）'))).toEqual([
      { url: 'https://example.com/a', text: 'https://example.com/a' },
    ]);
    expect(collectLinks(parseMarkdown('【https://example.com/a】'))).toEqual([
      { url: 'https://example.com/a', text: 'https://example.com/a' },
    ]);
    expect(collectLinks(parseMarkdown('（www.example.com/a）'))).toEqual([
      { url: 'http://www.example.com/a', text: 'www.example.com/a' },
    ]);
    expect(collectLinks(parseMarkdown('（www.example.com/a，www.example.com/b）'))).toEqual([
      { url: 'http://www.example.com/a', text: 'www.example.com/a' },
      { url: 'http://www.example.com/b', text: 'www.example.com/b' },
    ]);
    expect(collectLinks(parseMarkdown('（www.example.com/a，访问www.example.com/b）'))).toEqual([
      { url: 'http://www.example.com/a', text: 'www.example.com/a' },
    ]);
    expect(collectLinks(parseMarkdown('访问 http://localhost:8080即可'))).toEqual([
      { url: 'http://localhost:8080', text: 'http://localhost:8080' },
    ]);
    expect(collectLinks(parseMarkdown('访问 https://example.com查看结果'))).toEqual([
      { url: 'https://example.com', text: 'https://example.com' },
    ]);
    expect(collectLinks(parseMarkdown('访问 https://example.com/app🚀完成'))).toEqual([
      { url: 'https://example.com/app', text: 'https://example.com/app' },
    ]);
  });

  it('keeps trailing ASCII punctuation rules and subsequent inline Markdown intact', () => {
    expect(collectLinks(parseMarkdown('访问 https://example.com/a.）'))).toEqual([
      { url: 'https://example.com/a', text: 'https://example.com/a' },
    ]);
    expect(collectLinks(parseMarkdown('访问 (https://example.com/a(1))（说明）'))).toEqual([
      { url: 'https://example.com/a(1)', text: 'https://example.com/a(1)' },
    ]);
    expect(collectLinks(parseMarkdown('访问 https://example.com/a，https://example.com/b'))).toEqual([
      { url: 'https://example.com/a', text: 'https://example.com/a' },
      { url: 'https://example.com/b', text: 'https://example.com/b' },
    ]);

    const withStrong = parseMarkdown('访问 https://example.com/a，**然后继续**');
    expect(collectLinks(withStrong)).toEqual([
      { url: 'https://example.com/a', text: 'https://example.com/a' },
    ]);
    expect(collectNodeTypes(withStrong)).toContain('strong');

    const withMarkdownLink = parseMarkdown('访问 https://example.com/a，[文档](https://b.com)');
    expect(collectLinks(withMarkdownLink)).toEqual([
      { url: 'https://example.com/a', text: 'https://example.com/a' },
      { url: 'https://b.com', text: '文档' },
    ]);

    const withInlineCode = parseMarkdown('访问 https://example.com/a`code`');
    expect(collectLinks(withInlineCode)).toEqual([
      { url: 'https://example.com/a', text: 'https://example.com/a' },
    ]);
    expect(collectNodeTypes(withInlineCode)).toContain('inlineCode');
  });

  it('does not alter explicit Markdown links or angle-bracket autolinks with Unicode paths', () => {
    expect(collectLinks(parseMarkdown('看 [中文文档](https://zh.wikipedia.org/wiki/中国)'))).toEqual([
      { url: 'https://zh.wikipedia.org/wiki/中国', text: '中文文档' },
    ]);
    expect(collectLinks(parseMarkdown('看 <https://zh.wikipedia.org/wiki/中国>'))).toEqual([
      { url: 'https://zh.wikipedia.org/wiki/中国', text: 'https://zh.wikipedia.org/wiki/中国' },
    ]);
  });

  it('does not create broken links when only CJK text follows a protocol', () => {
    expect(collectLinks(parseMarkdown('https://（空）'))).toEqual([]);
    expect(collectLinks(parseMarkdown('http://中文'))).toEqual([]);
  });
});
