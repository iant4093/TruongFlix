/** Giant outlined rank numeral, drawn as SVG so it scales crisply with the row. */
export default function RankNumber({ rank }: { rank: number }) {
  const label = String(rank);
  return (
    <svg viewBox="0 0 100 150" preserveAspectRatio="xMaxYMax meet" className="h-full w-full" aria-hidden>
      <text
        x="100"
        y="141"
        textAnchor="end"
        fontSize="166"
        fontWeight={900}
        fontFamily="'Arial Black', 'Helvetica Neue', Arial, sans-serif"
        letterSpacing="-12"
        fill="#141414"
        stroke="#595959"
        strokeWidth="4"
        paintOrder="stroke"
        {...(label.length > 1 ? { textLength: 108, lengthAdjust: 'spacingAndGlyphs' } : {})}
      >
        {label}
      </text>
    </svg>
  );
}
