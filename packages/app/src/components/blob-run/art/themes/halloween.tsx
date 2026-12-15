import type { RunArt } from '../run-art';
import { ACCENT, Backdrop, Sprite } from '../shared/sprite';

export const halloween: RunArt = {
  ground: [
    <Sprite key="pumpkin" kind="ground">
      <path d="M16 16 C16 13 17 11.5 19 11" stroke={ACCENT} />
      <path d="M16 16 C7 15 3 24 3 34 C3 45 8 52 16 52 C24 52 29 45 29 34 C29 24 25 15 16 16 Z" />
      <path d="M11 17 C7.5 24 7.5 44 11 51.5 M21 17 C24.5 24 24.5 44 21 51.5" />
      <path d="M10 28 L13 31 L10 32 Z M22 28 L19 31 L22 32 Z M10.5 39 Q16 44 21.5 39" />
    </Sprite>,
    <Sprite key="grave" kind="ground">
      <g stroke={ACCENT}>
        <path d="M7 51 V21 C7 14.5 11 10.5 16 10.5 C21 10.5 25 14.5 25 21 V51" />
        <path d="M12.5 24 H19.5 M16 20 V31" />
        <path d="M3 52 H29 M7 52 L5.5 48 M9.5 52 L10.5 47.5 M24 52 L23 48 M26.5 52 L27.5 48.5" />
      </g>
    </Sprite>,
  ],
  flyer: [
    <Sprite key="bat" kind="flyer">
      <path
        stroke={ACCENT}
        d="M15 6 C13.5 4 12 4 11 6 C8.5 3 5 2.5 1.5 4.5 C3.5 6 4 8.5 3 11 C5.5 9 8 9.5 9.5 11.5 C11 9.5 13 10 15 12.5 C17 10 19 9.5 20.5 11.5 C22 9.5 24.5 9 27 11 C26 8.5 26.5 6 28.5 4.5 C25 2.5 21.5 3 19 6 C18 4 16.5 4 15 6 Z"
      />
    </Sprite>,
    <Sprite key="ghost" kind="flyer">
      <path
        stroke={ACCENT}
        d="M9 15.5 V8 C9 3.6 11.6 1 15 1 C18.4 1 21 3.6 21 8 V15.5 C19.8 14.3 18.6 14.3 17.4 15.5 C16.2 14.3 13.8 14.3 12.6 15.5 C11.4 14.3 10.2 14.3 9 15.5 Z"
      />
      <circle cx="13" cy="7" r="0.9" fill={ACCENT} stroke="none" />
      <circle cx="17" cy="7" r="0.9" fill={ACCENT} stroke="none" />
    </Sprite>,
  ],
  hanging: (
    <Sprite kind="hanging">
      <path d="M15 0 V90" stroke={ACCENT} />
      <ellipse cx="15" cy="98" rx="5.5" ry="6.5" stroke={ACCENT} />
      <path
        stroke={ACCENT}
        d="M10 94 L4 90 L2 94 M10 98 L3 98 L1.5 102 M10.5 102 L5 106 M20 94 L26 90 L28 94 M20 98 L27 98 L28.5 102 M19.5 102 L25 106"
      />
      <circle cx="13" cy="97" r="0.9" fill={ACCENT} stroke="none" />
      <circle cx="17" cy="97" r="0.9" fill={ACCENT} stroke="none" />
    </Sprite>
  ),
  backdrop: (
    <Backdrop>
      <path d="M722 18 A20 20 0 1 0 740 50 A16 16 0 1 1 722 18 Z" />
      {[
        [640, 30],
        [668, 14],
        [772, 26],
        [602, 52],
      ].map(([x, y]) => (
        <path key={x} d={`M${x} ${y - 3} V${y + 3} M${x - 3} ${y} H${x + 3}`} stroke={ACCENT} />
      ))}
    </Backdrop>
  ),
};
