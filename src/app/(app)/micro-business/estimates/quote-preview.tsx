"use client";

import { useEffect, useRef, useState } from "react";
import { QuoteDocument } from "@/modules/micro-business/quote-document";
import type { QuoteDocumentData } from "@/modules/micro-business/quotes";

/**
 * The live A4 preview, scaled to the width it is given.
 *
 * The document itself keeps a real 210mm width and is only scaled visually, so its
 * line breaks and proportions match the printed PDF. `offsetWidth/offsetHeight` are
 * measured before the transform, which is why the outer box's height is set explicitly
 * (a transformed element keeps its untransformed layout height).
 */
export function QuotePreview({ data }: { data: QuoteDocumentData }) {
  const viewport = useRef<HTMLDivElement>(null);
  const inner = useRef<HTMLDivElement>(null);
  const [scale, setScale] = useState(0.75);
  const [height, setHeight] = useState(0);

  useEffect(() => {
    const viewportElement = viewport.current;
    const innerElement = inner.current;
    if (!viewportElement || !innerElement) {
      return;
    }

    const update = (): void => {
      // The viewport sits inside the pane's padding: its width is exactly the space a
      // full A4 sheet may take, so the right edge is never clipped by the padding.
      const available = viewportElement.clientWidth;
      const pageWidth = innerElement.offsetWidth;
      if (available === 0 || pageWidth === 0) {
        return;
      }
      const next = Math.min(1, available / pageWidth);
      setScale(next);
      setHeight(innerElement.offsetHeight * next);
    };

    update();
    const observer = new ResizeObserver(update);
    observer.observe(viewportElement);
    observer.observe(innerElement);

    return () => observer.disconnect();
  }, []);

  return (
    <div
      aria-label="Aperçu du devis"
      className="rounded-lg border border-zinc-200 bg-zinc-100 p-3 dark:border-zinc-800 dark:bg-zinc-950"
    >
      <div
        ref={viewport}
        style={{ height: height > 0 ? `${height}px` : undefined, overflow: "hidden" }}
      >
        <div
          ref={inner}
          style={{
            width: "210mm",
            transform: `scale(${scale})`,
            transformOrigin: "top left",
          }}
        >
          <QuoteDocument data={data} />
        </div>
      </div>
    </div>
  );
}
