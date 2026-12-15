import type { CSSProperties } from 'react';
import type { Season } from './season';

const BITS = Array.from({ length: 14 }, (_, i) => ({
  key: `weather-${i}`,
  style: {
    '--x': `${(i * 37) % 100}%`,
    '--delay': `-${((i * 0.83) % 6).toFixed(2)}s`,
    '--duration': `${5 + ((i * 1.7) % 4)}s`,
    '--drift': `${((i % 5) - 2) * 14}px`,
    '--spin': `${(i % 2 === 0 ? 1 : -1) * (180 + i * 25)}deg`,
  } as CSSProperties,
}));

export function SeasonWeather({ season }: { season: Season }) {
  return (
    <div aria-hidden="true" data-slot="ok-blob-runner-weather" data-season={season}>
      {BITS.map((bit) => (
        <span key={bit.key} style={bit.style} />
      ))}
    </div>
  );
}
