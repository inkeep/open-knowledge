import type { RunArt } from '../run-art';
import { Bird, Leaf } from '../shared/shapes';
import { ACCENT, Backdrop, Spin, Sprite } from '../shared/sprite';

export const fall: RunArt = {
  ground: [
    <Sprite key="acorn" kind="ground">
      <path stroke={ACCENT} d="M16 25 V20 C16 18.5 17 17.6 18.5 17.8" />
      <path d="M7 34 C7 46 11 52 16 52 C21 52 25 46 25 34" />
      <path stroke={ACCENT} d="M5.5 34 C5.5 28 10 25 16 25 C22 25 26.5 28 26.5 34 Z" />
      <path stroke={ACCENT} d="M9 30 L11 32.5 M14 28 L16 30.5 M19 28 L21 30.5" />
    </Sprite>,
    <Sprite key="mushrooms" kind="ground">
      <path stroke={ACCENT} d="M11.5 52 C12 45 12.5 37 12.5 30 M16 52 C15.6 45 15.5 37 15.6 30" />
      <path d="M7 30.5 C7 21 10.5 15 14 15 C17.5 15 21 21 21 30.5 Z" />
      <path d="M22.5 52 V43 M25.5 52 V43" stroke={ACCENT} />
      <path d="M19.5 43.5 C19.5 39 21.8 37 24 37 C26.2 37 28.5 39 28.5 43.5 Z" />
      <path d="M12.5 21 H12.6 M15.5 24 H15.6" />
    </Sprite>,
  ],
  flyer: [
    <Sprite key="leaf" kind="flyer">
      <Spin>
        <Leaf x={15} y={8} rotate={90} size={1.6} />
      </Spin>
    </Sprite>,
    <Sprite key="geese" kind="flyer">
      <g stroke={ACCENT}>
        <Bird x={10} y={7} span={10} />
        <Bird x={20} y={11} span={10} />
      </g>
    </Sprite>,
  ],
  hanging: (
    <Sprite kind="hanging">
      <path stroke={ACCENT} d="M15 0 C17 20 13 40 15 60 C16.5 72 14 84 15 94" />
      <Leaf x={20} y={36} rotate={-50} size={1.3} />
      <Leaf x={10} y={62} rotate={50} size={1.3} />
      <Leaf x={15} y={101} size={1.8} />
    </Sprite>
  ),
  backdrop: (
    <Backdrop>
      <g transform="translate(0 16)">
        <path d="M0 132 C120 112 220 118 330 128 C450 140 560 112 680 118 C740 121 780 126 800 128" />
        {[
          [92, 112, 15],
          [126, 119, 11],
          [604, 110, 13],
        ].map(([x, y, r]) => (
          <g key={x}>
            <path d={`M${x} ${y} V${y + 18}`} stroke={ACCENT} />
            <circle cx={x} cy={y - r * 0.7} r={r} />
          </g>
        ))}
      </g>
    </Backdrop>
  ),
};
