import { isDeepStrictEqual } from 'node:util';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import raw from './browser-catalog.json';

// Generated from the locked MCP via scripts/browser-catalog.mjs --write.
export function validateBrowserCatalog(
  tools: readonly { name: string; inputSchema: unknown }[],
): void {
  if (
    tools.length !== raw.length ||
    raw.some(
      (expected) =>
        !isDeepStrictEqual(
          tools.find((tool) => tool.name === expected.name)?.inputSchema,
          expected.inputSchema,
        ),
    )
  )
    throw new Error('BROWSER_CATALOG_MISMATCH');
}

const hints: Record<string, string> = {
  browser_close:
    'Close all browser tabs of this conversation. Use browser_tabs action close for one tab.',
  browser_tabs:
    'After switching tabs, request a fresh snapshot. Never reuse a reference from another page.',
  browser_fill_form:
    'Group independent fields. For dependent fields wait for their actual condition and refresh the snapshot.',
  browser_run_code:
    'A dialog can interrupt a script. Handle that dialog before continuing. Never replay an interrupted submission.',
  browser_click:
    'Verify the resulting page before a further submission. Do not repeat an action with an unknown outcome.',
};
export const browserTools: Tool[] = (raw as unknown as Tool[])
  .filter((t) => t.name !== 'browser_install')
  .map((tool) => {
    if (
      tool.name === 'browser_handle_dialog' ||
      tool.name === 'browser_file_upload'
    )
      return {
        ...tool,
        inputSchema: {
          ...tool.inputSchema,
          properties: {
            ...tool.inputSchema.properties,
            modalRef: {
              type: 'string',
              description:
                'Use the modalRef returned with the current prompt. Never reuse a previous value.',
            },
          },
        },
      };
    if (tool.name === 'browser_navigate')
      return {
        ...tool,
        inputSchema: {
          ...tool.inputSchema,
          properties: {
            ...tool.inputSchema.properties,
            headless: {
              type: 'boolean',
              description:
                'First open only. Default visible. Set true only for explicitly requested windowless browsing.',
            },
          },
        },
      };
    if (!hints[tool.name]) return tool;
    return {
      ...tool,
      description:
        tool.name === 'browser_close'
          ? hints[tool.name]
          : tool.description + ' ' + hints[tool.name],
    };
  });
