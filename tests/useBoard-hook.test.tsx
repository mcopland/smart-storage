// @vitest-environment happy-dom
// The actions object from useBoard is a dependency of many callbacks in App;
// its identity must survive re-renders or every one of them is rebuilt.
import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { useBoard } from "../src/useBoard";

describe("useBoard actions", () => {
  it("keeps the same actions object across state changes", () => {
    const { result } = renderHook(() => useBoard({ placements: [], inventory: { a: 1 } }));
    const first = result.current[1];
    act(() => first.setStock("a", 5));
    expect(result.current[0].inventory.a).toBe(5);
    expect(result.current[1]).toBe(first);
  });
});
