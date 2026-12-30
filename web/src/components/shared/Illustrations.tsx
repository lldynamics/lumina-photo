import React from 'react';

interface IllustrationProps {
  className?: string;
}

/** Stacked archival photo cards with soft golden light rays for empty albums / folders / inbox. */
export const EmptyGalleryIllustration: React.FC<IllustrationProps> = ({ className = 'w-28 h-24' }) => (
  <svg viewBox="0 0 140 112" fill="none" aria-hidden="true" className={className}>
    <defs>
      <radialGradient id="egGlow" cx="50%" cy="50%" r="50%">
        <stop offset="0%" stopColor="var(--lumina-accent)" stopOpacity="0.18" />
        <stop offset="100%" stopColor="var(--lumina-accent)" stopOpacity="0" />
      </radialGradient>
      <linearGradient id="egSky" x1="0%" y1="0%" x2="100%" y2="100%">
        <stop offset="0%" stopColor="var(--lumina-accent)" stopOpacity="0.24" />
        <stop offset="100%" stopColor="#f59e0b" stopOpacity="0.22" />
      </linearGradient>
    </defs>
    <ellipse cx="70" cy="60" rx="56" ry="42" fill="url(#egGlow)" />
    {/* Back angled keepsake card */}
    <g transform="rotate(-9 64 58)">
      <rect x="28" y="24" width="66" height="68" rx="12" className="fill-zinc-100 dark:fill-zinc-800/80 stroke-zinc-300/90 dark:stroke-zinc-700" strokeWidth="1.5" />
    </g>
    {/* Front framed print */}
    <g transform="rotate(4 74 56)">
      <rect x="40" y="18" width="68" height="72" rx="13" className="fill-white dark:fill-zinc-900 stroke-zinc-200 dark:stroke-zinc-700" strokeWidth="1.5" />
      <rect x="48" y="26" width="52" height="44" rx="7" fill="url(#egSky)" />
      <circle cx="86" cy="39" r="5.5" fill="#f59e0b" fillOpacity="0.85" />
      <path d="M48 64 L63 48 L74 58 L84 49 L100 64 V70 H48 Z" className="fill-zinc-700/20 dark:fill-zinc-200/20" />
      <rect x="52" y="77" width="24" height="3.5" rx="1.75" className="fill-zinc-300 dark:fill-zinc-700" />
    </g>
    {/* Lumina 4-point light spark */}
    <path d="M114 26 C114.8 31, 116.5 32.7, 121.5 33.5 C116.5 34.3, 114.8 36, 114 41 C113.2 36, 111.5 34.3, 106.5 33.5 C111.5 32.7, 113.2 31, 114 26 Z" fill="#f59e0b" fillOpacity="0.85" />
  </svg>
);

/** Optical search lens hovering over photo frames for zero-match filter / search states. */
export const EmptySearchIllustration: React.FC<IllustrationProps> = ({ className = 'w-28 h-24' }) => (
  <svg viewBox="0 0 140 112" fill="none" aria-hidden="true" className={className}>
    <defs>
      <radialGradient id="esGlow" cx="50%" cy="50%" r="50%">
        <stop offset="0%" stopColor="var(--lumina-accent)" stopOpacity="0.16" />
        <stop offset="100%" stopColor="var(--lumina-accent)" stopOpacity="0" />
      </radialGradient>
    </defs>
    <ellipse cx="70" cy="58" rx="54" ry="40" fill="url(#esGlow)" />
    <rect x="26" y="24" width="56" height="44" rx="10" className="fill-zinc-100 dark:fill-zinc-800/70 stroke-zinc-300 dark:stroke-zinc-700" strokeWidth="1.5" strokeDasharray="4 3" />
    <rect x="54" y="42" width="58" height="46" rx="10" className="fill-white dark:fill-zinc-900 stroke-zinc-200 dark:stroke-zinc-700" strokeWidth="1.5" />
    <path d="M62 78 L75 63 L85 72 L93 65 L104 78" className="stroke-zinc-300 dark:stroke-zinc-700" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
    {/* Precision lens */}
    <circle cx="64" cy="54" r="20" className="fill-white/85 dark:fill-zinc-900/85" stroke="var(--lumina-accent)" strokeWidth="2.5" />
    <circle cx="64" cy="54" r="12" stroke="var(--lumina-accent)" strokeOpacity="0.25" strokeWidth="1.5" />
    <path d="M79 69 L92 82" stroke="var(--lumina-accent)" strokeWidth="4" strokeLinecap="round" />
    <path d="M57 47 C59.5 44.5, 63 44, 66 44.8" stroke="#f59e0b" strokeWidth="2" strokeLinecap="round" />
  </svg>
);

