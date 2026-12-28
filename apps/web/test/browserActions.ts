import { commands, page, type Locator } from "@rstest/browser";

export function asLocator(target: Locator | Element): Locator {
  return target instanceof Element ? page.elementLocator(target) : target;
}

export function requiredElement(element: HTMLElement | undefined): HTMLElement {
  if (!element) throw new Error("The requested element was not found");
  return element;
}

export function pressKeys(keys: string): Promise<void> {
  return commands.pressKeys(keys);
}

export async function typeKeys(target: Locator | Element, keys: string): Promise<void> {
  await asLocator(target).focus();
  await commands.pressKeys(keys, true);
}
