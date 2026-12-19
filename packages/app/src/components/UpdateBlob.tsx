import { MASCOT_OUTLINE_PATH } from './mascot-outline';

export type UpdateBlobMood =
  | 'idle'
  | 'look'
  | 'walk'
  | 'arrived'
  | 'hop'
  | 'sleep'
  | 'done'
  | 'worried';

const LEFT_EYE_CX = 9.2736;
const RIGHT_EYE_CX = 18.1799;
const EYE_CY = 14.5244;

const SPARKLE_PATH =
  'M0 -3.4 Q0.55 -0.55 3.4 0 Q0.55 0.55 0 3.4 Q-0.55 0.55 -3.4 0 Q-0.55 -0.55 0 -3.4Z';

const SPARKLES = [
  { x: -2, y: -1, hue: 1 },
  { x: 29, y: -1.5, hue: 4 },
  { x: -2.5, y: 20, hue: 3 },
  { x: 32.5, y: 18, hue: 2 },
] as const;

function eyeArc(cx: number, from: number, control: number): string {
  return `M${cx - 1.5} ${from} Q${cx} ${control} ${cx + 1.5} ${from}`;
}

function Eyes({ mood }: { mood: UpdateBlobMood }) {
  if (mood === 'arrived' || mood === 'hop' || mood === 'done') {
    return (
      <g data-part="arc">
        <path d={eyeArc(LEFT_EYE_CX, EYE_CY + 0.3, EYE_CY - 2.2)} />
        <path d={eyeArc(RIGHT_EYE_CX, EYE_CY + 0.3, EYE_CY - 2.2)} />
      </g>
    );
  }
  if (mood === 'sleep') {
    return (
      <g data-part="arc">
        <path d={eyeArc(LEFT_EYE_CX, EYE_CY - 0.3, EYE_CY + 1.4)} />
        <path d={eyeArc(RIGHT_EYE_CX, EYE_CY - 0.3, EYE_CY + 1.4)} />
      </g>
    );
  }
  return (
    <>
      <g data-part="eyes">
        <ellipse data-part="eye" cx={LEFT_EYE_CX} cy={EYE_CY} rx={1.2722} ry={1.9083} />
        <ellipse data-part="eye" cx={RIGHT_EYE_CX} cy={EYE_CY} rx={1.2722} ry={1.9083} />
      </g>
      {mood === 'worried' && (
        <g data-part="arc">
          <path d="M7.6 11.2 L10.7 10.1" />
          <path d="M16.7 10.1 L19.8 11.2" />
        </g>
      )}
    </>
  );
}

export function UpdateBlob({ mood, size = 24 }: { mood: UpdateBlobMood; size?: number }) {
  return (
    <svg
      key={mood}
      data-slot="update-blob"
      data-mood={mood}
      viewBox="0 0 30 30"
      width={size}
      height={size}
      overflow="visible"
      aria-hidden="true"
    >
      <g data-part="hop">
        <g data-part="body">
          <ellipse data-part="fill" cx={15.2} cy={14.8} rx={12.6} ry={12.2} />
          <path data-part="outline" d={MASCOT_OUTLINE_PATH} />
          <Eyes mood={mood} />
        </g>
      </g>
      {(mood === 'hop' || mood === 'done') && (
        <g>
          {SPARKLES.map(({ x, y, hue }, index) => (
            <g key={hue} transform={`translate(${x} ${y})`}>
              <path
                data-part="sparkle"
                data-hue={hue}
                style={{ ['--i' as string]: index }}
                d={SPARKLE_PATH}
              />
            </g>
          ))}
        </g>
      )}
      {mood === 'sleep' && (
        <g>
          <text data-part="z" x={23} y={5}>
            z
          </text>
          <text data-part="z" data-second="" x={28} y={0}>
            z
          </text>
        </g>
      )}
      {mood === 'worried' && (
        <path
          data-part="drop"
          d="M29 4.6 C29 4.6 27.3 7 27.3 8.2 A1.7 1.7 0 0 0 30.7 8.2 C30.7 7 29 4.6 29 4.6Z"
        />
      )}
    </svg>
  );
}
