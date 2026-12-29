/** Print palette: ink carries headings, structure and data; cobalt is reserved for actions. */
export const reportColors = {
  canvas: '#F8F8F6',
  surface: '#F1F2F0',
  ink: '#0B1220',
  ink2: '#1F2937',
  muted: '#5C6678',
  line: '#DDE0E4',
  inverse: '#FFFFFF',
  inverseMuted: '#D6DBE4',
  // Darker semantic text remains AA on the shaded summary/table surface.
  good: '#166534',
  bad: '#B91C1C',
  warningSurface: '#FEF3C7',
  warningBorder: '#D97706',
  warningInk: '#92400E',
} as const;
