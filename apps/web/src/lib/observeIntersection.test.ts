import { describe, expect, it, rs } from "@rstest/core";

import { observeIntersection } from "./observeIntersection";

class FakeIntersectionObserver {
  static instances: FakeIntersectionObserver[] = [];
  readonly observed = new Set<Element>();
  disconnected = false;
  constructor(
    readonly callback: (entries: IntersectionObserverEntry[]) => void,
    readonly options: IntersectionObserverInit,
  ) {
    FakeIntersectionObserver.instances.push(this);
  }
  observe(element: Element) {
    this.observed.add(element);
  }
  unobserve(element: Element) {
    this.observed.delete(element);
  }
  disconnect() {
    this.observed.clear();
    this.disconnected = true;
  }
  emit(target: Element, isIntersecting: boolean) {
    this.callback([{ target, isIntersecting } as IntersectionObserverEntry]);
  }
}

function setup() {
  FakeIntersectionObserver.instances = [];
  rs.stubGlobal("IntersectionObserver", FakeIntersectionObserver);
  return {
    [Symbol.dispose]: () => rs.unstubAllGlobals(),
  };
}

const element = (name: string) => ({ name }) as unknown as Element;

describe("observeIntersection", () => {
  it("shares one observer across elements with the same root and options", () => {
    using _globals = setup();
    const first = element("first");
    const second = element("second");
    const onFirst = rs.fn();
    const onSecond = rs.fn();

    const stopFirst = observeIntersection(first, onFirst, { rootMargin: "160px 0px" });
    const stopSecond = observeIntersection(second, onSecond, { rootMargin: "160px 0px" });
    observeIntersection(first, () => {}, { rootMargin: "600px" })();

    expect(FakeIntersectionObserver.instances).toHaveLength(2);
    const [shared] = FakeIntersectionObserver.instances;
    shared!.emit(second, true);
    expect(onFirst).not.toHaveBeenCalled();
    expect(onSecond).toHaveBeenCalledWith(expect.objectContaining({ isIntersecting: true }));

    stopFirst();
    expect(shared!.disconnected).toBe(false);
    stopSecond();
    expect(shared!.disconnected).toBe(true);
  });
});
