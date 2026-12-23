import type { RemoteSubStyle } from './serverTypes';

export const subtitleSizes = [
  { value: 'small', label: 'S', name: 'Small' },
  { value: 'medium', label: 'M', name: 'Medium' },
  { value: 'large', label: 'L', name: 'Large' },
  { value: 'xlarge', label: 'XL', name: 'Extra large' },
] as const;

export const subtitleWindows = [
  { value: 'none', label: 'None' },
  { value: 'shadow', label: 'Shadow' },
  { value: 'translucent', label: 'Dim' },
  { value: 'solid', label: 'Solid' },
] as const;

export const defaultAppearance: RemoteSubStyle = { size: 'medium', background: 'shadow' };

/** Only these two choices travel with a profile. Never forward a device font or other player options. */
export function subtitleAppearance(input: unknown): RemoteSubStyle | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return;
  const value = input as Partial<RemoteSubStyle>;
  const size = subtitleSizes.find(s => s.value === value.size)?.value;
  const background = subtitleWindows.find(s => s.value === value.background)?.value;
  if (size && background) return { size, background };
}

export function sameAppearance(actual: unknown, expected: RemoteSubStyle) {
  const value = subtitleAppearance(actual);
  return !!value && value.size === expected.size && value.background === expected.background;
}
