import type { Icon } from '@modelcontextprotocol/sdk/types.js';

/**
 * packages/remote/assets/icons/xyte-64.png, embedded: a stdio server has no URL to serve it from.
 * http-transport.test.ts checks that the two stay the same.
 */
const ICON_PNG_BASE64 =
  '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';

export const EMBEDDED_ICONS: Icon[] = [
  { src: `data:image/png;base64,${ICON_PNG_BASE64}`, mimeType: 'image/png', sizes: ['64x64'] }
];
