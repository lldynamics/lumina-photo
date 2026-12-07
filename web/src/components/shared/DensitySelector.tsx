import React from 'react';
import type { GridDensity } from '../../lib/types';

export const DENSITY_OPTIONS: ReadonlyArray<{ id: GridDensity; label: string }> = [
  { id: 'compact', label: '紧凑' },
  { id: 'standard', label: '标准' },
  { id: 'comfortable', label: '舒适' },
];

export const DensitySelector: React.FC<{
  density: GridDensity;
  onChange: (next: GridDensity) => void;
  variant?: 'toolbar' | 'settings';
  className?: string;
}> = ({ density, onChange, variant = 'toolbar', className = '' }) => {
  const isSettings = variant === 'settings';
  return (
    <div
      className={
        isSettings
          ? `flex items-center gap-1 bg-zinc-100 dark:bg-zinc-800 p-0.5 rounded-lg ${className}`
          : `flex items-center gap-0.5 bg-zinc-100 dark:bg-zinc-800/80 p-0.5 rounded-xl text-[11px] ${className}`
      }
    >
      {DENSITY_OPTIONS.map((d) => (
        <button
          key={d.id}
          type="button"
          onClick={() => onChange(d.id)}
          className={
            isSettings
              ? `px-3 py-1 rounded-md transition-colors ${
                  density === d.id
                    ? 'bg-white dark:bg-zinc-700 text-zinc-900 dark:text-white font-medium shadow-2xs'
                    : 'text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200'
                }`
              : `px-2 py-1 rounded-lg transition-colors ${
                  density === d.id
                    ? 'bg-white dark:bg-zinc-700 font-medium shadow-xs'
                    : 'text-zinc-500 dark:text-zinc-400'
                }`
          }
        >
          {d.label}
        </button>
      ))}
    </div>
  );
};
