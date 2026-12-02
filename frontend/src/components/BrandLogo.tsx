import React, { useId } from 'react'

interface BrandLogoProps {
  size?: 'sm' | 'md' | 'lg'
  className?: string
}

const SIZE_CLASS: Record<NonNullable<BrandLogoProps['size']>, string> = {
  sm: 'h-8 w-8',
  md: 'h-10 w-10',
  lg: 'h-14 w-14',
}

/**
 * Creative dual-market (TW + US) portfolio logo:
 * Combines a deep indigo-slate prism badge, global cross-market orbit arc,
 * ascending portfolio bars, and a dual-tone TW/US momentum ribbon culminating
 * in a North-Star apex spark.
 */
export const BrandLogo: React.FC<BrandLogoProps> = ({ size = 'md', className = '' }) => {
  const uid = useId().replace(/:/g, '')
  const bgId = `logo-bg-${uid}`
  const rimId = `logo-rim-${uid}`
  const barId = `logo-bar-${uid}`
  const beamId = `logo-beam-${uid}`
  const glowId = `logo-glow-${uid}`

  return (
    <svg
      viewBox="0 0 48 48"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={`${SIZE_CLASS[size]} shrink-0 drop-shadow-[0_4px_12px_rgba(37,99,235,0.28)] ${className}`}
      aria-hidden="true"
    >
      <defs>
        <linearGradient id={bgId} x1="4" y1="2" x2="44" y2="46" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#1E293B" />
          <stop offset="48%" stopColor="#1E1B4B" />
          <stop offset="100%" stopColor="#0F172A" />
        </linearGradient>
        <linearGradient id={rimId} x1="6" y1="4" x2="42" y2="44" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#38BDF8" stopOpacity="0.85" />
          <stop offset="50%" stopColor="#818CF8" stopOpacity="0.45" />
          <stop offset="100%" stopColor="#F43F5E" stopOpacity="0.65" />
        </linearGradient>
        <linearGradient id={barId} x1="24" y1="16" x2="24" y2="39" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#60A5FA" stopOpacity="0.55" />
          <stop offset="100%" stopColor="#6366F1" stopOpacity="0.08" />
        </linearGradient>
        <linearGradient id={beamId} x1="9" y1="34" x2="39" y2="11" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FB7185" />
          <stop offset="45%" stopColor="#F59E0B" />
          <stop offset="78%" stopColor="#38BDF8" />
          <stop offset="100%" stopColor="#34D399" />
        </linearGradient>
        <radialGradient id={glowId} cx="0" cy="0" r="1" gradientUnits="userSpaceOnUse" gradientTransform="translate(36 12) rotate(90) scale(13)">
          <stop offset="0%" stopColor="#38BDF8" stopOpacity="0.55" />
          <stop offset="100%" stopColor="#38BDF8" stopOpacity="0" />
        </radialGradient>
      </defs>

      {/* Squircle Base */}
      <rect x="2" y="2" width="44" height="44" rx="13" fill={`url(#${bgId})`} />
      <rect x="2.75" y="2.75" width="42.5" height="42.5" rx="12.25" stroke={`url(#${rimId})`} strokeWidth="1.5" />

      {/* Subtle Apex Glow */}
      <circle cx="36" cy="12" r="13" fill={`url(#${glowId})`} />

      {/* Cross-Market Global Orbit Arc (TW <-> US) */}
      <path
        d="M9.5 23.5C11.5 14.2 19.6 8.8 29 10.2"
        stroke="#94A3B8"
        strokeOpacity="0.28"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeDasharray="2.5 3.5"
      />
      <path
        d="M38.5 25.5C36.6 34.4 28.4 39.6 19.2 38.2"
        stroke="#94A3B8"
        strokeOpacity="0.22"
        strokeWidth="1.4"
        strokeLinecap="round"
      />

      {/* Ascending Multi-Asset Portfolio Pillars */}
      <rect x="11.5" y="28" width="4.6" height="9.5" rx="2.3" fill={`url(#${barId})`} />
      <rect x="19" y="22.5" width="4.6" height="15" rx="2.3" fill={`url(#${barId})`} />
      <rect x="26.5" y="18" width="4.6" height="19.5" rx="2.3" fill={`url(#${barId})`} />
      <rect x="34" y="14" width="4.6" height="23.5" rx="2.3" fill={`url(#${barId})`} />

      {/* Dual-Market Momentum Ribbon (TW Rose-Gold -> US Cyan-Emerald) */}
      <path
        d="M10.5 32.5L18.2 25.2L23.5 28.4L35.4 13.8"
        stroke={`url(#${beamId})`}
        strokeWidth="3.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />

      {/* Highlight Nodes */}
      <circle cx="10.5" cy="32.5" r="2.1" fill="#FB7185" />
      <circle cx="23.5" cy="28.4" r="2" fill="#FBBF24" />

      {/* North-Star Apex Spark */}
      <path
        d="M36 7.5L37.1 11.4L41 12.5L37.1 13.6L36 17.5L34.9 13.6L31 12.5L34.9 11.4L36 7.5Z"
        fill="#E0F2FE"
      />
    </svg>
  )
}
