import { Fragment, memo, useMemo, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { RootContent } from 'mdast';
import { parseReleaseMarkdown } from '../../../shared/releaseMarkdown';
import {
  AlertIcon, ArrowRightIcon, CodeIcon, EmptyCircleIcon, GaugeIcon, InfoIcon,
  LayersIcon, MinusIcon, NotebookIcon, ShieldCheckIcon, SlidersIcon, SparklesIcon, WrenchIcon,
} from '@/components/icons';

const icons = {
  Added: SparklesIcon, Changed: SlidersIcon, Fixed: WrenchIcon, Improved: SlidersIcon,
  Performance: GaugeIcon, Security: ShieldCheckIcon, Breaking: AlertIcon, Migration: ArrowRightIcon,
  Hotfix: WrenchIcon, Removed: MinusIcon, 'Known Issues': InfoIcon, Notes: NotebookIcon,
  Technical: CodeIcon, Developer: CodeIcon, Internal: LayersIcon,
};


function plain(node: RootContent): string {
  if ('children' in node) return node.children.map(plain).join('');
  return 'value' in node ? node.value : '';
}

function sections(source: string) {
  const groups: { title: string; nodes: RootContent[] }[] = [{ title: '', nodes: [] }];
  for (const node of parseReleaseMarkdown(source)) {
    if (node.type === 'heading') {
      groups.push({ title: plain(node).trim(), nodes: [] });
    } else if (node.type !== 'paragraph' || !/^详见\s*[:：]\s*specs\/prd\//.test(plain(node))) {
      groups[groups.length - 1].nodes.push(node);
    }
  }
  return groups.filter(group => group.nodes.some(node => plain(node).trim()));
}

type OpenLink = (url: string) => void;

// Deliberately exclude chat's file handlers, raw HTML, remote media, tools
// and custom protocols. No untrusted node contributes native DOM attributes.
function renderNodes(nodes: RootContent[], open: OpenLink, depth = 0): ReactNode {
  function render(node: RootContent): ReactNode {
    if (depth > 32) return null;
    const children = () => 'children' in node && renderNodes(node.children, open, depth + 1);
    switch (node.type) {
      case 'text': return node.value;
      case 'strong': return <strong>{children()}</strong>;
      case 'emphasis': return <em>{children()}</em>;
      case 'delete': return <del>{children()}</del>;
      case 'inlineCode': return <code>{node.value}</code>;
      case 'code': return <p><code>{node.value}</code></p>;
      case 'break': return <br />;
      case 'paragraph': return <p>{children()}</p>;
      case 'blockquote': return <blockquote className="rn-note">{children()}</blockquote>;
      case 'linkReference': return children();
      case 'link': {
        if (!/^https?:\/\//i.test(node.url)) return children();
        let href: URL;
        try {
          href = new URL(node.url);
        } catch {
          return children();
        }
        if (href.username || href.password) return children();
        return <a href={href.href} draggable={false} onClick={event => {
          event.preventDefault();
          if (window.getSelection()?.isCollapsed !== false) open(href.href);
        }} onAuxClick={event => event.preventDefault()}>{children()}</a>;
      }
      case 'list': return <ul className={depth ? 'rn-sub' : undefined}>{children()}</ul>;
      case 'listItem': {
        const [first, ...rest] = node.children;
        const heading = first?.type === 'paragraph' && first.children[0];
        if (!heading || heading.type !== 'strong' || first.type !== 'paragraph') {
          return <li className={depth === 1 ? 'rn-entry' : undefined}>{children()}</li>;
        }
        const title = heading.children.slice();
        const last = title.at(-1);
        if (last?.type === 'text') title[title.length - 1] = { ...last, value: last.value.replace(/[。.:：]$/, '') };
        const summary = first.children.slice(1);
        const lead = summary[0];
        if (lead?.type === 'text') summary[0] = { ...lead, value: lead.value.replace(/^[\s:：]+/, '') };
        return <li className={depth === 1 ? 'rn-entry' : undefined}>
          <strong className="rn-entry-title">{renderNodes(title, open, depth + 1)}</strong>
          {summary.some(n => plain(n).trim()) && <p>{renderNodes(summary, open, depth + 1)}</p>}
          {renderNodes(rest, open, depth + 1)}
        </li>;
      }
      default: return null;
    }
  }
  return nodes.map((node, i) => <Fragment key={i}>{render(node)}</Fragment>);
}

export const ReleaseBody = memo(function ReleaseBody({ markdown, onLink }: { markdown: string; onLink: OpenLink }) {
  const { t } = useTranslation('app');
  const groups = useMemo(() => sections(markdown), [markdown]);
  return <>{groups.map(({ title, nodes }, i) => {
    const known = Object.hasOwn(icons, title) ? title as keyof typeof icons : null;
    const Icon = known ? icons[known] : EmptyCircleIcon;
    return <section key={i} className="rn-group">
      {title && <h4><Icon size={18} strokeWidth={2.4} />{known ? t(`releaseNotes.groups.${known}`) : title}</h4>}
      {renderNodes(nodes, onLink)}
    </section>;
  })}</>;
});
