import type { RunArt } from '../run-art';
import { Blossom } from '../shared/shapes';
import { ACCENT, Backdrop, Sprite } from '../shared/sprite';

export const spring: RunArt = {
  ground: [
    <Sprite key="tulip" kind="ground">
      <path d="M16 52 V27" stroke={ACCENT} />
      <path stroke={ACCENT} d="M16 50 C11 47 9.5 41 10.5 35.5 C13.8 38 15.5 42.5 16 47" />
      <path stroke={ACCENT} d="M16 45 C20.5 42.5 22 37.5 21.5 33 C18.6 34.6 16.6 38.4 16 42.5" />
      <path d="M10.5 15 C10.5 23 12.5 27 16 27 C19.5 27 21.5 23 21.5 15 L18.8 18 L16 13 L13.2 18 Z" />
    </Sprite>,
    <Sprite key="sprig" kind="ground">
      <path
        stroke={ACCENT}
        d="M14 52 C14 42 15 33 19 24 M14.6 40 C11.5 37 9.5 33 9.5 29 M17 31 C20 29.5 22.5 29.8 24 31"
      />
      <Blossom x={19.5} y={21} r={2.6} />
      <Blossom x={9.5} y={26.5} r={2.2} />
      <Blossom x={24.5} y={31.5} r={1.8} />
    </Sprite>,
  ],
  flyer: [
    <Sprite key="bee" kind="flyer">
      <path d="M12 6 C9.5 1.5 14 0.5 15 5 M16.5 5 C17 0.5 21.5 1.5 19 6" />
      <rect x="9" y="6" width="13" height="8.6" rx="4.3" />
      <path d="M13.2 6.3 V14.3 M16.8 6.3 V14.3" stroke={ACCENT} />
    </Sprite>,
    <Sprite key="butterfly" kind="flyer">
      <path d="M15 8.5 C12.5 2 5.5 1.5 5.5 6.2 C5.5 9.6 11 9.8 15 8.5 C11.5 10.5 9 13.8 11 14.8 C13 15.6 14.4 12.6 15 9.5" />
      <path d="M15 8.5 C17.5 2 24.5 1.5 24.5 6.2 C24.5 9.6 19 9.8 15 8.5 C18.5 10.5 21 13.8 19 14.8 C17 15.6 15.6 12.6 15 9.5" />
      <path d="M15 4.5 V12.5 M15 4.5 L13.8 2.2 M15 4.5 L16.2 2.2" />
    </Sprite>,
  ],
  hanging: (
    <Sprite kind="hanging">
      <path stroke={ACCENT} d="M15 0 C13 20 17 40 15 60 C13.5 72 16 82 15 92" />
      <path
        stroke={ACCENT}
        d="M15 30 C19 28 21 30 22 33 M15 52 C11 50 9 52 8 55 M15 74 C19 72 21 74 22 77"
      />
      <Blossom x={15} y={99} r={4} />
      <Blossom x={8.5} y={88} r={2.6} />
      <Blossom x={21.5} y={89} r={2.6} />
    </Sprite>
  ),
  backdrop: (
    <Backdrop>
      <path stroke={ACCENT} d="M800 4 C752 26 716 32 656 36 M738 24 C724 42 714 52 702 58" />
      {[
        [656, 36, 4.6],
        [702, 58, 4.4],
        [690, 33, 3.6],
        [726, 29, 4],
        [764, 18, 3.6],
      ].map(([x, y, r]) => (
        <Blossom key={`${x}-${y}`} x={x} y={y} r={r} />
      ))}
    </Backdrop>
  ),
};
