import React from 'react';
import type { GridDensity } from '../../lib/types';
import { SegmentedControl } from './ui';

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
}> = ({ density, onChange, variant = 'toolbar', className = '' }) => (
  <SegmentedControl
    options={DENSITY_OPTIONS}
    value={density}
    onChange={onChange}
    size="xs"
    className={`${variant === 'settings' ? 'gap-1 rounded-lg' : 'bg-zinc-100 dark:bg-zinc-800/80'} ${className}`}
  />
);
