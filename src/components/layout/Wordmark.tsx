const WORDMARK = 'TRUONGFLIX';

/**
 * Netflix-style wordmark: condensed caps whose letters grow taller toward both ends,
 * giving the logo its signature curved "banner" silhouette.
 */
export function Wordmark({ className = '' }: { className?: string }) {
  const mid = (WORDMARK.length - 1) / 2;
  return (
    <span className={`nf-wordmark ${className}`} aria-label="TruongFlix">
      {[...WORDMARK].map((ch, i) => {
        const d = Math.abs(i - mid) / mid;
        return (
          <span key={i} aria-hidden style={{ transform: `scaleY(${(1.12 + 0.2 * d * d).toFixed(3)})` }}>
            {ch}
          </span>
        );
      })}
    </span>
  );
}
