import type { ProviderId } from './types.ts';

/**
 * Display metadata for each native provider. Typed as `Record<ProviderId, …>` so
 * that adding a provider to `ProviderId` fails type-checking until it has labels.
 */
export const providerLabels: Record<ProviderId, {
  /** Full product name, e.g. in settings and the workbench. */
  name: string;
  /** Compact label for dense lists. */
  short: string;
  /** Label and badge text in the 3D office. */
  office: string;
  officeBadge: string;
  /** Accent colour of the desk marker in the 3D office. */
  officeColor: string;
  /** Glyph shown beside the provider name. */
  symbol: string;
}> = {
  claude: { name: 'Claude Code', short: 'Claude', office: 'Claude', officeBadge: 'CLAUDE', officeColor: '#e7ba98', symbol: '✳' },
  codex: { name: 'Codex', short: 'Codex', office: 'GPT / Codex', officeBadge: 'GPT / CODEX', officeColor: '#b7d5c9', symbol: '◇' },
};

/** Every provider id, in display order. Derived from `providerLabels`, so it is always complete. */
export const PROVIDER_IDS = Object.keys(providerLabels) as ProviderId[];
