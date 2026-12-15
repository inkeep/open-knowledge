import { type CSSProperties, useLayoutEffect, useState } from 'react';

export function PickedCoverImage({
  file,
  className,
  style,
}: {
  file: File;
  className: string;
  style?: CSSProperties;
}) {
  const [src, setSrc] = useState<string | null>(null);
  useLayoutEffect(() => {
    const objectUrl = URL.createObjectURL(file);
    setSrc(objectUrl);
    return () => URL.revokeObjectURL(objectUrl);
  }, [file]);
  return src === null ? null : (
    <img src={src} alt="" className={className} style={style} draggable={false} />
  );
}
