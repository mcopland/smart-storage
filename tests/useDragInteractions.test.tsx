// @vitest-environment happy-dom
// A move gesture must end when its pointer is released or cancelled, even if
// the pointerup never reaches the surface; otherwise later hovering keeps
// dragging pieces using an occupancy snapshot that may no longer be valid.
import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useDragInteractions } from "../src/components/grid/useDragInteractions";
import type { Placement, TypesById } from "../src/model/types";

const typesById: TypesById = { s: { id: "s", tags: [], synergies: [], cells: [[0, 0]] } };
const placements: Placement[] = [{ id: "a", type: "s", x: 0, y: 0, rot: 0 }];
const CELL = 10;

function pointer(clientX: number, buttons: number) {
  return {
    clientX,
    clientY: 0,
    buttons,
    pointerId: 1,
    stopPropagation: () => {},
    currentTarget: { setPointerCapture: () => {} },
  } as unknown as React.PointerEvent<HTMLDivElement>;
}

function setup() {
  const setPlacements = vi.fn();
  const { result } = renderHook(() =>
    useDragInteractions({
      surfaceRef: { current: null },
      cellAt: (clientX, clientY) => ({
        x: Math.floor(clientX / CELL),
        y: Math.floor(clientY / CELL),
        px: clientX,
        py: clientY,
      }),
      placements,
      setPlacements,
      selectedIds: [],
      setSelectedIds: () => {},
      cell: CELL,
      gap: 0,
      gridW: 10,
      gridH: 1,
      disabledCells: new Set(),
      typesById,
    }),
  );
  act(() => result.current.onItemPointerDown(pointer(5, 1), placements[0]));
  return { result, setPlacements };
}

describe("useDragInteractions gesture lifetime", () => {
  it("moves the grabbed piece while the button is held", () => {
    const { result, setPlacements } = setup();
    act(() => result.current.onSurfacePointerMove(pointer(25, 1)));
    expect(setPlacements).toHaveBeenCalledTimes(1);
  });

  it("ends the gesture on a move with no button held (lost pointerup)", () => {
    const { result, setPlacements } = setup();
    act(() => result.current.onSurfacePointerMove(pointer(25, 0)));
    act(() => result.current.onSurfacePointerMove(pointer(35, 1)));
    expect(setPlacements).not.toHaveBeenCalled();
  });

  it("ends the gesture on cancel", () => {
    const { result, setPlacements } = setup();
    act(() => result.current.cancelGesture());
    act(() => result.current.onSurfacePointerMove(pointer(25, 1)));
    expect(setPlacements).not.toHaveBeenCalled();
  });
});
