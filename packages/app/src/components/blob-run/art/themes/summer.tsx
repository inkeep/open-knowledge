import type { RunArt } from '../run-art';
import { Bird } from '../shared/shapes';
import { ACCENT, Backdrop, Spin, Sprite } from '../shared/sprite';

const WAVE =
  'M0 139 Q25 133 50 139 T100 139 T150 139 T200 139 T250 139 T300 139 T350 139 T400 139 T450 139 T500 139 T550 139 T600 139 T650 139 T700 139 T750 139 T800 139';

export const summer: RunArt = {
  ground: [
    <Sprite key="umbrella" kind="ground">
      <path d="M17 6 V52" stroke={ACCENT} />
      <path d="M3 21 C3.5 11 10 5 17 5 C24 5 30.5 11 31 21 C28.7 18.8 26.3 18.8 24 21 C21.7 18.8 19.3 18.8 17 21 C14.7 18.8 12.3 18.8 10 21 C7.7 18.8 5.3 18.8 3 21 Z" />
      <path d="M10 21 C10.5 13 13.3 8 17 5 C20.7 8 23.5 13 24 21" />
      <path stroke={ACCENT} d="M3 34 L8 46 L15 44 M6 41 L4.5 52 M8 46 L9.5 52 M14 44 L15.5 52" />
    </Sprite>,
    <Sprite key="castle" kind="ground">
      <path d="M5 52 V31 H8 V34 H11 V31 H13 V22 H14.5 V19.5 H17.5 V22 H19 V31 H21 V34 H24 V31 H27 V52" />
      <path d="M14 52 V46 Q16 43 18 46 V52" />
      <path d="M16 19.5 V11 L21.5 13 L16 15" />
    </Sprite>,
  ],
  flyer: [
    <Sprite key="ball" kind="flyer">
      <Spin>
        <circle cx="15" cy="8" r="7" />
        <path d="M15 1 C11.6 4 11.6 12 15 15 M15 1 C18.4 4 18.4 12 15 15" stroke={ACCENT} />
      </Spin>
    </Sprite>,
    <Sprite key="gull" kind="flyer">
      <g stroke={ACCENT}>
        <Bird x={15} y={9} span={22} />
      </g>
    </Sprite>,
  ],
  hanging: (
    <Sprite kind="hanging">
      <path stroke={ACCENT} d="M15 0 V80 M8 80 V92 M15 80 V100 M22 80 V90 M7 80 H23" />
      <path d="M8 92 L5.5 97 L10.5 97 Z M15 100 L12 106 L18 106 Z M22 90 L19.5 95 L24.5 95 Z" />
    </Sprite>
  ),
  backdrop: (
    <Backdrop>
      <circle cx="716" cy="38" r="14" />
      {[0, 45, 90, 135, 180, 225, 270, 315].map((deg) => {
        const a = (deg * Math.PI) / 180;
        return (
          <path
            key={deg}
            d={`M${716 + Math.cos(a) * 20} ${38 + Math.sin(a) * 20} L${716 + Math.cos(a) * 25} ${38 + Math.sin(a) * 25}`}
          />
        );
      })}
      <g stroke={ACCENT}>
        <Bird x={600} y={46} span={16} />
        <Bird x={628} y={36} span={12} />
      </g>
      <path d={WAVE} stroke={ACCENT} />
    </Backdrop>
  ),
};
