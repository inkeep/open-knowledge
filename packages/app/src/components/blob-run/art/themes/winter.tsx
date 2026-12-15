import type { RunArt } from '../run-art';
import { Pine } from '../shared/shapes';
import { ACCENT, Backdrop, INK, Spin, Sprite } from '../shared/sprite';

export const winter: RunArt = {
  ground: [
    <Sprite key="snowman" kind="ground">
      <circle cx="16" cy="42.5" r="9.5" />
      <circle cx="16" cy="24" r="7.5" />
      <path
        stroke={ACCENT}
        d="M8.5 32.5 L2.5 28 M4.5 29.5 L3.5 32 M23.5 32.5 L29.5 28 M27.5 29.5 L28.5 32"
      />
      <path d="M16 24.5 L20.5 25.5 L16 26.3" />
      <circle cx="13.6" cy="21.6" r="0.7" fill={INK} stroke="none" />
      <circle cx="18.4" cy="21.6" r="0.7" fill={INK} stroke="none" />
    </Sprite>,
    <Sprite key="pine" kind="ground">
      <g stroke={ACCENT}>
        <path d="M16 46 V52" />
        <Pine x={16} base={46} height={40} width={26} />
      </g>
    </Sprite>,
  ],
  flyer: [
    <Sprite key="snowball" kind="flyer">
      <circle cx="18" cy="8" r="6.2" />
      <path d="M3 5.5 H8 M1.5 8.5 H9 M3.5 11.5 H8.5" />
    </Sprite>,
    <Sprite key="flake" kind="flyer">
      <Spin>
        <path d="M15 1 V15 M8.9 4.5 L21.1 11.5 M8.9 11.5 L21.1 4.5 M13.2 2.4 L15 4 L16.8 2.4 M13.2 13.6 L15 12 L16.8 13.6" />
      </Spin>
    </Sprite>,
  ],
  hanging: (
    <Sprite kind="hanging">
      <path d="M2 0 H28 M5 0 L8 70 L11 0 M12 0 L15 104 L18 0 M19 0 L22 80 L25 0" />
    </Sprite>
  ),
  backdrop: (
    <Backdrop>
      <g transform="translate(0 16)">
        <path d="M0 128 C100 106 200 112 300 124 C400 136 500 106 620 112 C700 116 760 124 800 120" />
        <g stroke={ACCENT}>
          <Pine x={522} base={110} height={24} width={14} />
          <Pine x={546} base={113} height={18} width={11} />
          <Pine x={184} base={113} height={22} width={13} />
        </g>
      </g>
    </Backdrop>
  ),
};
