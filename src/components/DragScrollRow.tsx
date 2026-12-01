import React, { useRef, useState } from 'react';

interface DragScrollRowProps {
  children: React.ReactNode;
  className?: string;
}

/**
 * Horizontal scroll container that supports click-and-drag with a mouse
 * without accidentally triggering child card clicks when dragging.
 */
export const DragScrollRow: React.FC<DragScrollRowProps> = ({ children, className = '' }) => {
  const ref = useRef<HTMLDivElement | null>(null);
  const dragState = useRef<{
    active: boolean;
    startX: number;
    startScrollLeft: number;
    moved: boolean;
  }>({ active: false, startX: 0, startScrollLeft: 0, moved: false });
  const [dragging, setDragging] = useState(false);

  const onMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    if (e.button !== 0 || !ref.current) return;
    dragState.current = {
      active: true,
      startX: e.clientX,
      startScrollLeft: ref.current.scrollLeft,
      moved: false,
    };
  };

  const onMouseMove = (e: React.MouseEvent<HTMLDivElement>) => {
    const st = dragState.current;
    if (!st.active || !ref.current) return;
    const dx = e.clientX - st.startX;
    if (!st.moved && Math.abs(dx) > 5) {
      st.moved = true;
      setDragging(true);
    }
    if (st.moved) {
      e.preventDefault();
      ref.current.scrollLeft = st.startScrollLeft - dx;
    }
  };

  const endDrag = () => {
    if (!dragState.current.active) return;
    dragState.current.active = false;
    setDragging(false);
    // Keep `moved` true just for the synchronous click event that follows mouseup
    if (dragState.current.moved) {
      setTimeout(() => {
        dragState.current.moved = false;
      }, 0);
    }
  };

  const onClickCapture = (e: React.MouseEvent<HTMLDivElement>) => {
    if (dragState.current.moved) {
      e.preventDefault();
      e.stopPropagation();
    }
  };

  return (
    <div
      ref={ref}
      onMouseDown={onMouseDown}
      onMouseMove={onMouseMove}
      onMouseUp={endDrag}
      onMouseLeave={endDrag}
      onClickCapture={onClickCapture}
      className={`flex gap-4 overflow-x-auto pb-2 ${
        dragging ? 'cursor-grabbing' : 'cursor-grab'
      } ${className}`}
    >
      {children}
    </div>
  );
};