/** Frosted private vault emblem with warm amber lock glow for locked folders. */
export const LockedVaultIllustration: React.FC<IllustrationProps> = ({ className = 'w-24 h-24' }) => (
  <svg viewBox="0 0 112 112" fill="none" aria-hidden="true" className={className}>
    <defs>
      <radialGradient id="lvGlow" cx="50%" cy="50%" r="50%">
        <stop offset="0%" stopColor="#f59e0b" stopOpacity="0.26" />
        <stop offset="100%" stopColor="#f59e0b" stopOpacity="0" />
      </radialGradient>
      <linearGradient id="lvBody" x1="0%" y1="0%" x2="100%" y2="100%">
        <stop offset="0%" stopColor="#fbbf24" />
        <stop offset="100%" stopColor="#d97706" />
      </linearGradient>
    </defs>
    <circle cx="56" cy="56" r="48" fill="url(#lvGlow)" />
    <rect x="20" y="20" width="72" height="72" rx="22" className="fill-amber-50/90 dark:fill-amber-950/35 stroke-amber-300/70 dark:stroke-amber-500/30" strokeWidth="1.5" />
    <path d="M43 53 V44 C43 36.8 48.8 31 56 31 C63.2 31 69 36.8 69 44 V53" stroke="#d97706" strokeWidth="4.5" strokeLinecap="round" className="dark:stroke-amber-400" />
    <rect x="35" y="51" width="42" height="31" rx="9" fill="url(#lvBody)" />
    <circle cx="56" cy="64" r="3.6" fill="#ffffff" />
    <rect x="54.2" y="65.5" width="3.6" height="7" rx="1.8" fill="#ffffff" />
  </svg>
);

/** Optical prism constellation for AI semantic search idle & empty states. */
export const AiSparkIllustration: React.FC<IllustrationProps> = ({ className = 'w-28 h-24' }) => (
  <svg viewBox="0 0 140 112" fill="none" aria-hidden="true" className={className}>
    <defs>
      <radialGradient id="aiGlow" cx="50%" cy="50%" r="50%">
        <stop offset="0%" stopColor="#8b5cf6" stopOpacity="0.22" />
        <stop offset="55%" stopColor="var(--lumina-accent)" stopOpacity="0.12" />
        <stop offset="100%" stopColor="var(--lumina-accent)" stopOpacity="0" />
      </radialGradient>
      <linearGradient id="aiStar" x1="0%" y1="0%" x2="100%" y2="100%">
        <stop offset="0%" stopColor="#a78bfa" />
        <stop offset="55%" stopColor="#2dd4bf" />
        <stop offset="100%" stopColor="#f59e0b" />
      </linearGradient>
    </defs>
    <ellipse cx="70" cy="56" rx="56" ry="42" fill="url(#aiGlow)" />
    <circle cx="70" cy="56" r="30" className="stroke-zinc-300/70 dark:stroke-zinc-700/80" strokeWidth="1.25" strokeDasharray="3 4" />
    <circle cx="70" cy="56" r="44" className="stroke-zinc-200/70 dark:stroke-zinc-800" strokeWidth="1" />
    <path d="M70 30 C72.5 47, 79 53.5, 96 56 C79 58.5, 72.5 65, 70 82 C67.5 65, 61 58.5, 44 56 C61 53.5, 67.5 47, 70 30 Z" fill="url(#aiStar)" />
    <path d="M104 28 C104.8 33, 106.5 34.7, 111.5 35.5 C106.5 36.3, 104.8 38, 104 43 C103.2 38, 101.5 36.3, 96.5 35.5 C101.5 34.7, 103.2 33, 104 28 Z" fill="#f59e0b" fillOpacity="0.85" />
    <circle cx="34" cy="74" r="3.5" fill="var(--lumina-accent)" fillOpacity="0.7" />
    <circle cx="106" cy="78" r="2.5" fill="#a78bfa" fillOpacity="0.75" />
  </svg>
);

/** Disconnected service pulse for offline connection fallback. */
export const OfflineServiceIllustration: React.FC<IllustrationProps> = ({ className = 'w-24 h-20' }) => (
  <svg viewBox="0 0 120 96" fill="none" aria-hidden="true" className={className}>
    <circle cx="60" cy="48" r="38" className="fill-zinc-100 dark:fill-zinc-800/70" />
    <rect x="34" y="28" width="52" height="40" rx="10" className="fill-white dark:fill-zinc-900 stroke-zinc-300 dark:stroke-zinc-700" strokeWidth="1.75" />
    <circle cx="51" cy="44" r="4" className="fill-zinc-300 dark:fill-zinc-700" />
    <path d="M40 60 L53 47 L63 56 L70 50 L80 60" className="stroke-zinc-300 dark:stroke-zinc-700" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
    <path d="M36 74 L84 22" stroke="#f59e0b" strokeWidth="2.5" strokeLinecap="round" />
  </svg>
);
