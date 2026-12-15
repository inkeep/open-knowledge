import type { RunArt } from '../run-art';
import { Pine } from '../shared/shapes';
import { ACCENT, Backdrop, Spin, Sprite } from '../shared/sprite';

const STAR =
  'M16 3 L17.2 5.9 L20.3 6.1 L17.9 8 L18.7 11 L16 9.3 L13.3 11 L14.1 8 L11.7 6.1 L14.8 5.9 Z';

export const christmas: RunArt = {
  ground: [
    <Sprite key="gift" kind="ground">
      <rect x="5" y="17" width="22" height="35" rx="2.5" />
      <path d="M16 17 V52 M5 30 H27" />
      <path
        stroke={ACCENT}
        d="M16 17 C12.5 10.5 8 12.5 10.5 15.5 C12 17 14 17 16 17 C18 17 20 17 21.5 15.5 C24 12.5 19.5 10.5 16 17"
      />
    </Sprite>,
    <Sprite key="tree" kind="ground">
      <g stroke={ACCENT}>
        <path d="M16 46 V52" />
        <Pine x={16} base={46} height={33} width={26} />
      </g>
      <path d={STAR} />
    </Sprite>,
  ],
  flyer: [
    <Sprite key="ornament" kind="flyer">
      <path d="M13.2 4.2 V2 H16.8 V4.2" />
      <circle cx="15" cy="9.6" r="5.4" />
      <path d="M10 8.5 Q15 11 20 8.5" />
    </Sprite>,
    <Sprite key="cane" kind="flyer">
      <Spin>
        <path d="M12 15 V7 C12 3.4 13.8 1.5 16 1.5 C18.2 1.5 20 3.4 20 6" strokeWidth="3.6" />
        <path
          d="M12 12.5 L13.6 11 M12 9 L13.6 7.5 M12.8 4.6 L14.6 3.6 M16.8 2 L17.8 3.8"
          stroke="var(--run-paper)"
          strokeWidth="1.2"
        />
      </Spin>
    </Sprite>,
  ],
  hanging: (
    <Sprite kind="hanging">
      <path d="M15 0 V86" stroke={ACCENT} />
      <path d="M11 82 C13 80 17 80 19 82 L15 87 Z" />
      <path
        stroke={ACCENT}
        d="M15 87 C9 86 4 90 3 96 C9 97 13 93 15 87 C17 93 21 97 27 96 C26 90 21 86 15 87 Z"
      />
      <circle cx="13" cy="92" r="1.6" />
      <circle cx="17" cy="92" r="1.6" />
      <circle cx="15" cy="95.5" r="1.6" />
    </Sprite>
  ),
  backdrop: (
    <Backdrop>
      <path
        stroke={ACCENT}
        d="M0 8 Q50 30 100 8 T200 8 T300 8 T400 8 T500 8 T600 8 T700 8 T800 8"
      />
      {Array.from({ length: 16 }, (_, i) => {
        const x = 25 + i * 50;
        const y = 8 + 10.5 * (1 - ((x % 100) - 50) ** 2 / 2500) + 2;
        return (
          <g key={`bulb-${x}`} transform={`translate(${x} ${y})`}>
            <path d="M-1.5 -1 H1.5 V1.4 H-1.5 Z" stroke={ACCENT} />
            <ellipse cx="0" cy="5" rx="2.6" ry="3.6" />
          </g>
        );
      })}
    </Backdrop>
  ),
};
