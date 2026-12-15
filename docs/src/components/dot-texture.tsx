import { cn } from '@/lib/utils';

type DotTextureVariant = 'right' | 'left';

const VARIANTS: Record<DotTextureVariant, { src: string; width: number; height: number }> = {
  right: { src: '/images/home/hero-dotted-bg.svg', width: 482, height: 389 },
  left: { src: '/images/home/dotted-bg-left.svg', width: 515, height: 858 },
};

export function DotTexture({
  variant,
  className,
}: {
  variant: DotTextureVariant;
  className?: string;
}) {
  const { src, width, height } = VARIANTS[variant];
  return (
    <div
      aria-hidden
      style={{
        aspectRatio: `${width} / ${height}`,
        maskImage: `url(${src})`,
        maskRepeat: 'no-repeat',
        maskSize: '100% 100%',
        WebkitMaskImage: `url(${src})`,
        WebkitMaskRepeat: 'no-repeat',
        WebkitMaskSize: '100% 100%',
      }}
      className={cn(
        'pointer-events-none absolute z-0 h-auto bg-[#c4c8cc] dark:opacity-30',
        className,
      )}
    />
  );
}
