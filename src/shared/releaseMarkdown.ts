import type { RootContent } from 'mdast';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';

const markdown = unified().use(remarkParse).use(remarkGfm);

export function parseReleaseMarkdown(source: string) {
  return markdown.parse(source).children;
}

// Inspect top-level Markdown nodes only. A code example can itself contain
// a version heading or separator. Lists may be ordered or unordered.
export function validReleaseGroups(body: RootContent[]) {
  if (!body.some(node => node.type === 'heading') || body.at(-1)?.type === 'thematicBreak') return false;
  return body.every((node, index) => {
    if (node.type !== 'heading') return true;
    const next = body[index + 1];
    return node.depth === 3 && node.children.length > 0 && next?.type === 'list'
      && next.children.length > 0 && next.children.every(item => item.children.length > 0);
  });
}
